import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSilentLogger } from "./helpers/logger.js";
import { FetchStore } from "../src/fetch/store.js";
import { getFetchStore, startHttpServer, stripAnsi } from "../src/server.js";
import { createServer } from "../src/server.js";
import type { Settings } from "../src/settings/index.js";
import { deepMerge, makeSecrets, makeSettings, type DeepPartial } from "./helpers/settings.js";

/** 产物落盘目录：测试统一用临时目录，避免污染仓库 data/。 */
const DOWNLOAD_DIR = mkdtempSync(join(tmpdir(), "gw-files-"));

afterAll(() => {
  rmSync(DOWNLOAD_DIR, { recursive: true, force: true });
});

const silentLogger = createSilentLogger();

function makeConfig(overrides: DeepPartial<Settings> = {}): Settings {
  const base: DeepPartial<Settings> = {
    gateway: { port: 0 },
    // 测试不依赖本机 searxng：显式指向不可达的已配置源，保证「搜索失败」分支稳定。
    search: {
      sources: {
        searxng: { type: "searxng", url: "http://127.0.0.1:1", timeout_ms: 5000 },
      },
    },
    fetch: {
      download_dir: DOWNLOAD_DIR,
      download_ttl_ms: 604800000,
      download_max_total_bytes: 4294967296,
      files_route: true,
    },
    ad_filter: { enabled: false, level: "off" },
  };
  return makeSettings(deepMerge(base, overrides));
}

async function mcpRequest(base: string, body: unknown, opts: { token?: string; sessionId?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.sessionId) headers["Mcp-Session-Id"] = opts.sessionId;
  const res = await fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

/** POST /mcp 可能回 SSE；取出第一条 data 行的 JSON。 */
function parseMcpMessage(text: string): any {
  const line = text.split(/\r?\n/).find((item) => item.startsWith("data: "));
  return JSON.parse(line ? line.slice("data: ".length) : text);
}

/**
 * 发送未序列化的原始 body（模拟非法 JSON / 空 body）。
 * 2 秒超时保证回归时测试失败而不是挂住整个用例。
 */
async function postRaw(
  base: string,
  raw: string,
  opts: { token?: string; contentType?: string } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    "Content-Type": opts.contentType ?? "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers,
      body: raw,
      signal: controller.signal,
    });
    return { status: res.status, body: await res.json() };
  } finally {
    clearTimeout(timer);
  }
}

describe("未配置搜索源", () => {
  it("启动与 GET /health 不探测默认 SearXNG 8888", async () => {
    const nativeFetch = globalThis.fetch.bind(globalThis);
    const probed: string[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      probed.push(String(input));
      return nativeFetch(input, init);
    });
    const settings = makeSettings({
      gateway: { port: 0 },
      flaresolverr: { url: "http://127.0.0.1:1" },
      ad_filter: { enabled: false, level: "off" },
      fetch: { download_dir: DOWNLOAD_DIR },
    });
    let http: Awaited<ReturnType<typeof startHttpServer>> | undefined;
    try {
      http = await startHttpServer(
        { settings, secrets: makeSecrets(), logger: silentLogger },
        createServer,
      );
      const { port } = new URL(http.url);
      const res = await nativeFetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      expect(probed.some((url) => /:8888(\/|$)/.test(url))).toBe(false);
    } finally {
      await http?.close();
      vi.unstubAllGlobals();
    }
  });
});

describe("MCP HTTP server", () => {
  let base = "";
  let closeFn: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const cfg = makeConfig();
    const http = await startHttpServer({ settings: cfg, secrets: makeSecrets(), logger: silentLogger }, createServer);
    closeFn = http.close;
    const url = new URL(http.url);
    base = `http://127.0.0.1:${url.port}`;
  });

  afterAll(async () => {
    await closeFn?.();
  });

  it("无 token 时 initialize 握手成功并返回 serverInfo", async () => {
    const { status, text } = await mcpRequest(base, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    expect(status).toBe(200);
    expect(text).toContain("agent-search-gateway");
    expect(text).toContain("tools");
  });

  it("initialize 后带 session 可调 tools/list 并包含 health 与 python", async () => {
    // initialize 拿 session id
    const init = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    const sessionId = init.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    const { status, text } = await mcpRequest(base, { jsonrpc: "2.0", id: 3, method: "tools/list" }, { sessionId: sessionId! });
    expect(status).toBe(200);

    const list = parseMcpMessage(text);
    expect(Array.isArray(list.result.tools)).toBe(true);
    const names = list.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["health", "python"]));
  });

  it("tools/call health 返回后端状态", async () => {
    const init = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    const sessionId = init.headers.get("mcp-session-id")!;
    const { text } = await mcpRequest(
      base,
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "health", arguments: {} } },
      { sessionId },
    );
    expect(text).toContain("searxng");
    expect(text).toContain("flaresolverr");
  });

  it("GET /health 的 uptimeSec 按进程启动时间计算，且单调不减", async () => {
    const readUptime = async (): Promise<number> => {
      const res = await fetch(`${base}/health`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(typeof body.gateway.uptimeSec).toBe("number");
      expect(body.gateway.uptimeSec).toBeGreaterThanOrEqual(0);
      // server 模块加载晚于进程启动，uptime 不可能超过进程已存活时长
      expect(body.gateway.uptimeSec).toBeLessThanOrEqual(Math.floor(process.uptime()) + 1);
      return body.gateway.uptimeSec as number;
    };

    const first = await readUptime();
    // 修复前 /health 把 Date.now() 当启动时间，uptimeSec 恒为 0；跨过 1 秒后必须增长
    await sleep(1100);
    const second = await readUptime();
    expect(second).toBeGreaterThanOrEqual(first);
    expect(second).toBeGreaterThanOrEqual(first + 1);
  });

  it("tools/call search 的 limit 超过旧上限 20 不再被参数校验拒绝", async () => {
    const init = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    const sessionId = init.headers.get("mcp-session-id")!;
    const { text } = await mcpRequest(
      base,
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search", arguments: { query: "x", limit: 999 } } },
      { sessionId },
    );
    // 参数通过校验并走到服务层：searxng 不可达 → 返回「搜索失败」而非参数校验错误
    expect(text).toContain("搜索失败");
    expect(parseMcpMessage(text).result.isError).toBe(true);
  });

  it("tools/call search 明确拒绝旧 num_results 与字符串来源并提示正确写法", async () => {
    const sessionId = await initSession(base);
    const legacy = await mcpRequest(
      base,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "search", arguments: { query: "x", num_results: 3 } },
      },
      { sessionId },
    );
    const legacyResult = parseMcpMessage(legacy.text).result;
    expect(legacyResult.isError).toBe(true);
    expect(legacyResult.content[0].text).toContain("num_results");
    expect(legacyResult.content[0].text).toContain("limit");

    const engines = await mcpRequest(
      base,
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "search", arguments: { query: "x", engines: "searxng" } },
      },
      { sessionId },
    );
    const enginesText = parseMcpMessage(engines.text).result.content[0].text;
    expect(parseMcpMessage(engines.text).result.isError).toBe(true);
    expect(enginesText).toContain('["exa"]');
  });

  it("tools/call fetch 失败时带 isError 标记", async () => {
    const init = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    const sessionId = init.headers.get("mcp-session-id")!;
    const { text } = await mcpRequest(
      base,
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "fetch", arguments: { target: "http://127.0.0.1:1/" } },
      },
      { sessionId },
    );
    expect(text).toContain("抓取失败");
    expect(parseMcpMessage(text).result.isError).toBe(true);
  });

  it("tools/call browser_navigate 失败时带 isError 且文本不含 ANSI", async () => {
    const sessionId = await initSession(base);
    const { text } = await mcpRequest(
      base,
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        // SSRF 拒绝发生在启动浏览器之前，测试无需真实 chromium
        params: { name: "browser_navigate", arguments: { url: "http://127.0.0.1/" } },
      },
      { sessionId },
    );
    const result = parseMcpMessage(text).result;
    expect(result.isError).toBe(true);
    const block = result.content.find((item: { type: string }) => item.type === "text");
    expect(block.text).toContain("错误：");
    expect(block.text).toContain("SSRF");
    expect(block.text).not.toContain("\u001b");
  });

  it("browser_* 成功时不带 isError", async () => {
    const sessionId = await initSession(base);
    const { text } = await mcpRequest(
      base,
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "browser_close", arguments: {} } },
      { sessionId },
    );
    const result = parseMcpMessage(text).result;
    expect(result.isError ?? false).toBe(false);
    expect(result.content[0].text).not.toContain("\u001b");
  });

  it("stripAnsi 清洗 playwright 错误里的 ANSI 转义", () => {
    const raw = "\u001b[2m等待选择器超时\u001b[22m：\u001b[33mselector\u001b[39m 不可见";
    expect(stripAnsi(raw)).toBe("等待选择器超时：selector 不可见");
    expect(stripAnsi(raw)).not.toContain("\u001b");
  });

  it("GET /files/<id> 返回产物，未知 id 404", async () => {
    const store = getFetchStore(makeConfig(), silentLogger);
    const f = store.put(Buffer.from("file-body"), {
      contentType: "text/plain",
      sourceUrl: "https://example.com/a.txt",
    });

    const ok = await fetch(`${base}/files/${f.id}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("text/plain");
    expect(ok.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ok.headers.get("content-disposition")).toMatch(/^inline; filename="/);
    expect(await ok.text()).toBe("file-body");

    const miss = await fetch(`${base}/files/${"0".repeat(64)}`);
    expect(miss.status).toBe(404);

    const traversal = await fetch(`${base}/files/..%2F..%2Fetc%2Fpasswd`);
    expect(traversal.status).toBe(404);
    expect(await traversal.text()).not.toContain(DOWNLOAD_DIR);
  });

  it("GET /files/<id> 对可执行内容强制附件下载并加 CSP 沙箱", async () => {
    const store = getFetchStore(makeConfig(), silentLogger);
    const cases = [
      ["text/html", "<script>alert(1)</script>"],
      ["image/svg+xml", "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"],
    ] as const;
    for (const [contentType, body] of cases) {
      const f = store.put(Buffer.from(body), { contentType, sourceUrl: "" });
      const res = await fetch(`${base}/files/${f.id}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(contentType);
      expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="/);
      expect(await res.text()).toBe(body);
    }
  });

  it("GET /files/<id> 非法编码返回 404 且不泄露本地路径", async () => {
    const res = await fetch(`${base}/files/%E0%A4%A`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(DOWNLOAD_DIR);
  });

  it("GET /files/<id> 客户端中断后释放文件流", async () => {
    const store = getFetchStore(makeConfig(), silentLogger);
    const f = store.put(Buffer.alloc(8 * 1024 * 1024, 7), {
      contentType: "application/octet-stream",
      sourceUrl: "",
    });
    const streams: Array<import("node:fs").ReadStream> = [];
    const realOpen = FetchStore.prototype.openReadStream;
    const openSpy = vi.spyOn(FetchStore.prototype, "openReadStream").mockImplementation(function (
      this: FetchStore,
      id: string,
    ) {
      const stream = realOpen.call(this, id);
      if (stream) streams.push(stream);
      return stream;
    });
    try {
      const controller = new AbortController();
      const res = await fetch(`${base}/files/${f.id}`, { signal: controller.signal });
      const reader = res.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      controller.abort();
      await reader.cancel().catch(() => {});
      const stream = streams[0]!;
      if (!stream.destroyed) {
        await new Promise<void>((resolve) => stream.once("close", () => resolve()));
      }
      expect(stream.destroyed).toBe(true);
    } finally {
      openSpy.mockRestore();
    }
  });

  it("DELETE /mcp 无 session id 返回 400，而不是 {ok:true}", async () => {
    const res = await fetch(`${base}/mcp`, { method: "DELETE" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: missing session id" },
      id: null,
    });
    expect(body.ok).toBeUndefined();
  });

  it("DELETE /mcp 未知 session id 返回 404", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "DELETE",
      headers: { "Mcp-Session-Id": "not-a-real-session" },
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "session not found" });
  });

  it("DELETE /mcp 已知 session 返回 200 {ok:true} 并使其失效", async () => {
    const sid = await initSession(base);
    const res = await fetch(`${base}/mcp`, { method: "DELETE", headers: { "Mcp-Session-Id": sid } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    // 会话已被删除：再次 DELETE 视为未知 session
    const again = await fetch(`${base}/mcp`, { method: "DELETE", headers: { "Mcp-Session-Id": sid } });
    expect(again.status).toBe(404);
  });

  it("PUT /mcp 返回 405 且 Allow 头包含 GET/POST/DELETE", async () => {
    const res = await fetch(`${base}/mcp`, { method: "PUT", body: "{}" });
    expect(res.status).toBe(405);
    const allow = res.headers.get("allow") ?? "";
    expect(allow).toContain("GET");
    expect(allow).toContain("POST");
    expect(allow).toContain("DELETE");
  });
});

describe("token 认证", () => {
  let base = "";
  let closeFn: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const cfg = makeConfig();
    const secrets = makeSecrets({ gateway: { token: "secret-token" } });
    const http = await startHttpServer({ settings: cfg, secrets, logger: silentLogger }, createServer);
    closeFn = http.close;
    const url = new URL(http.url);
    base = `http://127.0.0.1:${url.port}`;
  });

  afterAll(async () => {
    await closeFn?.();
  });

  it("无 token 返回 401", async () => {
    const { status } = await mcpRequest(base, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(status).toBe(401);
  });

  it("错误 token 返回 401", async () => {
    const { status } = await mcpRequest(base, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { token: "wrong" });
    expect(status).toBe(401);
  });

  it("401 响应带 WWW-Authenticate: Bearer 头", async () => {
    const { status, headers } = await mcpRequest(base, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(status).toBe(401);
    expect(headers.get("www-authenticate")).toBe("Bearer");
  });

  it("正确 token 通过认证", async () => {
    const { status } = await mcpRequest(
      base,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { token: "secret-token" },
    );
    expect(status).toBe(200);
  });

  it("非法 JSON body 立即返回 400 Parse error（不悬挂）", async () => {
    const { status, body } = await postRaw(base, "{", { token: "secret-token" });
    expect(status).toBe(400);
    expect(body).toEqual({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });
  });

  it("空 body 仍走 missing session 的 400（不变）", async () => {
    const { status, body } = await postRaw(base, "", { token: "secret-token" });
    expect(status).toBe(400);
    expect(body).toEqual({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: missing or invalid session" },
      id: null,
    });
  });

  it("超过 1MB 的 body 返回 413 Request body too large", async () => {
    const big = `{"jsonrpc":"2.0","id":1,"method":"initialize","padding":"${"a".repeat(1024 * 1024)}"}`;
    const { status, body } = await postRaw(base, big, { token: "secret-token" });
    expect(status).toBe(413);
    expect(body).toEqual({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Request body too large" },
      id: null,
    });
  });
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** initialize 并返回会话 id（响应体读空，避免连接悬挂）。 */
async function initSession(base: string): Promise<string> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    }),
  });
  const sid = res.headers.get("mcp-session-id");
  expect(sid).toBeTruthy();
  await res.text();
  return sid!;
}

/** 打开 GET /mcp 的 standalone SSE 流（保持不读 body，模拟客户端挂长连接）。 */
async function openSse(base: string, sessionId: string, signal: AbortSignal): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: "GET",
    headers: { Accept: "text/event-stream", "Mcp-Session-Id": sessionId },
    signal,
  });
}

describe("session 空闲清扫", () => {
  let base = "";
  let closeFn: (() => Promise<void>) | undefined;

  // 短 TTL / 短 tick：不用真等 1 小时
  const TTL_MS = 250;
  const SWEEP_MS = 20;

  beforeAll(async () => {
    const http = await startHttpServer(
      {
        settings: makeConfig(),
        secrets: makeSecrets(),
        logger: silentLogger,
        sessionIdleTtlMs: TTL_MS,
        sessionSweepIntervalMs: SWEEP_MS,
      },
      createServer,
    );
    closeFn = http.close;
    base = `http://127.0.0.1:${new URL(http.url).port}`;
  });

  afterAll(async () => {
    await closeFn?.();
  });

  it("GET /mcp 的 SSE 流开着时，即使超过 TTL 也不被清扫", async () => {
    const sid = await initSession(base);
    const ac = new AbortController();
    const sse = await openSse(base, sid, ac.signal);
    expect(sse.status).toBe(200);

    // > 3×TTL，修复前这里会话已经被扫掉
    await sleep(TTL_MS * 3);

    const { status } = await mcpRequest(base, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { sessionId: sid });
    expect(status).toBe(200);

    ac.abort();
    await sse.body?.cancel().catch(() => {});
  });

  it("没有 SSE 流的空闲会话仍会被清扫", async () => {
    const sid = await initSession(base);
    await sleep(TTL_MS * 3);

    const { status } = await mcpRequest(base, { jsonrpc: "2.0", id: 3, method: "tools/list" }, { sessionId: sid });
    expect(status).toBe(404);
  });

  it("SSE 流关闭后 TTL 重新计时", async () => {
    const sid = await initSession(base);
    const ac = new AbortController();
    const sse = await openSse(base, sid, ac.signal);
    expect(sse.status).toBe(200);

    // 流开着远超 TTL
    await sleep(TTL_MS * 3);
    ac.abort();
    await sse.body?.cancel().catch(() => {});
    await sleep(TTL_MS / 2);

    // 关流后重新获得一个完整 TTL
    const ok = await mcpRequest(base, { jsonrpc: "2.0", id: 4, method: "tools/list" }, { sessionId: sid });
    expect(ok.status).toBe(200);

    // 再超过 TTL（且无新活动）才被清扫
    await sleep(TTL_MS * 3);
    const gone = await mcpRequest(base, { jsonrpc: "2.0", id: 5, method: "tools/list" }, { sessionId: sid });
    expect(gone.status).toBe(404);
  });

  it("未知 session id 的 GET 返回 404", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "GET",
      headers: { Accept: "text/event-stream", "Mcp-Session-Id": "not-a-real-session" },
    });
    await res.body?.cancel().catch(() => {});
    expect(res.status).toBe(404);
  });
});
