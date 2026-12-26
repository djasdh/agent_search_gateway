/**
 * MCP adapter_only 模式的配置、调用与调度隔离测试。
 *
 * 目标契约：
 * - `adapter_only: true` 仅要求 type/transport/tool，可选 timeout_ms；
 * - 同一来源不得再配置 categories/input/output，普通 MCP 搜索源仍保持严格；
 * - 正式配置加载后，HTTP 与 stdio 均可经内部 ctx.mcp.call 取得原始工具结果；
 * - adapter_only 来源不进入正式源目录/能力目录/全局搜索，显式引用也不直接出站。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineProvider } from "../src/engines/provider.js";
import { buildSourceCatalog } from "../src/engines/source-catalog.js";
import {
  bridgeContext,
  createInternalRuntime,
  expectedRawResult,
  mcpHttpSource,
  startInMemoryGateway,
  startInternalMcpHttpFixture,
  startInternalMcpStdioFixture,
  writeInternalGatewayConfig,
  type InternalRuntime,
} from "./helpers/mcp-internal-fixture.js";

interface PluginObservation {
  ok?: boolean;
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
  error?: {
    name?: string;
    code?: string;
    message?: string;
  };
}

interface CapabilityPayload {
  results: Array<{ sourceId: string }>;
}

const cleanups: Array<() => Promise<void> | void> = [];

function defer(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  defer(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function adapterOnlyHttpSource(
  url: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "mcp",
    adapter_only: true,
    transport: { type: "http", url },
    tool: "lookup",
    ...overrides,
  };
}

function adapterOnlyStdioSource(
  command: string,
  args: readonly string[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "mcp",
    adapter_only: true,
    transport: { type: "stdio", command, args: [...args] },
    tool: "lookup",
    ...overrides,
  };
}

function withField(
  source: Record<string, unknown>,
  field: string,
  value: unknown,
): Record<string, unknown> {
  return { ...source, [field]: value };
}

function withoutField(
  source: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => key !== field),
  );
}

function bridgeEngine(runtime: InternalRuntime, pluginId: string): EngineProvider {
  const engine = runtime.extensions.engines.find((item) => item.pluginId === pluginId);
  if (!engine?.runtime) throw new Error(`缺少插件引擎：${pluginId}`);
  return engine;
}

async function callPlugin(
  runtime: InternalRuntime,
  pluginId: string,
  sourceId: string,
  args: Record<string, unknown>,
): Promise<PluginObservation> {
  const engine = bridgeEngine(runtime, pluginId);
  const result = await engine.runtime!.search(
    JSON.stringify({ op: "call", sourceId, args }),
    { categories: ["mcpbridge"], signal: new AbortController().signal },
    bridgeContext(),
  );
  if (!result.ok) throw new Error(result.error.message);
  return JSON.parse(result.results[0]!.text) as PluginObservation;
}

function capabilitySourceIds(result: unknown): string[] {
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  const payload = structured as CapabilityPayload;
  return payload.results.map((item) => item.sourceId);
}

function toolText(result: unknown): string {
  const content = (result as { content?: unknown }).content as
    | Array<{ type?: string; text?: string }>
    | undefined;
  return (content ?? [])
    .map((item) => (item.type === "text" ? item.text ?? "" : ""))
    .join("\n");
}

const ADAPTER_FORBIDDEN_FIELDS: ReadonlyArray<[string, unknown]> = [
  ["categories", ["general"]],
  ["input", { query: "q", limit: "count" }],
  ["output", { items: "hits", ref: "url", text: "summary", score: "weight" }],
];

const NORMAL_REQUIRED_FIELDS = ["categories", "input", "output"] as const;

describe("search.sources MCP adapter_only 配置", () => {
  it("正式配置接受仅含 type/transport/tool 与可选 timeout_ms 的 adapter_only 来源", () => {
    const root = tempRoot("asg-adapter-only-config-");
    const loaded = writeInternalGatewayConfig({
      root,
      sources: {
        adapter_http: adapterOnlyHttpSource("https://mcp.example.com/rpc"),
        adapter_stdio: adapterOnlyStdioSource(
          "node",
          ["vendor-mcp.mjs"],
          { timeout_ms: 900 },
        ),
      },
    });
    const sources = loaded.settings.search.sources;
    expect(sources.adapter_http as unknown as Record<string, unknown>).toMatchObject({
      type: "mcp",
      adapter_only: true,
      transport: { type: "http", url: "https://mcp.example.com/rpc" },
      tool: "lookup",
    });
    expect(sources.adapter_stdio as unknown as Record<string, unknown>).toMatchObject({
      type: "mcp",
      adapter_only: true,
      transport: { type: "stdio", command: "node", args: ["vendor-mcp.mjs"] },
      tool: "lookup",
      timeout_ms: 900,
    });
  });

  it.each(ADAPTER_FORBIDDEN_FIELDS)(
    "adapter_only 模式拒绝同时配置 %s",
    (field, value) => {
      const root = tempRoot("asg-adapter-only-forbidden-");
      const source = withField(
        adapterOnlyHttpSource("https://mcp.example.com/rpc"),
        field,
        value,
      );
      expect(
        () => writeInternalGatewayConfig({ root, sources: { vendor: source } }),
        field,
      ).toThrow(/校验失败/);
    },
  );

  it.each(NORMAL_REQUIRED_FIELDS)(
    "普通 MCP 模式缺少 %s 仍拒绝",
    (field) => {
      const root = tempRoot("asg-adapter-only-normal-");
      const source = withoutField(mcpHttpSource("https://mcp.example.com/rpc"), field);
      expect(
        () => writeInternalGatewayConfig({ root, sources: { vendor: source } }),
        field,
      ).toThrow(/校验失败/);
    },
  );

  it("普通 MCP 模式缺少全部字段映射时仍拒绝，不被 adapter_only 放宽", () => {
    const root = tempRoot("asg-adapter-only-normal-min-");
    const source = {
      type: "mcp",
      transport: { type: "http", url: "https://mcp.example.com/rpc" },
      tool: "lookup",
    };
    expect(
      () => writeInternalGatewayConfig({ root, sources: { vendor: source } }),
    ).toThrow(/校验失败/);
  });
});

describe("adapter_only 内部 MCP 调用与正式目录隔离", () => {
  it("HTTP：正式配置 + ctx.mcp.call 返回原始 content/structuredContent", async () => {
    const root = tempRoot("asg-adapter-only-http-");
    const fixture = await startInternalMcpHttpFixture();
    defer(() => fixture.close());
    const runtime = await createInternalRuntime({
      root,
      sources: { vendor: adapterOnlyHttpSource(fixture.url) },
      plugins: [{ id: "mcp-bridge", engineName: "mcp_bridge" }],
      extensionEntries: { "mcp-bridge": { mcp_sources: ["vendor"] } },
    });
    defer(() => runtime.close());

    const args = { query: "native-http", marker: "ADAPTER_HTTP", nativeOption: 7 };
    const observed = await callPlugin(runtime, "mcp-bridge", "vendor", args);
    const expected = expectedRawResult(args);

    expect(observed.ok).toBe(true);
    expect(observed.result?.content).toEqual(expected.content);
    expect(observed.result?.structuredContent).toEqual(expected.structuredContent);
    expect(observed.result?.isError).toBeUndefined();
    expect(fixture.calls).toEqual([{ name: "lookup", arguments: args }]);
    expect(fixture.initializeCount()).toBe(1);
  });

  it("stdio：正式配置 + ctx.mcp.call 返回原始 content/structuredContent", async () => {
    const root = tempRoot("asg-adapter-only-stdio-");
    const fixture = startInternalMcpStdioFixture();
    defer(() => fixture.close());
    const runtime = await createInternalRuntime({
      root,
      sources: {
        local: adapterOnlyStdioSource(fixture.command, fixture.args),
      },
      plugins: [{ id: "mcp-local", engineName: "mcp_local" }],
      extensionEntries: { "mcp-local": { mcp_sources: ["local"] } },
    });
    defer(() => runtime.close());

    const args = { query: "native-stdio", marker: "ADAPTER_STDIO", limit: 3 };
    const observed = await callPlugin(runtime, "mcp-local", "local", args);
    const expected = expectedRawResult(args);

    expect(observed.ok).toBe(true);
    expect(observed.result?.content).toEqual(expected.content);
    expect(observed.result?.structuredContent).toEqual(expected.structuredContent);
    expect(observed.result?.isError).toBeUndefined();
    expect(fixture.calls()).toEqual([{ name: "lookup", arguments: args }]);
  });

  it("正式目录不列出 adapter_only，且能力目录查询不触发出站", async () => {
    const root = tempRoot("asg-adapter-only-catalog-");
    const adapterFixture = await startInternalMcpHttpFixture();
    const normalFixture = await startInternalMcpHttpFixture();
    defer(() => adapterFixture.close());
    defer(() => normalFixture.close());
    const loaded = writeInternalGatewayConfig({
      root,
      sources: {
        adapter_vendor: adapterOnlyHttpSource(adapterFixture.url),
        normal_vendor: mcpHttpSource(normalFixture.url),
      },
    });

    const catalog = buildSourceCatalog({
      config: { search: loaded.settings.search },
      secrets: {},
    });
    expect(catalog.byId.has("normal_vendor")).toBe(true);
    expect(catalog.byId.has("adapter_vendor")).toBe(false);

    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    defer(() => cwd.mockRestore());
    const gateway = await startInMemoryGateway(loaded);
    defer(() => gateway.close());

    const hidden = await gateway.client.callTool({
      name: "search_capabilities",
      arguments: {
        query: "adapter_vendor",
        tool: "search",
        match: "exact",
        limit: 50,
      },
    });
    expect(hidden.isError).not.toBe(true);
    expect(capabilitySourceIds(hidden)).not.toContain("adapter_vendor");

    const visible = await gateway.client.callTool({
      name: "search_capabilities",
      arguments: {
        query: "normal_vendor",
        tool: "search",
        match: "exact",
        limit: 50,
      },
    });
    expect(visible.isError).not.toBe(true);
    expect(capabilitySourceIds(visible)).toContain("normal_vendor");
    expect(adapterFixture.requests).toHaveLength(0);
    expect(normalFixture.requests).toHaveLength(0);
  });

  it("全局搜索与显式源选择均不出站 adapter_only；普通源保持可用", async () => {
    const root = tempRoot("asg-adapter-only-search-");
    const adapterFixture = await startInternalMcpHttpFixture();
    const normalFixture = await startInternalMcpHttpFixture();
    defer(() => adapterFixture.close());
    defer(() => normalFixture.close());
    const loaded = writeInternalGatewayConfig({
      root,
      sources: {
        adapter_vendor: adapterOnlyHttpSource(adapterFixture.url),
        normal_vendor: mcpHttpSource(normalFixture.url),
      },
    });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    defer(() => cwd.mockRestore());
    const gateway = await startInMemoryGateway(loaded);
    defer(() => gateway.close());

    const global = await gateway.client.callTool({
      name: "search",
      arguments: {
        query: "global-query",
        categories: ["general"],
        recall_limit: 5,
      },
    });
    expect(global.isError).not.toBe(true);
    expect(toolText(global)).toContain("global-query");
    expect(normalFixture.calls).toEqual([
      { name: "lookup", arguments: { q: "global-query", count: 5 } },
    ]);
    expect(adapterFixture.requests).toHaveLength(0);

    const explicit = await gateway.client.callTool({
      name: "search",
      arguments: {
        query: "explicit-adapter",
        engines: ["adapter_vendor"],
        categories: ["general"],
      },
    });
    expect(explicit.isError).toBe(true);
    expect(toolText(explicit).startsWith("[SEARCH_INVALID]")).toBe(true);
    expect(adapterFixture.requests).toHaveLength(0);
    expect(normalFixture.calls).toHaveLength(1);
  });
});
