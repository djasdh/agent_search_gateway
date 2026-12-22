/**
 * 来源网关真实入口端到端：
 * - 本机回环双 SearXNG 实例（真实 HTTP 线格式）与独立网关进程；
 * - 真实 CLI/Python 宿主与本地 stdio / HTTP MCP 入口共享同一安装根；
 * - search.routing.distribution 严格轮询、固定顺序失败换源与逐源 once 配额持久化；
 * - 本地协议模拟 Tavily/Firecrawl 的发现、抓取、搜索共享预算及内置 Web 兜底。
 *
 * 只通过配置、真实入口与回环 HTTP 协议观测，不替换调度、执行器或重排。
 * 商业 API 主机名在子进程加载本地预加载脚本后改写到本机回环协议夹具，不产生出站请求。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import {
  parseJsonOutput,
  runCliPython,
  startHttpHost,
  startStdioHost,
  type StdioHostHandle,
} from "./helpers/adapter-e2e.js";
import { getFreeLoopbackPort } from "./helpers/stateless-gateway.js";
import {
  jsonSearxngReply,
  startSearxngLoopback,
  type SearxngLoopback,
} from "./helpers/stateless-loopback.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // 清理失败不覆盖断言结论。
    }
  }
});

function defer(cleanup: () => void | Promise<void>): void {
  cleanups.push(cleanup);
}

interface E2eWorkspace {
  parent: string;
  root: string;
  workA: string;
  workB: string;
  preloadPath: string;
}

function createWorkspace(prefix: string): E2eWorkspace {
  const parent = mkdtempSync(join(tmpdir(), prefix));
  const root = join(parent, "root");
  const workA = join(parent, "work-a");
  const workB = join(parent, "work-b");
  for (const dir of [root, workA, workB]) mkdirSync(dir, { recursive: true });
  const preloadPath = join(parent, "vendor-preload.mjs");
  writeFileSync(preloadPath, preloadSource(), "utf8");
  defer(() => rmSync(parent, { recursive: true, force: true }));
  return { parent, root, workA, workB, preloadPath };
}

interface GatewayFiles {
  search?: Record<string, unknown>;
  fetch?: Record<string, unknown>;
  secrets?: Record<string, unknown>;
}

async function writeGatewayFiles(root: string, files: GatewayFiles): Promise<void> {
  const port = await getFreeLoopbackPort();
  const config = {
    gateway: { host: "127.0.0.1", port },
    logging: { level: "error", file: "" },
    flaresolverr: { enabled: false },
    source_state: { persistent: true },
    ad_filter: { enabled: false, level: "off" },
    browser: { enabled: false },
    embedding: { enabled: false },
    rerank: { enabled: false },
    plugin_cache: { enabled: false },
    fetch: {
      distribution: 2,
      files_route: false,
      timeout_ms: 5000,
      download_dir: join(root, "downloads"),
      private_ip_exempt_cidrs: ["127.0.0.1/32"],
      ...(files.fetch ?? {}),
    },
    search: {
      max_results: 10,
      max_results_cap: 20,
      request_timeout_ms: 5000,
      max_concurrent: 4,
      source_max_concurrent: 8,
      ...(files.search ?? {}),
    },
  };
  writeFileSync(join(root, "gateway.yaml"), stringifyYaml(config), "utf8");
  writeFileSync(join(root, "secrets.yaml"), stringifyYaml(files.secrets ?? {}), "utf8");
}

interface MarkerSearxng extends SearxngLoopback {
  label: string;
}

async function startMarkerSearxng(
  marker: string,
  label: string,
  order?: string[],
  fail?: () => boolean,
): Promise<MarkerSearxng> {
  const fixture = await startSearxngLoopback({
    respond: (record) => {
      order?.push(label);
      if (fail?.()) {
        return jsonSearxngReply({ error: `${label} upstream failed` }, 500);
      }
      return jsonSearxngReply({
        query: record.query,
        results: [
          {
            url: `https://${label}.example/${label}-hit`,
            title: `${marker} ${label}`,
            content: `${marker} content ${record.query}`,
            engine: "mock",
            score: 0.9,
          },
        ],
      });
    },
  });
  defer(() => fixture.close());
  return { ...fixture, label };
}

interface SearchScriptResult {
  ok: boolean;
  texts?: string[];
  code?: string | null;
  message?: string;
}

interface FetchScriptResult {
  ok: boolean;
  text?: string;
  code?: string | null;
  message?: string;
}

function pythonSearchCode(
  query: string,
  options: { engines?: string[]; categories?: string[]; limit?: number } = {},
): string {
  const kwargs: string[] = [];
  if (options.engines !== undefined) kwargs.push(`engines=${JSON.stringify(options.engines)}`);
  if (options.categories !== undefined) {
    kwargs.push(`categories=${JSON.stringify(options.categories)}`);
  }
  if (options.limit !== undefined) kwargs.push(`limit=${options.limit}`);
  const call = `search(${JSON.stringify(query)}${kwargs.length > 0 ? `, ${kwargs.join(", ")}` : ""})`;
  return [
    "import json",
    "from asg import search",
    "try:",
    `    hits = ${call}`,
    '    print(json.dumps({"ok": True, "texts": [hit.get("text", "") for hit in hits]}))',
    "except RuntimeError as exc:",
    '    print(json.dumps({"ok": False, "code": getattr(exc, "code", None), "message": str(exc)}))',
  ].join("\n");
}

function pythonFetchCode(url: string, source: string): string {
  return [
    "import json",
    "from asg import fetch",
    "try:",
    `    result = fetch(${JSON.stringify(url)}, source=${JSON.stringify(source)})`,
    '    print(json.dumps({"ok": bool(result.get("ok")), "text": result.get("text", ""), "code": result.get("code")}))',
    "except RuntimeError as exc:",
    '    print(json.dumps({"ok": False, "code": getattr(exc, "code", None), "message": str(exc)}))',
  ].join("\n");
}

function parseScriptJson<T>(text: string): T {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  return JSON.parse(lines.at(-1) ?? "{}") as T;
}

async function runCliSearch(
  root: string,
  work: string,
  query: string,
  options: { engines?: string[]; categories?: string[]; limit?: number } = {},
): Promise<SearchScriptResult> {
  const result = await runCliPython(root, work, pythonSearchCode(query, options));
  expect(result.status, result.stderr).toBe(0);
  return parseJsonOutput<SearchScriptResult>(result.stdout);
}

async function runStdioSearch(
  host: StdioHostHandle,
  query: string,
  options: { limit?: number } = {},
): Promise<SearchScriptResult> {
  const result = await host.callPython(pythonSearchCode(query, options));
  expect(result.isError, result.stderr || result.text).toBe(false);
  return parseScriptJson<SearchScriptResult>(result.stdout);
}

async function runCliFetch(
  root: string,
  work: string,
  url: string,
  source: string,
): Promise<FetchScriptResult> {
  const result = await runCliPython(root, work, pythonFetchCode(url, source));
  expect(result.status, result.stderr).toBe(0);
  return parseJsonOutput<FetchScriptResult>(result.stdout);
}

function searchText(result: SearchScriptResult): string {
  expect(result.ok, result.message ?? result.code ?? "").toBe(true);
  return (result.texts ?? []).join("\n");
}

function searxngSources(
  alpha: MarkerSearxng,
  beta: MarkerSearxng,
  quota?: Record<string, unknown>,
): Record<string, unknown> {
  const common = quota ? { quota } : {};
  return {
    alpha: { type: "searxng", url: alpha.url, timeout_ms: 3000, ...common },
    beta: { type: "searxng", url: beta.url, timeout_ms: 3000, ...common },
  };
}

function routing(
  distribution: 0 | 1 | 2,
  order: readonly string[] = ["alpha", "beta"],
): Record<string, unknown> {
  return {
    distribution,
    categories: {
      general: { mode: "auto", rotating: [...order], order: [...order] },
    },
  };
}

// ---- 原生供应商本地协议夹具 ----

interface VendorRequest {
  method: string;
  pathname: string;
  authorization: string;
  body: Record<string, unknown>;
}

interface VendorFixture {
  url: string;
  requests: VendorRequest[];
  protocolRequests(): VendorRequest[];
  close(): Promise<void>;
}

function jsonBody(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function tavilySearchResponse(body: Record<string, unknown>): unknown {
  const query = String(body.query ?? "");
  return {
    results: [
      {
        url: `https://tavily.example/${encodeURIComponent(query)}`,
        title: "Tavily Local Hit",
        content: `TAVILY_SEARCH_MARKER ${query}`,
        score: 0.9,
      },
    ],
  };
}

function tavilyExtractResponse(body: Record<string, unknown>): unknown {
  const urls = Array.isArray(body.urls) ? body.urls : [];
  const target = String(urls[0] ?? body.url ?? "https://target.example/tavily");
  return {
    results: [{ url: target, raw_content: "TAVILY_FETCH_MARKER" }],
    failed_results: [],
  };
}

function firecrawlSearchResponse(body: Record<string, unknown>): unknown {
  const query = String(body.query ?? "");
  return {
    success: true,
    data: {
      web: [
        {
          url: `https://firecrawl.example/${encodeURIComponent(query)}`,
          title: "Firecrawl Local Hit",
          description: `FIRECRAWL_SEARCH_MARKER ${query}`,
        },
      ],
    },
  };
}

function firecrawlScrapeResponse(body: Record<string, unknown>): unknown {
  return {
    success: true,
    data: {
      markdown: "FIRECRAWL_FETCH_MARKER",
      content: "FIRECRAWL_FETCH_MARKER",
      metadata: {
        title: "Firecrawl Local Page",
        sourceURL: String(body.url ?? "https://target.example/firecrawl"),
        statusCode: 200,
      },
    },
  };
}

function isScrapePath(pathname: string): boolean {
  return pathname === "/v2/scrape" || pathname === "/v1/scrape" || pathname.endsWith("/scrape");
}

function vendorResponse(pathname: string, body: Record<string, unknown>): unknown {
  if (pathname === "/search") return tavilySearchResponse(body);
  if (pathname === "/extract") return tavilyExtractResponse(body);
  if (pathname === "/v2/search") return firecrawlSearchResponse(body);
  if (isScrapePath(pathname)) return firecrawlScrapeResponse(body);
  return undefined;
}

async function startVendorFixture(): Promise<VendorFixture> {
  const requests: VendorRequest[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createHttpServer((req, res) => {
    void (async () => {
      const rawUrl = req.url ?? "/";
      const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const body = jsonBody(await readBody(req));
      requests.push({
        method: req.method ?? "GET",
        pathname,
        authorization: String(req.headers.authorization ?? ""),
        body,
      });
      if (pathname === "/web-fallback") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          '<!doctype html><html><body><article><h1>Web Fallback</h1><p>WEB FALLBACK MARKER</p></article></body></html>',
        );
        return;
      }
      const payload = vendorResponse(pathname, body);
      if (payload === undefined) {
        writeJson(res, 404, { error: `未知本地协议路径：${pathname}` });
        return;
      }
      writeJson(res, 200, payload);
    })().catch((error: unknown) => {
      if (!res.headersSent) writeJson(res, 500, { error: String(error) });
      else res.destroy();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  };
  defer(close);
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    protocolRequests: () => requests.filter((item) => item.pathname !== "/web-fallback"),
    close,
  };
}

function preloadSource(): string {
  return [
    "const realFetch = globalThis.fetch;",
    "globalThis.fetch = async (input, init) => {",
    '  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;',
    "  if (typeof raw === \"string\") {",
    "    let url;",
    "    try { url = new URL(raw); } catch { url = undefined; }",
    "    if (url && (url.hostname === \"api.tavily.com\" || url.hostname === \"api.firecrawl.dev\")) {",
    "      const origin = process.env.ASG_E2E_VENDOR_ORIGIN;",
    "      if (!origin) throw new Error(\"缺少本地协议模拟地址\");",
    "      const local = new URL(url.pathname + url.search, origin).href;",
    "      if (input instanceof Request) return realFetch(new Request(local, input), init);",
    "      return realFetch(local, init);",
    "    }",
    "  }",
    "  return realFetch(input, init);",
    "};",
    "",
  ].join("\n");
}

async function withVendorEnv<T>(
  ws: Pick<E2eWorkspace, "preloadPath">,
  origin: string,
  task: () => Promise<T>,
): Promise<T> {
  const savedNodeOptions = process.env.NODE_OPTIONS;
  const savedOrigin = process.env.ASG_E2E_VENDOR_ORIGIN;
  const importOption = `--import ${pathToFileURL(ws.preloadPath).href}`;
  process.env.NODE_OPTIONS = [savedNodeOptions, importOption]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ");
  process.env.ASG_E2E_VENDOR_ORIGIN = origin;
  try {
    return await task();
  } finally {
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
    if (savedOrigin === undefined) delete process.env.ASG_E2E_VENDOR_ORIGIN;
    else process.env.ASG_E2E_VENDOR_ORIGIN = savedOrigin;
  }
}

interface CapabilityRecord {
  tool: string;
  sourceId: string;
  available: boolean;
  capability: Record<string, unknown>;
}

async function capabilityCatalog(client: Client, tool: "search" | "fetch"): Promise<CapabilityRecord[]> {
  const result = await client.callTool({
    name: "search_capabilities",
    arguments: { tool, limit: 50 },
  });
  expect(result.isError).not.toBe(true);
  const data = result.structuredContent as { results?: CapabilityRecord[] } | undefined;
  expect(Array.isArray(data?.results), "search_capabilities 缺少结构化 results").toBe(true);
  return data?.results ?? [];
}

function capabilityId(records: readonly CapabilityRecord[], pattern: RegExp, label: string): string {
  const ids = [...new Set(records.map((item) => item.sourceId))];
  const found = ids.find((id) => pattern.test(id));
  expect(found, `未发现 ${label}；实际 sourceId=${ids.join(", ")}`).toBeDefined();
  return found!;
}

function callResultText(content: unknown): string {
  return (content as Array<{ type?: string; text?: string }>)
    .map((item) => (item.type === "text" && typeof item.text === "string" ? item.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

async function callMcpFetch(
  client: Client,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const result = await client.callTool({ name: "fetch", arguments: args });
  return { isError: result.isError === true, text: callResultText(result.content) };
}

describe("来源网关真实入口：SearXNG 双实例与 SQLite 状态", () => {
  it("distribution=1 让 CLI/Python 与本地 stdio MCP 两个独立进程严格轮询", { timeout: 120_000 }, async () => {
    const ws = createWorkspace("asg-source-roundrobin-");
    const alpha = await startMarkerSearxng("ALPHA_SEARCH_MARKER", "alpha");
    const beta = await startMarkerSearxng("BETA_SEARCH_MARKER", "beta");
    await writeGatewayFiles(ws.root, {
      search: {
        sources: searxngSources(alpha, beta),
        routing: routing(1),
      },
    });
    const host = await startStdioHost(ws.root, ws.workB);
    defer(() => host.close());

    const first = await runCliSearch(ws.root, ws.workA, "rotationone", { limit: 1 });
    expect(searchText(first)).toContain("ALPHA_SEARCH_MARKER");
    expect(searchText(first)).not.toContain("BETA_SEARCH_MARKER");

    const second = await runStdioSearch(host, "rotationtwo", { limit: 1 });
    expect(searchText(second)).toContain("BETA_SEARCH_MARKER");
    expect(searchText(second)).not.toContain("ALPHA_SEARCH_MARKER");

    const third = await runCliSearch(ws.root, ws.workA, "rotationthree", { limit: 1 });
    expect(searchText(third)).toContain("ALPHA_SEARCH_MARKER");

    const fourth = await runStdioSearch(host, "rotationfour", { limit: 1 });
    expect(searchText(fourth)).toContain("BETA_SEARCH_MARKER");

    expect(alpha.searchRequests.map((record) => record.query)).toEqual([
      "rotationone",
      "rotationthree",
    ]);
    expect(beta.searchRequests.map((record) => record.query)).toEqual([
      "rotationtwo",
      "rotationfour",
    ]);
  });

  it("distribution=2 跨请求固定使用首源，正常成功不额外出站，失败当次切换下一源", { timeout: 120_000 }, async () => {
    const ws = createWorkspace("asg-source-fixed-order-");
    const order: string[] = [];
    let alphaFailing = false;
    const alpha = await startMarkerSearxng(
      "ALPHA_SEARCH_MARKER",
      "alpha",
      order,
      () => alphaFailing,
    );
    const beta = await startMarkerSearxng("BETA_SEARCH_MARKER", "beta", order);
    await writeGatewayFiles(ws.root, {
      search: {
        sources: searxngSources(alpha, beta),
        routing: routing(2),
      },
    });

    // 正常成功：即使 limit=2 也不额外查询后续源，且跨请求/跨进程持续使用首源。
    const first = await runCliSearch(ws.root, ws.workA, "fixedone", { limit: 2 });
    expect(first.texts).toHaveLength(1);
    expect(searchText(first)).toContain("ALPHA_SEARCH_MARKER");
    expect(order).toEqual(["alpha"]);

    const second = await runCliSearch(ws.root, ws.workB, "fixedtwo", { limit: 2 });
    expect(searchText(second)).toContain("ALPHA_SEARCH_MARKER");
    expect(order).toEqual(["alpha", "alpha"]);
    expect(beta.searchRequests).toHaveLength(0);

    // 首源当次失败：同一请求内切换到下一源。
    alphaFailing = true;
    const failedOver = await runCliSearch(ws.root, ws.workA, "fixedfail", { limit: 2 });
    expect(failedOver.texts).toHaveLength(1);
    expect(searchText(failedOver)).toContain("BETA_SEARCH_MARKER");
    expect(order).toEqual(["alpha", "alpha", "alpha", "beta"]);
    expect(alpha.searchRequests).toHaveLength(3);
    expect(beta.searchRequests).toHaveLength(1);

    // 恢复后仍从首源开始，不使用轮换游标。
    alphaFailing = false;
    const recovered = await runCliSearch(ws.root, ws.workB, "fixedrecovered", { limit: 2 });
    expect(searchText(recovered)).toContain("ALPHA_SEARCH_MARKER");
    expect(order).toEqual(["alpha", "alpha", "alpha", "beta", "alpha"]);
    expect(beta.searchRequests).toHaveLength(1);
  });

  it("逐源 quota.limit=1/period=once 跨独立进程共享，耗尽后跳过且不再出站", { timeout: 120_000 }, async () => {
    const ws = createWorkspace("asg-source-quota-once-");
    const alpha = await startMarkerSearxng("ALPHA_SEARCH_MARKER", "alpha");
    const beta = await startMarkerSearxng("BETA_SEARCH_MARKER", "beta");
    await writeGatewayFiles(ws.root, {
      search: {
        sources: searxngSources(alpha, beta, { limit: 1, period: "once" }),
        routing: routing(2),
      },
    });

    const first = await runCliSearch(ws.root, ws.workA, "quotaone", { limit: 1 });
    expect(searchText(first)).toContain("ALPHA_SEARCH_MARKER");
    expect(alpha.searchRequests).toHaveLength(1);
    expect(beta.searchRequests).toHaveLength(0);

    const second = await runCliSearch(ws.root, ws.workB, "quotatwo", { limit: 1 });
    expect(searchText(second)).toContain("BETA_SEARCH_MARKER");
    expect(alpha.searchRequests).toHaveLength(1);
    expect(beta.searchRequests).toHaveLength(1);

    const third = await runCliSearch(ws.root, ws.workA, "quotathree", { limit: 1 });
    expect(third.ok).toBe(false);
    expect(third.code).toBe("SEARCH_UPSTREAM");
    expect(third.message ?? "").toMatch(/额度已耗尽|quota_exhausted/);
    expect(alpha.searchRequests).toHaveLength(1);
    expect(beta.searchRequests).toHaveLength(1);
  });
});

describe("来源网关真实入口：Tavily/Firecrawl 本地协议与共享预算", () => {
  function nativeKeys(): Record<string, unknown> {
    return {
      search: {
        tavily: { api_key: "tvly-local-e2e-key" },
        firecrawl: { api_key: "fc-local-e2e-key" },
      },
    };
  }

  it("本地协议模拟：目录发现、Tavily/Firecrawl 搜索与抓取均不出站", { timeout: 120_000 }, async () => {
    const ws = createWorkspace("asg-source-native-protocol-");
    const vendor = await startVendorFixture();
    await writeGatewayFiles(ws.root, {
      search: {
        tavily: { enabled: true, limit: 5 },
        firecrawl: { enabled: true, limit: 5 },
      },
      fetch: {
        tavily: { enabled: true, timeout_ms: 5000 },
        firecrawl: { enabled: true, timeout_ms: 5000 },
      },
      secrets: nativeKeys(),
    });
    const host = await withVendorEnv(ws, vendor.url, () =>
      startHttpHost(ws.root, ws.workA),
    );
    defer(() => host.close());

    const fetchCaps = await capabilityCatalog(host.client, "fetch");
    const tavilyFetchId = capabilityId(fetchCaps, /tavily/i, "Tavily 抓取能力");
    const firecrawlFetchId = capabilityId(fetchCaps, /firecrawl/i, "Firecrawl 抓取能力");
    expect(fetchCaps.some((item) => item.sourceId === "builtin:web")).toBe(true);

    const searchCaps = await capabilityCatalog(host.client, "search");
    const tavilySearchId = capabilityId(searchCaps, /tavily/i, "Tavily 搜索源");
    const firecrawlSearchId = capabilityId(searchCaps, /firecrawl/i, "Firecrawl 搜索源");

    const firecrawlFetch = await withVendorEnv(ws, vendor.url, () =>
      runCliFetch(ws.root, ws.workB, "https://target.example/firecrawl", firecrawlFetchId),
    );
    expect(firecrawlFetch.ok, firecrawlFetch.message ?? firecrawlFetch.code ?? "").toBe(true);
    expect(firecrawlFetch.text).toContain("FIRECRAWL_FETCH_MARKER");

    const tavilyFetch = await callMcpFetch(host.client, {
      target: "https://target.example/tavily",
      source: tavilyFetchId,
    });
    expect(tavilyFetch.isError, tavilyFetch.text).toBe(false);
    expect(tavilyFetch.text).toContain("TAVILY_FETCH_MARKER");

    const tavilySearch = await withVendorEnv(ws, vendor.url, () =>
      runCliSearch(ws.root, ws.workB, "tavily local query", {
        engines: [tavilySearchId],
        categories: ["general"],
        limit: 1,
      }),
    );
    expect(searchText(tavilySearch)).toContain("TAVILY_SEARCH_MARKER");

    const firecrawlSearch = await host.client.callTool({
      name: "search",
      arguments: {
        query: "firecrawl local query",
        engines: firecrawlSearchId,
        categories: "general",
        num_results: 1,
      },
    });
    expect(firecrawlSearch.isError).not.toBe(true);
    expect(callResultText(firecrawlSearch.content)).toContain("FIRECRAWL_SEARCH_MARKER");

    const requests = vendor.protocolRequests();
    expect(requests.map((item) => item.pathname)).toEqual(
      expect.arrayContaining(["/extract", "/v2/scrape", "/search", "/v2/search"]),
    );
    expect(requests.find((item) => item.pathname === "/extract")?.authorization).toContain(
      "tvly-local-e2e-key",
    );
    expect(requests.find((item) => item.pathname === "/v2/scrape")?.authorization).toContain(
      "fc-local-e2e-key",
    );
    expect(requests.find((item) => item.pathname === "/search")?.body).toMatchObject({
      query: "tavily local query",
    });
    expect(requests.find((item) => item.pathname === "/v2/search")?.body).toMatchObject({
      query: "firecrawl local query",
    });
  });

  it("搜索与抓取共享厂商预算，耗尽后自动回退内置 Web 抓取本地页面", { timeout: 120_000 }, async () => {
    const ws = createWorkspace("asg-source-shared-budget-");
    const vendor = await startVendorFixture();
    await writeGatewayFiles(ws.root, {
      search: {
        // Tavily 预算只在搜索侧声明，抓取侧继承同一账户额度。
        tavily: { enabled: true, limit: 5, quota: { limit: 1, period: "once" } },
        // Firecrawl 预算只在抓取侧声明，搜索侧继承同一账户额度。
        firecrawl: { enabled: true, limit: 5 },
      },
      fetch: {
        tavily: { enabled: true, timeout_ms: 5000 },
        firecrawl: { enabled: true, timeout_ms: 5000, quota: { limit: 2, period: "once" } },
      },
      secrets: nativeKeys(),
    });
    const host = await withVendorEnv(ws, vendor.url, () =>
      startHttpHost(ws.root, ws.workA),
    );
    defer(() => host.close());

    const searchCaps = await capabilityCatalog(host.client, "search");
    const tavilySearchId = capabilityId(searchCaps, /tavily/i, "Tavily 搜索源");
    const firecrawlSearchId = capabilityId(searchCaps, /firecrawl/i, "Firecrawl 搜索源");

    // CLI 独立进程消耗 Tavily 搜索预算。
    const tavilySearch = await withVendorEnv(ws, vendor.url, () =>
      runCliSearch(ws.root, ws.workB, "shared tavily", {
        engines: [tavilySearchId],
        categories: ["general"],
        limit: 1,
      }),
    );
    expect(searchText(tavilySearch)).toContain("TAVILY_SEARCH_MARKER");

    // HTTP MCP 进程消耗 Firecrawl 搜索预算（默认 10 条 = 2 credits，恰好打满 once=2）。
    const firecrawlSearch = await host.client.callTool({
      name: "search",
      arguments: {
        query: "shared firecrawl",
        engines: firecrawlSearchId,
        categories: "general",
        num_results: 1,
      },
    });
    expect(firecrawlSearch.isError).not.toBe(true);
    expect(callResultText(firecrawlSearch.content)).toContain("FIRECRAWL_SEARCH_MARKER");

    const beforeFetch = vendor.protocolRequests().length;
    const fallback = await callMcpFetch(host.client, {
      target: `${vendor.url}/web-fallback`,
    });
    expect(fallback.isError, fallback.text).toBe(false);
    expect(fallback.text).toContain("WEB FALLBACK MARKER");
    expect(vendor.protocolRequests()).toHaveLength(beforeFetch);
    expect(vendor.requests.filter((item) => item.pathname === "/web-fallback")).toHaveLength(1);

    // 预算耗尽在独立进程与后续请求中保持，不再次请求 Tavily。
    const blocked = await withVendorEnv(ws, vendor.url, () =>
      runCliSearch(ws.root, ws.workB, "shared blocked", {
        engines: [tavilySearchId],
        categories: ["general"],
        limit: 1,
      }),
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("SEARCH_UPSTREAM");
    expect(vendor.protocolRequests()).toHaveLength(beforeFetch);
  });
});
