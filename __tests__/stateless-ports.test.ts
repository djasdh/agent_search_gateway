/**
 * 无状态搜索网关真实端口测试（T3 / T6 / G2 / G3）：
 * 所有上游均为本机随机回环 HTTP 或真实 stdio 子进程，网关从正式 loader 启动，
 * 最终结果由官方 MCP Client 读取，不替换 runtime.search / 调度 / 校验 / 重排。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { resetExternalEngineProvidersForTests } from "../src/engines/registry.js";
import type { SearchMetrics, SearchOutcome } from "../src/search/service.js";
import { closeGatewayRuntime } from "../src/server.js";
import { parseRenderedResults, renderedResultHeader } from "./helpers/source-rerank.js";
import {
  callGatewaySearch,
  buildGatewayConfig,
  clearTrioPluginLog,
  createMetricsSearchService,
  createTempRoot,
  getFreeLoopbackPort,
  installTrioPlugin,
  loadGatewayConfig,
  loadGatewayConfigError,
  mcpHttpSourceConfig,
  mcpStdioSourceConfig,
  readTrioPluginCalls,
  removeTempRoot,
  searxngSourceConfig,
  startGateway,
  unexpectedOriginUrls,
} from "./helpers/stateless-gateway.js";
import {
  TOOL_FAILURE_MARKER,
  jsonSearxngReply,
  makeVendorItem,
  startMcpHttpFixture,
  startSearxngLoopback,
  startStdioMcpFixture,
  type HttpRequestRecord,
  type McpToolOutcome,
  type SearxngReply,
} from "./helpers/stateless-loopback.js";

const cleanups: Array<() => Promise<void> | void> = [];
const TRIO_URLS = ["a", "b", "c", "d", "e"].map((letter) => `https://trio.example/${letter}`);

function defer(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

function tempRoot(prefix: string): string {
  const root = createTempRoot(prefix);
  defer(() => removeTempRoot(root));
  return root;
}

function sourceMetric(metrics: SearchMetrics, sourceId: string) {
  return metrics.sourceMetrics?.find((item) => item.sourceId === sourceId);
}

function resultUrls(outcome: SearchOutcome): string[] {
  return (outcome.results ?? [])
    .map((item) => item.url)
    .filter((url): url is string => typeof url === "string")
    .sort();
}

function originIdsFor(outcome: SearchOutcome, url: string): string[] {
  const item = (outcome.results ?? []).find((entry) => entry.url === url);
  return (item?.origins ?? []).map((origin) => origin.sourceId).sort();
}

function sortedResultSources(metric: SearchMetrics): string[] {
  return [...(metric.resultSources ?? [])].sort();
}

function assertTrioSourceMetrics(metric: SearchMetrics): void {
  for (const sourceId of ["web", "demo", "gateway.search:trio"]) {
    expect(sourceMetric(metric, sourceId)).toMatchObject({
      called: true,
      status: "success",
      rawCount: 3,
      cleanedCount: 3,
    });
  }
}

function pluginCallQueries(logPath: string): string[] {
  return readTrioPluginCalls(logPath).map((call) => call.query);
}

function singleResultSearxngReply(
  label: string,
  url: string,
  title: string,
): (record: HttpRequestRecord) => SearxngReply {
  return (record) =>
    jsonSearxngReply({
      query: record.query,
      results: [
        {
          url,
          title,
          content: `${label} ${record.query}`,
          engine: `searx-${label}`,
          score: 0.9,
        },
      ],
    });
}

function expectVendorWebMarkdown(text: string, url: string, title: string): void {
  expect(text).toContain(`[${title}](${url})`);
  expect(text.split(url)).toHaveLength(2);
  expect(text).not.toContain(`web@${url}`);
  expect(parseRenderedResults(text)).toContainEqual(expect.objectContaining({ url, title }));
}

function trioSearxngReply(record: HttpRequestRecord): SearxngReply {
  if (record.query.includes("bad-json")) {
    return {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: '{"results":[{"url":"https://trio.example/',
    };
  }
  const results = ["c", "d", "e"].map((id) => ({
    url: `https://trio.example/${id}`,
    title: `Web ${id.toUpperCase()}`,
    content: `web ${id}`,
    engine: "searx-trio",
    score: 0.8,
  }));
  return jsonSearxngReply({ query: record.query, results });
}

function trioMcpReply(): McpToolOutcome {
  return {
    kind: "ok",
    hits: ["b", "c", "d"].map((id) =>
      makeVendorItem(`https://trio.example/${id}`, `mcp ${id}`, 0.7),
    ),
  };
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  resetExternalEngineProvidersForTests();
  await closeGatewayRuntime();
  vi.unstubAllGlobals();
});

describe("无状态搜索端口 T3/T6/G2/G3", () => {
  it("G2 HTTP：未知供应商仅配置接入，正常映射与下游工具 isError 穿过最终 MCP 端口", async () => {
    const root = tempRoot("asg-stateless-http-");
    const mcp = await startMcpHttpFixture();
    defer(() => mcp.close());
    const port = await getFreeLoopbackPort();
    const config = buildGatewayConfig(root, port, { demo: mcpHttpSourceConfig(mcp.url) });
    const loaded = loadGatewayConfig(root, config);
    const gateway = await startGateway(loaded);
    defer(() => gateway.close());

    const ok = await callGatewaySearch(gateway.client, {
      query: "http-normal",
      categories: ["general"],
      engines: ["demo"],
      recall_limit: 7,
    });
    expect(ok.isError, ok.text).toBe(false);
    expectVendorWebMarkdown(ok.text, "https://vendor.example/http-normal", "vendor summary http-normal");
    expect(mcp.calls).toEqual([
      { name: "lookup", arguments: { q: "http-normal", count: 7 } },
    ]);

    const failed = await callGatewaySearch(gateway.client, {
      query: "tool-fail",
      categories: ["general"],
      engines: ["demo"],
    });
    expect(failed.isError).toBe(true);
    expect(failed.text.startsWith("[SEARCH_UPSTREAM]")).toBe(true);
    expect(failed.text).toMatch(/unknown/i);
    expect(failed.text).toMatch(/demo/i);
    expect(failed.text).toMatch(/请/);
    expect(failed.text).not.toContain(TOOL_FAILURE_MARKER);
    expect(mcp.calls).toHaveLength(2);
    expect(mcp.calls[1]?.arguments).toMatchObject({ q: "tool-fail" });
  });

  it("G2 stdio：未知供应商启动真实 MCP 子进程，正常映射与工具失败均被校验", async () => {
    const root = tempRoot("asg-stateless-stdio-gateway-");
    const vendor = await startStdioMcpFixture();
    defer(() => vendor.close());
    const port = await getFreeLoopbackPort();
    const config = buildGatewayConfig(root, port, {
      demo: mcpStdioSourceConfig(vendor.command, vendor.args),
    });
    const loaded = loadGatewayConfig(root, config);
    const gateway = await startGateway(loaded);
    defer(() => gateway.close());

    const ok = await callGatewaySearch(gateway.client, {
      query: "stdio-normal",
      categories: ["general"],
      engines: ["demo"],
      recall_limit: 5,
    });
    expect(ok.isError, ok.text).toBe(false);
    expectVendorWebMarkdown(ok.text, "https://vendor.example/stdio-normal", "vendor summary stdio-normal");
    expect(vendor.calls()).toEqual([
      { name: "lookup", arguments: { q: "stdio-normal", count: 5 } },
    ]);

    const failed = await callGatewaySearch(gateway.client, {
      query: "tool-fail",
      categories: ["general"],
      engines: ["demo"],
    });
    expect(failed.isError).toBe(true);
    expect(failed.text.startsWith("[SEARCH_UPSTREAM]")).toBe(true);
    expect(failed.text).toMatch(/unknown/i);
    expect(failed.text).toMatch(/demo/i);
    expect(failed.text).toMatch(/请/);
    expect(failed.text).not.toContain(TOOL_FAILURE_MARKER);
    expect(vendor.calls()).toHaveLength(2);
    expect(vendor.calls()[1]?.arguments).toMatchObject({ q: "tool-fail" });
  });

  it("T3：插件 + MCP + SearXNG 三方融合、C 三源贡献、坏 JSON 不吞其他合法结果", async () => {
    const root = tempRoot("asg-stateless-trio-");
    const plugin = await installTrioPlugin(root);
    const searx = await startSearxngLoopback({ respond: trioSearxngReply });
    defer(() => searx.close());
    const mcp = await startMcpHttpFixture({ respond: trioMcpReply });
    defer(() => mcp.close());
    const port = await getFreeLoopbackPort();
    const config = buildGatewayConfig(root, port, {
      web: searxngSourceConfig(searx.url),
      demo: mcpHttpSourceConfig(mcp.url),
    });
    const loaded = loadGatewayConfig(root, config);
    const { service, metrics } = createMetricsSearchService(loaded, plugin.engines);
    const serviceArgs = {
      query: "trio-normal",
      categories: "general",
      engines: "web,demo,gateway.search:trio",
      numResults: 20,
      recallLimit: 10,
    };
    const mcpArgs = {
      query: "trio-normal",
      categories: ["general"],
      engines: ["web", "demo", "gateway.search:trio"],
      limit: 20,
      recall_limit: 10,
    };

    const fused = await service.search(serviceArgs);
    expect(fused.ok, fused.text).toBe(true);
    expect(resultUrls(fused)).toEqual(TRIO_URLS);
    expect(renderedResultHeader(fused.text)).toMatchObject({ count: 5 });
    expect(originIdsFor(fused, "https://trio.example/c")).toEqual([
      "demo",
      "gateway.search:trio",
      "web",
    ]);
    const fusedMetric = metrics.at(-1)!;
    expect(fusedMetric.finalCount).toBe(5);
    expect(sortedResultSources(fusedMetric)).toEqual(["demo", "gateway.search:trio", "web"]);
    assertTrioSourceMetrics(fusedMetric);
    expect(searx.searchRequests.map((item) => item.query)).toEqual(["trio-normal"]);
    expect(mcp.calls).toEqual([{ name: "lookup", arguments: { q: "trio-normal", count: 10 } }]);
    expect(pluginCallQueries(plugin.logPath)).toEqual(["trio-normal"]);

    searx.clear();
    mcp.clear();
    clearTrioPluginLog(plugin.logPath);
    const incomplete = await service.search({ ...serviceArgs, query: "trio-bad-json" });
    expect(incomplete.ok, incomplete.text).toBe(true);
    expect(resultUrls(incomplete)).toEqual(TRIO_URLS.slice(0, 4));
    const incompleteMetric = metrics.at(-1)!;
    expect(incompleteMetric.incomplete).toBe(true);
    expect(sourceMetric(incompleteMetric, "web")).toMatchObject({
      called: true,
      status: "failed",
    });
    expect(incomplete.text).toMatch(/搜索失败|不可用|不完整/);

    const gateway = await startGateway(loaded, plugin.engines);
    defer(() => gateway.close());
    searx.clear();
    mcp.clear();
    clearTrioPluginLog(plugin.logPath);
    const viaMcp = await callGatewaySearch(gateway.client, mcpArgs);
    expect(viaMcp.isError, viaMcp.text).toBe(false);
    expect(renderedResultHeader(viaMcp.text)).toMatchObject({ count: 5 });
    expect(parseRenderedResults(viaMcp.text).map((item) => item.url).sort()).toEqual(TRIO_URLS);
    expect(searx.searchRequests).toHaveLength(1);
    expect(mcp.calls).toHaveLength(1);
    expect(pluginCallQueries(plugin.logPath)).toEqual(["trio-normal"]);

    searx.clear();
    mcp.clear();
    clearTrioPluginLog(plugin.logPath);
    const badViaMcp = await callGatewaySearch(gateway.client, {
      ...mcpArgs,
      query: "trio-bad-json",
    });
    expect(badViaMcp.isError, badViaMcp.text).toBe(false);
    expect(parseRenderedResults(badViaMcp.text).map((item) => item.url).sort()).toEqual(
      TRIO_URLS.slice(0, 4),
    );
    expect(badViaMcp.text).toMatch(/搜索失败|不可用|不完整|未返回/);
    expect(searx.searchRequests).toHaveLength(1);
    expect(mcp.calls).toHaveLength(1);
    expect(pluginCallQueries(plugin.logPath)).toEqual(["trio-bad-json"]);
  });

  it("T6 双 SearXNG：按实例 ID 分别出站，两个回环实例互不串地址", async () => {
    const root = tempRoot("asg-stateless-searx-two-");
    const alpha = await startSearxngLoopback({
      respond: singleResultSearxngReply("alpha", "https://alpha.example/hit", "Alpha Hit"),
    });
    defer(() => alpha.close());
    const beta = await startSearxngLoopback({
      respond: singleResultSearxngReply("beta", "https://beta.example/hit", "Beta Hit"),
    });
    defer(() => beta.close());
    const port = await getFreeLoopbackPort();
    const config = buildGatewayConfig(root, port, {
      webA: searxngSourceConfig(alpha.url),
      webB: searxngSourceConfig(beta.url),
    });
    const loaded = loadGatewayConfig(root, config);
    const gateway = await startGateway(loaded);
    defer(() => gateway.close());

    const fromA = await callGatewaySearch(gateway.client, {
      query: "dual-a",
      categories: ["general"],
      engines: ["webA"],
    });
    expect(fromA.isError, fromA.text).toBe(false);
    expect(fromA.text).toContain("Alpha Hit");
    expect(fromA.text).not.toContain("Beta Hit");
    expect(alpha.searchRequests.map((item) => item.query)).toEqual(["dual-a"]);
    expect(beta.searchRequests).toEqual([]);

    const fromB = await callGatewaySearch(gateway.client, {
      query: "dual-b",
      categories: ["general"],
      engines: ["webB"],
    });
    expect(fromB.isError, fromB.text).toBe(false);
    expect(fromB.text).toContain("Beta Hit");
    expect(fromB.text).not.toContain("Alpha Hit");
    expect(alpha.searchRequests.map((item) => item.query)).toEqual(["dual-a"]);
    expect(beta.searchRequests.map((item) => item.query)).toEqual(["dual-b"]);

    const fromBoth = await callGatewaySearch(gateway.client, {
      query: "dual-both",
      categories: ["general"],
      engines: ["webA", "webB"],
    });
    expect(fromBoth.isError, fromBoth.text).toBe(false);
    expect(fromBoth.text).toContain("Alpha Hit");
    expect(fromBoth.text).toContain("Beta Hit");
    expect(alpha.searchRequests.map((item) => item.query)).toEqual(["dual-a", "dual-both"]);
    expect(beta.searchRequests.map((item) => item.query)).toEqual(["dual-b", "dual-both"]);
  });

  it("T6 零探测：仅配置 MCP 时，启动、健康检查与搜索均不探测 SearXNG", async () => {
    const root = tempRoot("asg-stateless-only-mcp-");
    const mcp = await startMcpHttpFixture();
    defer(() => mcp.close());
    const port = await getFreeLoopbackPort();
    const config = {
      ...buildGatewayConfig(root, port, { demo: mcpHttpSourceConfig(mcp.url) }),
      flaresolverr: { enabled: false },
    };
    const loaded = loadGatewayConfig(root, config);

    const originalFetch = globalThis.fetch;
    const seen: string[] = [];
    const wrapped = (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ): ReturnType<typeof fetch> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push(url);
      return originalFetch(input, init);
    };
    vi.stubGlobal("fetch", wrapped);

    const gateway = await startGateway(loaded);
    defer(() => gateway.close());
    const health = await fetch(`${new URL(gateway.url).origin}/health`);
    expect(health.status).toBe(200);
    await health.text();
    const reply = await callGatewaySearch(gateway.client, {
      query: "only-mcp",
      categories: ["general"],
    });
    expect(reply.isError, reply.text).toBe(false);
    expectVendorWebMarkdown(reply.text, "https://vendor.example/only-mcp", "vendor summary only-mcp");
    expect(mcp.calls).toHaveLength(1);
    expect(mcp.calls[0]?.arguments).toMatchObject({ q: "only-mcp" });
    const allowedOrigins = [new URL(gateway.url).origin, new URL(mcp.url).origin];
    expect(unexpectedOriginUrls(seen, allowedOrigins), seen.join("\n")).toEqual([]);
  });

  it("T6 旧配置：正式 loader 拒绝顶层 searxng 与 search.routing.searxng_role 并指出字段", () => {
    const root = tempRoot("asg-stateless-legacy-");
    const sources = { web: searxngSourceConfig("http://127.0.0.1:9") };
    const base = buildGatewayConfig(root, 3000, sources);
    const legacyTopLevel = { ...base, searxng: { url: "http://127.0.0.1:9", timeout_ms: 5000 } };
    expect(loadGatewayConfigError(root, legacyTopLevel)).toMatch(/searxng/);

    const legacyRouting = {
      ...base,
      search: {
        ...base.search,
        routing: { searxng_role: "fallback", categories: {} },
      },
    };
    const roleMessage = loadGatewayConfigError(root, legacyRouting);
    expect(roleMessage).toContain("searxng_role");
    expect(roleMessage).toMatch(/routing/);
  });

  it("T6 未知源 ID：显式选择不存在的实例在出站前返回 SEARCH_INVALID，不转投同名引擎", async () => {
    const root = tempRoot("asg-stateless-unknown-id-");
    const searx = await startSearxngLoopback({
      engines: ["missing"],
      respond: singleResultSearxngReply("alpha", "https://alpha.example/hit", "Alpha Hit"),
    });
    defer(() => searx.close());
    const mcp = await startMcpHttpFixture();
    defer(() => mcp.close());
    const port = await getFreeLoopbackPort();
    const config = buildGatewayConfig(root, port, {
      web: searxngSourceConfig(searx.url),
      demo: mcpHttpSourceConfig(mcp.url),
    });
    const loaded = loadGatewayConfig(root, config);
    const gateway = await startGateway(loaded);
    defer(() => gateway.close());
    searx.clear();
    mcp.clear();

    const reply = await callGatewaySearch(gateway.client, {
      query: "unknown-id",
      categories: ["general"],
      engines: ["missing"],
    });
    expect(reply.isError).toBe(true);
    expect(reply.text.startsWith("[SEARCH_INVALID]")).toBe(true);
    expect(reply.text).toContain("missing");
    expect(reply.text).toMatch(/请/);
    expect(searx.requests).toEqual([]);
    expect(mcp.requests).toEqual([]);
    expect(mcp.calls).toEqual([]);
  });
});
