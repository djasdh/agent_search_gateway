import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { extensionsDir, loadExtensions } from "../src/extensions/loader.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchMetrics, type SearchOutcome } from "../src/search/service.js";
import { closeGatewayRuntime, createServer, startHttpServer } from "../src/server.js";
import type { Settings } from "../src/settings/index.js";
import { configureWeb, makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

const realSetTimeout = globalThis.setTimeout.bind(globalThis);

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => realSetTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`等待条件超时：${label}`);
    }
    await sleep(5);
  }
}

interface LoopbackServer {
  url: string;
  port: number;
  server: Server;
  sockets: Set<Socket>;
  connections: number;
}

type LoopbackHandler = (req: import("node:http").IncomingMessage, res: ServerResponse, url: URL) => void;

async function startLoopback(handler: LoopbackHandler, port = 0): Promise<LoopbackServer> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createHttpServer((req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      handler(req, res, url);
    } catch (err) {
      res.statusCode = 500;
      res.end(`handler error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  server.on("connection", (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const actualPort = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    server,
    sockets,
    connections,
  };
}

async function stopLoopback(loopback: LoopbackServer): Promise<void> {
  for (const socket of loopback.sockets) socket.destroy();
  loopback.sockets.clear();
  await new Promise<void>((resolve) => {
    loopback.server.close(() => resolve());
    loopback.server.closeAllConnections?.();
  });
}

const JSON_HEADERS = { "Content-Type": "application/json" };

function searxBody(query: string): string {
  return JSON.stringify({
    query,
    results: [
      {
        url: `https://loop.example/${encodeURIComponent(query)}`,
        title: `LoopHit:${query}`,
        content: `loop content ${query}`,
        engine: "mock",
        score: 0.9,
      },
    ],
  });
}

function writeBrokenJson(res: ServerResponse): void {
  res.writeHead(200, JSON_HEADERS);
  res.write('{"results":[{"url":"https://partial.example/');
  res.socket?.destroy();
}

function writeLoopbackJson(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

function handleHttpSearchQuery(url: URL, res: ServerResponse, onHang: () => void): void {
  const q = url.searchParams.get("q") ?? "";
  if (q === "http-hang") {
    onHang();
    return;
  }
  if (q === "http-break") {
    writeBrokenJson(res);
    return;
  }
  writeLoopbackJson(res, {
    results: [
      {
        url: `https://http.example/${encodeURIComponent(q)}`,
        title: `HttpHit:${q}`,
        content: "http loop content",
        engine: "mock",
        score: 0.9,
      },
    ],
  });
}

function handleHttpSearchRoute(url: URL, res: ServerResponse, onHang: () => void): void {
  if (url.pathname === "/config") {
    writeLoopbackJson(res, {
      engines: [{ name: "mock", enabled: true }],
      categories: ["general"],
    });
    return;
  }
  if (url.pathname === "/") {
    writeLoopbackJson(res, { ok: true });
    return;
  }
  if (url.pathname !== "/search") {
    writeLoopbackJson(res, { error: "not found" }, 404);
    return;
  }
  handleHttpSearchQuery(url, res, onHang);
}

function searchOutcomeStatus(outcome: SearchOutcome): { ok: boolean; code?: string; text: string } {
  return { ok: outcome.ok, code: outcome.code, text: outcome.text };
}

async function settleSearch(
  promise: Promise<SearchOutcome>,
): Promise<{ status: "resolved"; outcome: SearchOutcome } | { status: "rejected"; error: unknown }> {
  try {
    return { status: "resolved", outcome: await promise };
  } catch (error) {
    return { status: "rejected", error };
  }
}

function searchSettings(searxngUrl: string, overrides: Parameters<typeof makeSettings>[0] = {}): Settings {
  const settings = makeSettings({
    search: {
      sources: {
        searxng: { type: "searxng", url: searxngUrl, timeout_ms: 120 },
      },
      max_concurrent: 1,
      max_results: 10,
      max_results_cap: 50,
      reverse_image: { enabled: false },
      deepseek: { enabled: false },
    },
    rerank: { enabled: false, engine_boost: {} },
    ...overrides,
  });
  configureWeb(settings, "fallback");
  return settings;
}

describe("真实 loopback：SearchService 连接复用、断流恢复、超时释放与下游重启", () => {
  it("顺序请求复用连接；截断/超时后释放槽位并恢复；下游同端口重启后可再次搜索", async () => {
    const searchRequests: Array<{ q: string; socket: Socket }> = [];
    let active = 0;
    let maxActive = 0;
    let hangAborted = 0;

    const handler: LoopbackHandler = (req, res, url) => {
      if (url.pathname === "/config") {
        res.writeHead(200, JSON_HEADERS);
        res.end(
          JSON.stringify({
            engines: [{ name: "mock", enabled: true }],
            categories: ["general"],
          }),
        );
        return;
      }
      if (url.pathname !== "/search") {
        res.writeHead(404, JSON_HEADERS);
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }

      const q = url.searchParams.get("q") ?? "";
      const socket = req.socket;
      searchRequests.push({ q, socket });
      active += 1;
      maxActive = Math.max(maxActive, active);
      let released = false;
      const releaseActive = (): void => {
        if (released) return;
        released = true;
        active -= 1;
      };
      res.once("finish", releaseActive);
      res.once("close", releaseActive);

      if (q === "hang-case") {
        res.once("close", () => {
          if (!res.writableEnded) hangAborted += 1;
        });
        return;
      }
      if (q === "break-case") {
        writeBrokenJson(res);
        return;
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(searxBody(q));
    };

    let firstServer = await startLoopback(handler);
    let currentServer: LoopbackServer | undefined = firstServer;
    const svc = createSearchService(
      searchServiceDeps(searchSettings(firstServer.url)),
      domainFilter,
      silentLogger,
    );

    try {
      for (let i = 0; i < 6; i += 1) {
        const outcome = await svc.search({ query: `reuse-${i}` });
        expect(outcome.ok).toBe(true);
        expect(outcome.text).toContain(`LoopHit:reuse-${i}`);
      }
      const reuseRequests = searchRequests.filter((r) => r.q.startsWith("reuse-"));
      const searchSockets = new Set(reuseRequests.map((r) => r.socket));
      expect(reuseRequests).toHaveLength(6);
      expect(searchSockets.size, "连续搜索应复用有界数量的 keep-alive 连接").toBeLessThanOrEqual(2);
      expect(searchSockets.size, "连续搜索不得为每次请求新建连接").toBeLessThan(reuseRequests.length);

      const broken = await svc.search({ query: "break-case" });
      expect(searchOutcomeStatus(broken)).toMatchObject({ ok: false, code: "SEARCH_UPSTREAM" });
      expect(broken.text).toContain("搜索失败");
      const afterBroken = await svc.search({ query: "after-break" });
      expect(afterBroken.ok).toBe(true);
      expect(afterBroken.text).toContain("LoopHit:after-break");

      const hung = svc.search({ query: "hang-case" });
      await waitFor(() => searchRequests.some((r) => r.q === "hang-case"), "hang-case 到达上游");
      const queued = svc.search({ query: "queued-case" });
      await sleep(25);
      expect(
        searchRequests.some((r) => r.q === "queued-case"),
        "并发槽未释放时排队请求不得提前发起上游调用",
      ).toBe(false);

      const hungOutcome = await hung;
      expect(searchOutcomeStatus(hungOutcome)).toMatchObject({ ok: false, code: "SEARCH_TIMEOUT" });
      const queuedOutcome = await queued;
      expect(queuedOutcome.ok).toBe(true);
      expect(queuedOutcome.text).toContain("LoopHit:queued-case");
      expect(maxActive, "真实 loopback 并发活跃数不得超过 max_concurrent=1").toBe(1);
      await waitFor(() => hangAborted >= 1, "上游观察到超时取消关闭连接");

      const oldPort = firstServer.port;
      await stopLoopback(firstServer);
      currentServer = undefined;

      const down = await svc.search({ query: "down-case" });
      expect(searchOutcomeStatus(down)).toMatchObject({ ok: false, code: "SEARCH_UPSTREAM" });
      expect(down.text).toContain("搜索失败");

      const restarted = await startLoopback(handler, oldPort);
      currentServer = restarted;
      const recovered = await svc.search({ query: "recovered-case" });
      expect(recovered.ok).toBe(true);
      expect(recovered.text).toContain("LoopHit:recovered-case");
    } finally {
      if (currentServer) await stopLoopback(currentServer);
    }
  });

  it("观测回调抛错不改变搜索结果且不阻止排队请求（旧实现复现：Promise 被拒绝）", async () => {
    const loopback = await startLoopback((_req, res, url) => {
      if (url.pathname === "/config") {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ engines: [{ name: "mock", enabled: true }], categories: ["general"] }));
        return;
      }
      const q = url.searchParams.get("q") ?? "";
      res.writeHead(200, JSON_HEADERS);
      res.end(searxBody(q));
    });
    try {
      const settings = searchSettings(loopback.url);
      const svc = createSearchService(
        searchServiceDeps(settings),
        domainFilter,
        silentLogger,
        {
          metricsSink: (_metrics: SearchMetrics) => {
            throw new Error("metrics sink boom");
          },
        },
      );

      const first = settleSearch(svc.search({ query: "metrics-1" }));
      const second = settleSearch(svc.search({ query: "metrics-2" }));
      const [a, b] = await Promise.all([first, second]);
      expect(a.status, "观测回调异常不得使 SearchService.search Promise 拒绝").toBe("resolved");
      expect(b.status, "观测回调异常不得使 SearchService.search Promise 拒绝").toBe("resolved");
      if (a.status === "resolved") {
        expect(a.outcome.ok).toBe(true);
        expect(a.outcome.text).toContain("LoopHit:metrics-1");
      }
      if (b.status === "resolved") {
        expect(b.outcome.ok).toBe(true);
        expect(b.outcome.text).toContain("LoopHit:metrics-2");
      }
    } finally {
      await stopLoopback(loopback);
    }
  });
});

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function parseMcpMessage(text: string): {
  result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
} {
  const line = text.split(/\r?\n/).find((item) => item.startsWith("data: "));
  return JSON.parse(line ? line.slice("data: ".length) : text);
}

async function initMcpSession(base: string): Promise<string> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: MCP_HEADERS,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "connection-test", version: "1" },
      },
    }),
  });
  expect(res.status).toBe(200);
  const sessionId = res.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();
  await res.text();
  return sessionId!;
}

let nextMcpRequestId = 2;

async function mcpToolCall(
  base: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ status: number; message: ReturnType<typeof parseMcpMessage>; raw: string }> {
  const id = nextMcpRequestId++;
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...MCP_HEADERS, "Mcp-Session-Id": sessionId },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal,
  });
  const raw = await res.text();
  return { status: res.status, message: parseMcpMessage(raw), raw };
}

function mcpResultText(message: ReturnType<typeof parseMcpMessage>): string {
  return (message.result?.content ?? [])
    .map((item) => item.text ?? "")
    .join("\n");
}

function mcpIsError(message: ReturnType<typeof parseMcpMessage>): boolean | undefined {
  return message.result?.isError;
}

describe("真实 loopback：HTTP 接口搜索稳定性、断流恢复与客户端取消后的槽位释放", () => {
  let downloadDir = "";
  let loopback: LoopbackServer | undefined;
  let httpServer: Awaited<ReturnType<typeof startHttpServer>> | undefined;

  beforeAll(() => {
    downloadDir = mkdtempSync(join(tmpdir(), "asg-connection-http-"));
  });

  afterAll(async () => {
    if (httpServer) await httpServer.close();
    await closeGatewayRuntime();
    if (loopback) await stopLoopback(loopback);
    if (downloadDir) rmSync(downloadDir, { recursive: true, force: true });
  });

  it("tools/call search 经真实 HTTP/loopback 成功、断流失败后恢复；客户端取消不阻塞后续请求", async () => {
    let hangStartedResolve: (() => void) | undefined;
    const hangStarted = new Promise<void>((resolve) => {
      hangStartedResolve = resolve;
    });

    loopback = await startLoopback((_req, res, url) => {
      handleHttpSearchRoute(url, res, () => {
        hangStartedResolve?.();
      });
    });

    const settings = searchSettings(loopback.url, {
      gateway: { host: "127.0.0.1", port: 0 },
      fetch: {
        download_dir: downloadDir,
        download_ttl_ms: 604800000,
        download_max_total_bytes: 4294967296,
        files_route: true,
        block_private_ips: false,
      },
      ad_filter: { enabled: false, level: "off" },
      browser: { enabled: false },
      embedding: { enabled: false },
    });

    httpServer = await startHttpServer(
      { settings, secrets: makeSecrets(), logger: silentLogger },
      createServer,
    );
    const base = `http://127.0.0.1:${new URL(httpServer.url).port}`;
    const sessionId = await initMcpSession(base);

    const healthy = await mcpToolCall(base, sessionId, "search", { query: "http-ok" });
    expect(healthy.status).toBe(200);
    expect(mcpIsError(healthy.message) ?? false).toBe(false);
    expect(mcpResultText(healthy.message)).toContain("HttpHit:http-ok");

    const broken = await mcpToolCall(base, sessionId, "search", { query: "http-break" });
    expect(broken.status).toBe(200);
    expect(mcpIsError(broken.message)).toBe(true);
    expect(mcpResultText(broken.message)).toContain("搜索失败");

    const recovered = await mcpToolCall(base, sessionId, "search", { query: "http-recovered" });
    expect(mcpIsError(recovered.message) ?? false).toBe(false);
    expect(mcpResultText(recovered.message)).toContain("HttpHit:http-recovered");

    const abortController = new AbortController();
    const cancelledRequest = mcpToolCall(
      base,
      sessionId,
      "search",
      { query: "http-hang" },
      abortController.signal,
    );
    await Promise.race([
      hangStarted,
      sleep(2_000).then(() => {
        throw new Error("http-hang 未到达上游");
      }),
    ]);
    abortController.abort();
    await expect(cancelledRequest).rejects.toThrow();

    // 客户端断开后，网关仍须在搜索超时后释放并发槽，让后续请求经同一会话成功返回。
    const afterCancel = await mcpToolCall(base, sessionId, "search", { query: "http-after-cancel" });
    expect(afterCancel.status).toBe(200);
    expect(mcpIsError(afterCancel.message) ?? false, afterCancel.raw).toBe(false);
    expect(mcpResultText(afterCancel.message)).toContain("HttpHit:http-after-cancel");

    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get("content-type")).toContain("application/json");
    await health.text();
  });
});

describe("真实 loopback：插件调用边界（真实扩展模块 → 真实 HTTP 上游）", () => {
  let root = "";
  let loopback: LoopbackServer | undefined;

  const extensionSource = [
    "export const engine = {",
    '  id: "gateway.search:connprobe",',
    '  group: "gateway.search",',
    '  name: "connprobe",',
    '  kind: "gateway",',
    '  displayName: "Conn Probe",',
    "  capabilities: () => [{",
    '    category: "connprobe",',
    "    own: true,",
    "    requiresQuery: true,",
    '    recall: { mode: "count", defaultLimit: 20 },',
    "  }],",
    '  requiresV2: ["config:extensions.conn-plugin.config.endpoint"],',
    '  enabledPathV2: ["extensions", "conn-plugin", "config", "enabled"],',
    "  available: () => true,",
    "  runtime: {",
    '    kind: "search",',
    "    async search(query, options, ctx) {",
    "      const endpoint = ctx.pluginConfig?.endpoint;",
    "      const timeoutMs = ctx.pluginConfig?.timeout_ms ?? 1000;",
    "      const categories = Array.isArray(options.categories) ? options.categories : [];",
    "      const recallLimit = typeof options.recallLimit === 'number' ? options.recallLimit : 10;",
    '      if (!endpoint) return { ok: false, error: { kind: "invalid", message: "missing endpoint" }, latencyMs: 0 };',
    '      if (query === "plugin-throw") throw new Error("plugin sync boom");',
    '      if (query === "plugin-reject") return Promise.reject(new Error("plugin async boom"));',
    "      const started = Date.now();",
    "      try {",
    "        const res = await fetch(`${endpoint}/search?q=${encodeURIComponent(query)}&limit=${recallLimit}&categories=${encodeURIComponent(categories.join(','))}`, {",
    "          signal: AbortSignal.timeout(timeoutMs),",
    "        });",
    "        const text = await res.text();",
    "        if (!res.ok) {",
    "          return {",
    "            ok: false,",
    '            error: { kind: "api", message: `HTTP ${res.status}` },',
    "            latencyMs: Date.now() - started,",
    "          };",
    "        }",
    "        let data;",
    "        try {",
    "          data = JSON.parse(text);",
    "        } catch {",
    "          return {",
    "            ok: false,",
    '            error: { kind: "invalid", message: "bad json" },',
    "            latencyMs: Date.now() - started,",
    "          };",
    "        }",
    "        const items = Array.isArray(data.results) ? data.results : [];",
    "        const results = [];",
    "        const displayItems = [];",
    "        for (const item of items) {",
    "          if (!item || typeof item !== 'object') continue;",
    "          const url = typeof item.url === 'string' ? item.url : '';",
    "          if (!url) continue;",
    "          const title = typeof item.title === 'string' ? item.title : '';",
    "          const content = typeof item.content === 'string' ? item.content : '';",
    "          const engines = typeof item.engine === 'string' && item.engine ? [item.engine] : [];",
    "          results.push({",
    "            ref: `web@${url}`,",
    "            text: [title, content].filter(Boolean).join(' '),",
    "            ...(typeof item.score === 'number' ? { score: item.score } : {}),",
    "          });",
    "          displayItems.push({ title, content, engines });",
    "        }",
    "        return { ok: true, results, latencyMs: Date.now() - started, display: { items: displayItems } };",
    "      } catch (err) {",
    "        const name = err && typeof err === 'object' ? err.name : '';",
    "        const timeout = name === 'TimeoutError' || name === 'AbortError';",
    "        return {",
    "          ok: false,",
    "          error: {",
    '            kind: timeout ? "timeout" : "network",',
    "            message: err instanceof Error ? err.message : String(err),",
    "          },",
    "          latencyMs: Date.now() - started,",
    "        };",
    "      }",
    "    },",
    "  },",
    "};",
    "",
  ].join("\n");

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "asg-connection-plugin-"));
    const pluginDir = join(extensionsDir(root), "conn-plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "asg-extension.json"),
      JSON.stringify({
        id: "conn-plugin",
        name: "Conn Plugin",
        version: "1.0.0",
        api_version: 2,
        provides: ["search"],
        entry: "index.mjs",
        search_engines: [{ id: "gateway.search:connprobe", name: "Conn Probe" }],
      }),
      "utf8",
    );
    writeFileSync(join(pluginDir, "index.mjs"), extensionSource, "utf8");
  });

  afterEach(async () => {
    resetExternalEngineProvidersForTests();
    if (loopback) {
      await stopLoopback(loopback);
      loopback = undefined;
    }
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function createPluginService() {
    if (!loopback) throw new Error("loopback server 未启动");
    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "conn-plugin": {
          config: { endpoint: loopback.url, timeout_ms: 60 },
        },
      },
    });
    expect(loaded.errors).toEqual([]);
    expect(loaded.engines).toHaveLength(1);
    setExternalEngineProviders(loaded.engines);
    const settings = searchSettings("http://127.0.0.1:1");
    return createSearchService(searchServiceDeps(settings), domainFilter, silentLogger);
  }

  it("真实插件出站数量与返回数量独立，重复请求每次重新出站且不混入历史结果", async () => {
    const limits: string[] = [];
    loopback = await startLoopback((_req, res, url) => {
      const limit = url.searchParams.get("limit") ?? "";
      limits.push(limit);
      const results = Array.from({ length: Math.min(Number(limit), 20) }, (_, i) => ({
        url: `https://plugin.example/${i}`, title: `RecallHit:${i}`, engine: "connprobe", score: 1,
      }));
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ results }));
    });
    const svc = await createPluginService();
    for (const [numResults, recallLimit, count] of [[2, 7, 2], [4, 7, 4], [4, 3, 3], [4, 3, 3]] as const) {
      const out = await svc.search({ query: "probe", categories: "connprobe", numResults, recallLimit });
      expect(out.ok, out.text).toBe(true);
      expect(out.text.match(/RecallHit:/g)).toHaveLength(count);
    }
    expect(limits).toEqual(["7", "7", "3", "3"]);
  });

  it("真实插件成功、断流失败后恢复、超时释放并发槽且后续请求成功", async () => {
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    loopback = await startLoopback((_req, res, url) => {
      if (url.pathname !== "/search") {
        res.writeHead(404, JSON_HEADERS);
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const q = url.searchParams.get("q") ?? "";
      order.push(q);
      active += 1;
      maxActive = Math.max(maxActive, active);
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        active -= 1;
      };
      res.once("finish", release);
      res.once("close", release);

      if (q === "plugin-hang") return;
      if (q === "plugin-break") {
        writeBrokenJson(res);
        return;
      }
      res.writeHead(200, JSON_HEADERS);
      res.end(
        JSON.stringify({
          results: [
            {
              url: `https://plugin.example/${encodeURIComponent(q)}`,
              title: `PluginHit:${q}`,
              content: "plugin loop content",
              engine: "connprobe",
              score: 0.9,
            },
          ],
        }),
      );
    });
    const svc = await createPluginService();

    const healthy = await svc.search({ query: "plugin-ok", categories: "connprobe" });
    expect(healthy.ok).toBe(true);
    expect(healthy.text).toContain("PluginHit:plugin-ok");
    expect(healthy.text).toContain("connprobe");

    const broken = await svc.search({ query: "plugin-break", categories: "connprobe" });
    expect(searchOutcomeStatus(broken)).toMatchObject({ ok: false, code: "SEARCH_UPSTREAM" });
    expect(broken.text).toContain("Conn Probe");
    const afterBroken = await svc.search({ query: "plugin-after-break", categories: "connprobe" });
    expect(afterBroken.ok).toBe(true);
    expect(afterBroken.text).toContain("PluginHit:plugin-after-break");

    const hung = svc.search({ query: "plugin-hang", categories: "connprobe" });
    await waitFor(() => order.includes("plugin-hang"), "plugin-hang 到达插件上游");
    const queued = svc.search({ query: "plugin-queued", categories: "connprobe" });
    await sleep(15);
    expect(order.includes("plugin-queued"), "插件超时前不得提前调用排队请求").toBe(false);
    const hungOutcome = await hung;
    expect(searchOutcomeStatus(hungOutcome)).toMatchObject({ ok: false, code: "SEARCH_TIMEOUT" });
    const queuedOutcome = await queued;
    expect(queuedOutcome.ok).toBe(true);
    expect(queuedOutcome.text).toContain("PluginHit:plugin-queued");
    expect(maxActive).toBe(1);
  });

  it("插件 runtime 抛错/拒绝必须转换为结构化错误，不穿透公开 SearchService，并可恢复（旧实现复现失败）", async () => {
    loopback = await startLoopback((_req, res, url) => {
      if (url.pathname !== "/search") {
        res.writeHead(404, JSON_HEADERS);
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const q = url.searchParams.get("q") ?? "";
      res.writeHead(200, JSON_HEADERS);
      res.end(
        JSON.stringify({
          results: [
            {
              url: `https://plugin.example/${encodeURIComponent(q)}`,
              title: `PluginHit:${q}`,
              content: "plugin recovery content",
              engine: "connprobe",
              score: 0.9,
            },
          ],
        }),
      );
    });
    const svc = await createPluginService();

    for (const query of ["plugin-throw", "plugin-reject"]) {
      const settled = await settleSearch(svc.search({ query, categories: "connprobe" }));
      expect(settled.status, `插件异常不得穿透公开 SearchService.search：${query}`).toBe("resolved");
      if (settled.status !== "resolved") continue;
      expect(searchOutcomeStatus(settled.outcome)).toMatchObject({
        ok: false,
        code: "SEARCH_UPSTREAM",
      });
      expect(settled.outcome.text).toContain("[SEARCH_UPSTREAM]");
      expect(settled.outcome.text).toContain("Conn Probe");
    }

    const recovered = await svc.search({ query: "plugin-recovered", categories: "connprobe" });
    expect(recovered.ok).toBe(true);
    expect(recovered.text).toContain("PluginHit:plugin-recovered");
  });
});
