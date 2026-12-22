/**
 * 内部 MCP 调用服务端到端红灯测试。
 *
 * 目标接口（全部经真实 V2 manifest、正式 settings/loader、官方 MCP HTTP/stdio
 * 夹具与网关 MCP 端口验证）：
 * - manifest `services` 接受 `"mcp"`；
 * - 管理员在 `extensions.<pluginId>.mcp_sources` 显式列出允许的来源 ID；
 * - 插件实际调用获得 `ctx.mcp.call(sourceId, arguments): Promise<CallToolResult>`；
 * - 只调用白名单内、已配置为 `type: mcp` 的来源及其唯一绑定 `tool`；
 * - 成功/工具级 isError 原样返回 `content` / `structuredContent` / `isError`；
 * - 权限/不可用/超时/取消/上游错误使用稳定错误契约，且请求会话彼此隔离。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import type { EngineProvider } from "../src/engines/provider.js";
import { parseManifest } from "../src/extensions/manifest.js";
import { loadSettingsFrom, type LoadedSettings } from "../src/settings/load.js";
import {
  bridgeContext,
  createInternalRuntime,
  expectedRawResult,
  expectedToolErrorResult,
  installInternalMcpPlugin,
  mcpHttpSource,
  mcpStdioSource,
  startInMemoryGateway,
  startInternalMcpHttpFixture,
  startInternalMcpStdioFixture,
  writeInternalGatewayConfig,
  type InternalRuntime,
} from "./helpers/mcp-internal-fixture.js";

interface ErrorView {
  name: string | null;
  code: string | null;
  message: string;
  category?: string | null;
  status?: number | null;
}

interface BridgeObservation {
  ok?: boolean;
  hasMcp?: boolean;
  hasCall?: boolean;
  saved?: boolean;
  result?: Record<string, unknown>;
  error?: ErrorView;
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

function writeMinimalConfig(root: string, config: unknown): LoadedSettings {
  const configPath = join(root, "gateway.yaml");
  const secretsPath = join(root, "secrets.yaml");
  writeFileSync(configPath, stringifyYaml(config), "utf8");
  return loadSettingsFrom(configPath, secretsPath, {});
}

function bridgeEngine(runtime: InternalRuntime, pluginId: string): EngineProvider {
  const engine = runtime.extensions.engines.find((item) => item.pluginId === pluginId);
  if (!engine?.runtime) throw new Error(`缺少插件引擎：${pluginId}`);
  return engine;
}

async function callBridge(
  engine: EngineProvider,
  payload: unknown,
  signal: AbortSignal = new AbortController().signal,
): Promise<BridgeObservation> {
  const result = await engine.runtime!.search(
    JSON.stringify(payload),
    { categories: ["mcpbridge"], signal },
    bridgeContext(),
  );
  if (!result.ok) throw new Error(result.error.message);
  return JSON.parse(result.results[0]!.text) as BridgeObservation;
}

function callToolText(result: unknown): string {
  if (typeof result !== "object" || result === null) return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item: unknown) => {
      const text = (item as { text?: unknown } | null)?.text;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

async function withRuntime(
  root: string,
  sources: Record<string, unknown>,
  plugins: Array<{ id: string; engineName?: string; services?: string[] }>,
  extensionEntries: Record<string, unknown>,
): Promise<InternalRuntime> {
  const runtime = await createInternalRuntime({ root, sources, plugins, extensionEntries });
  defer(() => runtime.close());
  return runtime;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("内部 MCP 调用服务", () => {
  it("manifest 接受 services 中的 mcp，扩展配置只接受合法 mcp_sources 白名单", () => {
    const base = {
      id: "mcp-bridge",
      name: "MCP Bridge",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      services: ["mcp", "http"],
    };
    expect(parseManifest(JSON.stringify(base)).services).toEqual(["mcp", "http"]);
    expect(() => parseManifest(JSON.stringify({ ...base, services: ["mcp", "mcp"] })))
      .toThrow(/services/);

    const root = tempRoot("asg-mcp-internal-settings-");
    const valid = writeMinimalConfig(root, {
      search: { sources: { vendor: mcpHttpSource("https://mcp.example/rpc") } },
      extensions: { "mcp-bridge": { mcp_sources: ["vendor"] } },
    });
    expect(valid.settings).toMatchObject({
      extensions: { "mcp-bridge": { mcp_sources: ["vendor"] } },
    });

    const invalid = ["vendor", ["vendor", "vendor"], ["http://127.0.0.1/mcp"], [1], ["__proto__"]];
    for (const mcp_sources of invalid) {
      expect(
        () => writeMinimalConfig(root, { extensions: { "mcp-bridge": { mcp_sources } } }),
        JSON.stringify(mcp_sources),
      ).toThrow(/校验失败/);
    }
  });

  it("HTTP 端到端：只调用白名单来源的唯一绑定工具并保留原始结果", async () => {
    const root = tempRoot("asg-mcp-internal-http-");
    const fixture = await startInternalMcpHttpFixture();
    defer(() => fixture.close());
    const runtime = await withRuntime(
      root,
      { vendor: mcpHttpSource(fixture.url) },
      [{ id: "mcp-bridge", engineName: "mcp_bridge" }],
      { "mcp-bridge": { mcp_sources: ["vendor"] } },
    );
    const engine = bridgeEngine(runtime, "mcp-bridge");
    const args = {
      q: "hello",
      marker: "RAW_MARK",
      tool: "other",
      url: "http://evil.invalid/rpc",
      command: "node evil.mjs",
    };
    const observed = await callBridge(engine, { op: "call", sourceId: "vendor", args });
    const expected = expectedRawResult(args);
    expect(observed.ok).toBe(true);
    expect(observed.result?.content).toEqual(expected.content);
    expect(observed.result?.structuredContent).toEqual(expected.structuredContent);
    expect(observed.result?.isError).toBeUndefined();
    expect(fixture.calls).toEqual([{ name: "lookup", arguments: args }]);
    expect(fixture.initializeCount()).toBe(1);
  });

  it("stdio 端到端：工具级 isError 与 content/structuredContent 原样返回", async () => {
    const root = tempRoot("asg-mcp-internal-stdio-");
    const fixture = startInternalMcpStdioFixture();
    defer(() => fixture.close());
    const runtime = await withRuntime(
      root,
      { local: mcpStdioSource(fixture.command, fixture.args) },
      [{ id: "mcp-stdio", engineName: "mcp_stdio" }],
      { "mcp-stdio": { mcp_sources: ["local"] } },
    );
    const engine = bridgeEngine(runtime, "mcp-stdio");
    const args = { q: "stdio-ok", marker: "STDIO_MARK" };
    const ok = await callBridge(engine, { op: "call", sourceId: "local", args });
    const expected = expectedRawResult(args);
    expect(ok.ok).toBe(true);
    expect(ok.result?.content).toEqual(expected.content);
    expect(ok.result?.structuredContent).toEqual(expected.structuredContent);

    const errorArgs = { q: "tool-fail", mode: "tool-error" };
    const failed = await callBridge(engine, { op: "call", sourceId: "local", args: errorArgs });
    const expectedError = expectedToolErrorResult();
    expect(failed.ok).toBe(true);
    expect(failed.result?.isError).toBe(true);
    expect(failed.result?.content).toEqual(expectedError.content);
    expect(failed.result?.structuredContent).toEqual(expectedError.structuredContent);
    expect(fixture.calls()).toEqual([
      { name: "lookup", arguments: args },
      { name: "lookup", arguments: errorArgs },
    ]);
  });

  it("白名单按插件隔离；未授权、未配置或其他类型来源在出站前拒绝", async () => {
    const root = tempRoot("asg-mcp-internal-policy-");
    const allowed = await startInternalMcpHttpFixture();
    const hidden = await startInternalMcpHttpFixture();
    defer(() => allowed.close());
    defer(() => hidden.close());
    const runtime = await withRuntime(
      root,
      {
        allowed: mcpHttpSource(allowed.url),
        hidden: mcpHttpSource(hidden.url),
        web: { type: "searxng", url: new URL(allowed.url).origin, timeout_ms: 1000 },
      },
      [
        { id: "mcp-alpha", engineName: "mcp_alpha" },
        { id: "mcp-beta", engineName: "mcp_beta" },
      ],
      {
        "mcp-alpha": { mcp_sources: ["allowed", "web", "ghost"] },
        "mcp-beta": { mcp_sources: ["hidden"] },
      },
    );
    const alpha = bridgeEngine(runtime, "mcp-alpha");
    const beta = bridgeEngine(runtime, "mcp-beta");

    const hiddenByAlpha = await callBridge(alpha, { op: "call", sourceId: "hidden", args: { q: "no" } });
    expect(hiddenByAlpha).toMatchObject({
      ok: false,
      error: { name: "McpServiceError", code: "MCP_SOURCE_DENIED" },
    });
    expect(hidden.requests).toHaveLength(0);

    const allowedByBeta = await callBridge(beta, { op: "call", sourceId: "allowed", args: { q: "no" } });
    expect(allowedByBeta).toMatchObject({
      ok: false,
      error: { name: "McpServiceError", code: "MCP_SOURCE_DENIED" },
    });
    expect(allowed.requests).toHaveLength(0);

    const arbitraryUrl = await callBridge(alpha, { op: "call", sourceId: allowed.url, args: { q: "no" } });
    const arbitraryCommand = await callBridge(alpha, { op: "call", sourceId: "rm -rf /", args: { q: "no" } });
    for (const rejected of [arbitraryUrl, arbitraryCommand]) {
      expect(rejected).toMatchObject({
        ok: false,
        error: { name: "McpServiceError", code: "MCP_SOURCE_DENIED" },
      });
    }
    expect(allowed.requests).toHaveLength(0);

    const searx = await callBridge(alpha, { op: "call", sourceId: "web", args: { q: "no" } });
    const ghost = await callBridge(alpha, { op: "call", sourceId: "ghost", args: { q: "no" } });
    for (const unavailable of [searx, ghost]) {
      expect(unavailable).toMatchObject({
        ok: false,
        error: { name: "McpServiceError", code: "MCP_SOURCE_UNAVAILABLE" },
      });
    }
    expect(allowed.requests).toHaveLength(0);

    const args = { q: "yes", marker: "ALLOWED" };
    const ok = await callBridge(alpha, { op: "call", sourceId: "allowed", args });
    expect(ok.ok).toBe(true);
    expect(ok.result?.structuredContent).toEqual(expectedRawResult(args).structuredContent);
    expect(allowed.calls).toEqual([{ name: "lookup", arguments: args }]);
    expect(hidden.calls).toHaveLength(0);
  });

  it("仅声明 mcp 服务的插件获得 ctx.mcp；未配置白名单时默认拒绝全部来源", async () => {
    const root = tempRoot("asg-mcp-internal-inject-");
    const fixture = await startInternalMcpHttpFixture();
    defer(() => fixture.close());
    const runtime = await withRuntime(
      root,
      { vendor: mcpHttpSource(fixture.url) },
      [
        { id: "mcp-none", engineName: "mcp_none", services: [] },
        { id: "mcp-empty", engineName: "mcp_empty", services: ["mcp"] },
      ],
      {},
    );
    const noService = await callBridge(bridgeEngine(runtime, "mcp-none"), { op: "probe" });
    expect(noService).toMatchObject({ hasMcp: false, hasCall: false });

    const engine = bridgeEngine(runtime, "mcp-empty");
    expect(await callBridge(engine, { op: "probe" })).toMatchObject({ hasMcp: true, hasCall: true });
    const denied = await callBridge(engine, { op: "call", sourceId: "vendor", args: { q: "no" } });
    expect(denied).toMatchObject({
      ok: false,
      error: { name: "McpServiceError", code: "MCP_SOURCE_DENIED" },
    });
    expect(fixture.requests).toHaveLength(0);
  });

  it("沿用来源 timeout_ms，超时映射为 TimeoutError/MCP_TIMEOUT 且后续请求正常", async () => {
    const root = tempRoot("asg-mcp-internal-timeout-");
    const fixture = await startInternalMcpHttpFixture();
    defer(() => fixture.close());
    const runtime = await withRuntime(
      root,
      { vendor: mcpHttpSource(fixture.url, { timeout_ms: 120 }) },
      [{ id: "mcp-bridge", engineName: "mcp_bridge" }],
      { "mcp-bridge": { mcp_sources: ["vendor"] } },
    );
    const engine = bridgeEngine(runtime, "mcp-bridge");
    const started = Date.now();
    const timedOut = await callBridge(engine, {
      op: "call",
      sourceId: "vendor",
      args: { q: "slow", mode: "delay", delayMs: 2000 },
    });
    expect(timedOut).toMatchObject({
      ok: false,
      error: { name: "TimeoutError", code: "MCP_TIMEOUT" },
    });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(fixture.calls).toHaveLength(1);

    const args = { q: "after-timeout", marker: "AFTER_TIMEOUT" };
    const ok = await callBridge(engine, { op: "call", sourceId: "vendor", args });
    expect(ok.ok).toBe(true);
    expect(ok.result?.content).toEqual(expectedRawResult(args).content);
    expect(fixture.calls).toHaveLength(2);
  });

  it("取消沿当前插件调用传播，并发请求使用独立会话且互不中止", async () => {
    const root = tempRoot("asg-mcp-internal-cancel-");
    const fixture = await startInternalMcpHttpFixture();
    defer(() => fixture.close());
    const runtime = await withRuntime(
      root,
      { vendor: mcpHttpSource(fixture.url, { timeout_ms: 3000 }) },
      [{ id: "mcp-bridge", engineName: "mcp_bridge" }],
      { "mcp-bridge": { mcp_sources: ["vendor"] } },
    );
    const engine = bridgeEngine(runtime, "mcp-bridge");
    const controller = new AbortController();
    const firstArgs = { q: "first", mode: "delay", delayMs: 1200, marker: "FIRST" };
    const first = callBridge(
      engine,
      { op: "call", sourceId: "vendor", args: firstArgs },
      controller.signal,
    );
    await fixture.waitForCalls(1);
    const secondArgs = { q: "second", mode: "delay", delayMs: 120, marker: "SECOND" };
    const second = callBridge(engine, { op: "call", sourceId: "vendor", args: secondArgs });
    await fixture.waitForCalls(2);
    controller.abort();

    const firstOutcome = await first;
    expect(firstOutcome).toMatchObject({
      ok: false,
      error: { name: "AbortError", code: "MCP_ABORTED" },
    });
    const secondOutcome = await second;
    expect(secondOutcome.ok).toBe(true);
    expect(secondOutcome.result?.structuredContent)
      .toEqual(expectedRawResult(secondArgs).structuredContent);
    expect(fixture.initializeCount()).toBe(2);
    expect(fixture.calls.map((call) => call.arguments.marker)).toEqual(["FIRST", "SECOND"]);
  });

  it("ctx.mcp 句柄按当次插件调用失效，保存后跨调用不得再出站", async () => {
    const root = tempRoot("asg-mcp-internal-stale-");
    const fixture = await startInternalMcpHttpFixture();
    defer(() => fixture.close());
    const runtime = await withRuntime(
      root,
      { vendor: mcpHttpSource(fixture.url) },
      [{ id: "mcp-bridge", engineName: "mcp_bridge" }],
      { "mcp-bridge": { mcp_sources: ["vendor"] } },
    );
    const engine = bridgeEngine(runtime, "mcp-bridge");
    expect(await callBridge(engine, { op: "save" })).toMatchObject({ saved: true, hasMcp: true });
    const stale = await callBridge(engine, { op: "stale", sourceId: "vendor", args: { q: "stale" } });
    expect(stale).toMatchObject({
      ok: false,
      error: { name: "AbortError", code: "MCP_ABORTED" },
    });
    expect(fixture.requests).toHaveLength(0);

    const ok = await callBridge(engine, {
      op: "call",
      sourceId: "vendor",
      args: { q: "live", marker: "LIVE" },
    });
    expect(ok.ok).toBe(true);
    expect(fixture.calls).toHaveLength(1);
  });

  it("上游 HTTP 401 沿用既有错误分类并保持脱敏", async () => {
    const root = tempRoot("asg-mcp-internal-upstream-");
    const fixture = await startInternalMcpHttpFixture({ unauthorized: true });
    defer(() => fixture.close());
    const source = mcpHttpSource(fixture.url, {
      transport: { type: "http", url: fixture.url, headers: { Authorization: "Bearer SECRET_MCP_MARKER" } },
    });
    const runtime = await withRuntime(
      root,
      { vendor: source },
      [{ id: "mcp-bridge", engineName: "mcp_bridge" }],
      { "mcp-bridge": { mcp_sources: ["vendor"] } },
    );
    const denied = await callBridge(bridgeEngine(runtime, "mcp-bridge"), {
      op: "call",
      sourceId: "vendor",
      args: { q: "unauthorized" },
    });
    expect(denied).toMatchObject({
      ok: false,
      error: {
        name: "McpServiceError",
        code: "MCP_UPSTREAM",
        category: "authentication",
        status: 401,
      },
    });
    expect(denied.error?.message).not.toContain("SECRET_MCP_MARKER");
    expect(denied.error?.message).not.toContain(fixture.url);
    expect(fixture.requests.length).toBeGreaterThan(0);
  });

  it("正式网关 MCP 端口：插件内部调用与通用 MCP 搜索映射同时保持原行为", async () => {
    const root = tempRoot("asg-mcp-internal-gateway-");
    const fixture = await startInternalMcpHttpFixture();
    defer(() => fixture.close());
    installInternalMcpPlugin(root, "mcp-bridge", { engineName: "mcp_bridge" });
    const loaded = writeInternalGatewayConfig({
      root,
      search: { max_result_chars: 4000 },
      sources: { vendor: mcpHttpSource(fixture.url) },
      extensionEntries: { "mcp-bridge": { mcp_sources: ["vendor"] } },
    });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    defer(() => cwd.mockRestore());
    const gateway = await startInMemoryGateway(loaded);
    defer(() => gateway.close());

    const internalArgs = { q: "raw-only", marker: "GATEWAY_RAW" };
    const internal = await gateway.client.callTool({
      name: "search",
      arguments: {
        query: JSON.stringify({ op: "call", sourceId: "vendor", args: internalArgs }),
        categories: ["mcpbridge"],
        engines: ["gateway.search:mcp_bridge"],
      },
    });
    const internalText = callToolText(internal);
    expect(internal.isError, internalText).not.toBe(true);
    expect(internalText).toContain("raw:GATEWAY_RAW");
    expect(fixture.calls).toEqual([{ name: "lookup", arguments: internalArgs }]);

    const generic = await gateway.client.callTool({
      name: "search",
      arguments: { query: "search-query", categories: ["general"], engines: ["vendor"], recall_limit: 5 },
    });
    const genericText = callToolText(generic);
    expect(generic.isError, genericText).not.toBe(true);
    expect(genericText).toContain("[vendor summary search-query](https://vendor.example/search-query)");
    expect(genericText.split("https://vendor.example/search-query")).toHaveLength(2);
    expect(genericText).not.toContain("web@https://vendor.example/search-query");
    expect(fixture.calls[1]).toEqual({
      name: "lookup",
      arguments: { q: "search-query", count: 5 },
    });
  });
});
