import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BrowserPool } from "../src/browser/pool.js";
import { renderWithPlaywright } from "../src/browser/render.js";
import { bindBrowser } from "../src/extensions/pages.js";
import { Logger } from "../src/logger.js";
import type { Settings } from "../src/settings/index.js";
import { ssrfOf } from "../src/settings/index.js";
import { startDeadline } from "../src/utils/timeout.js";
import { browserPoolDeps, deepMerge, makeSettings, type DeepPartial } from "./helpers/settings.js";

interface CapturedLogger {
  logger: Logger;
  lines: string[];
}

function capturingLogger(): CapturedLogger {
  const logger = new Logger("error");
  const lines: string[] = [];
  logger.debug = (message: string) => {
    lines.push(message);
  };
  logger.info = () => {};
  logger.warn = () => {};
  logger.error = () => {};
  logger.close = () => {};
  return { logger, lines };
}

function makeConfig(overrides: DeepPartial<Settings> = {}): Settings {
  const base: DeepPartial<Settings> = {
    fetch: {
      timeout_ms: 3000,
      max_bytes: 65536,
      block_private_ips: true,
      private_ip_exempt_cidrs: ["127.0.0.1/32"],
    },
    browser: { timeout_ms: 5000, max_concurrent: 2, idle_ttl_ms: 600000 },
    flaresolverr: { enabled: false },
  };
  return makeSettings(deepMerge(base, overrides));
}

function renderDeps(settings: Settings) {
  return { browser: settings.browser, ssrf: ssrfOf(settings.fetch) };
}

async function waitUntil(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
}

function sendHtml(res: ServerResponse, html: string, status = 200): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function redirect(res: ServerResponse, location: string, status = 302): void {
  res.writeHead(status, { Location: location });
  res.end();
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse, pathname: string) => void;

let serverA: ReturnType<typeof createHttpServer>;
let serverB: ReturnType<typeof createHttpServer>;
let baseA = "";
let baseB = "";
let portA = 0;
let portB = 0;
let sentinelFile = "";
let tmpDir = "";
const aHits: string[] = [];
const bHits: string[] = [];
const wsUpgrades: string[] = [];
const hangWaiters: Array<() => void> = [];
const heldResponses: ServerResponse[] = [];

function createBHandler(): RouteHandler {
  return (_req, res, pathname) => {
    bHits.push(pathname);
    sendHtml(res, `<html><body><h1>SECRET-B</h1><p>${pathname}</p></body></html>`);
  };
}

function createAHandler(): RouteHandler {
  const routes: Record<string, RouteHandler> = {
    "/ok": (_req, res) => sendHtml(res, "<html><body><h1>OK-A</h1></body></html>"),
    "/chain-start": (_req, res) => redirect(res, "/chain-mid"),
    "/chain-mid": (_req, res) => redirect(res, `${baseB}/secret?token=secretquery`),
    "/redir-to-b": (_req, res) => redirect(res, `${baseB}/secret`),
    "/redir-to-creds": (_req, res) => {
      redirect(res, `http://user:sekret@127.0.0.1:${portA}/cred-target?token=topsecret`);
    },
    "/redir-to-file": (_req, res) => redirect(res, `file://${sentinelFile}`),
    "/redir-img-to-b": (_req, res) => redirect(res, `${baseB}/img-secret`),
    "/redir-fetch-to-b": (_req, res) => redirect(res, `${baseB}/fetch-secret`),
    "/cred-target": (_req, res) => sendHtml(res, "<html><body>CRED-TARGET</body></html>"),
    "/cred-img": (_req, res) => sendHtml(res, "<html><body>CRED-IMG</body></html>"),
    "/subresources": (_req, res) => {
      sendHtml(
        res,
        "<html><body><h1>子资源页</h1>" +
          `<img src="${baseB}/img-secret">` +
          `<script src="${baseB}/script-secret"></script>` +
          `<iframe src="${baseB}/iframe-secret"></iframe>` +
          `<iframe src="/chain-start"></iframe>` +
          `<img src="/redir-img-to-b">` +
          `<img src="http://user:sekret@127.0.0.1:${portA}/cred-img?token=topsecret">` +
          `<script>window.open('${baseB}/popup-secret')</script>` +
          "<script>fetch('/redir-fetch-to-b').then(r=>r.text()).then(t=>" +
          "document.body.setAttribute('data-leak',t)).catch(()=>" +
          "document.body.setAttribute('data-leak','blocked'))</script>" +
          "</body></html>",
      );
    },
    "/sw-page": (_req, res) => {
      sendHtml(
        res,
        "<html><body><p>SW-PAGE</p><script>" +
          "navigator.serviceWorker.register('/sw.js')" +
          ".then(()=>navigator.serviceWorker.ready)" +
          ".then(()=>fetch('/sw-trigger'))" +
          ".then(r=>r.text()).then(t=>{document.body.textContent='SW:'+t})" +
          ".catch(()=>{document.body.textContent='SW-BLOCKED'})" +
          "</script></body></html>",
      );
    },
    "/sw.js": (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(
        "self.addEventListener('fetch',e=>{" +
          "if(new URL(e.request.url).pathname==='/sw-trigger')" +
          "e.respondWith(fetch('" +
          baseB +
          "/sw-leak').then(r=>r.text()).then(t=>new Response(t)));" +
          "});",
      );
    },
    "/sw-trigger": (_req, res) => sendHtml(res, "<html><body>SW-TRIGGER</body></html>"),
    "/ws-page": (_req, res) => {
      sendHtml(
        res,
        "<html><body><p>WS-PAGE</p><script>" +
          `try{const ws=new WebSocket('ws://127.0.0.2:${portB}/ws');` +
          "ws.onerror=()=>{document.body.textContent='WS-ERROR'};" +
          "ws.onopen=()=>{document.body.textContent='WS-OPEN'};}" +
          "catch(e){document.body.textContent='WS-THROW'}</script></body></html>",
      );
    },
    "/hang": (_req, res) => {
      for (const notify of hangWaiters.splice(0)) notify();
      heldResponses.push(res);
    },
  };
  return (req, res, pathname) => {
    aHits.push(pathname);
    const handler = routes[pathname];
    if (handler) {
      handler(req, res, pathname);
      return;
    }
    sendHtml(res, "<html><body>NOT-FOUND-A</body></html>", 404);
  };
}

beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "asg-browser-iso-"));
  sentinelFile = join(tmpDir, "sentinel.txt");
  await writeFile(sentinelFile, "FILE-SECRET", "utf8");
  const handlerA = createAHandler();
  const handlerB = createBHandler();
  serverA = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    handlerA(req, res, url.pathname);
  });
  serverA.on("upgrade", (req, socket) => {
    wsUpgrades.push(new URL(req.url ?? "/", "http://localhost").pathname);
    socket.destroy();
  });
  serverB = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    handlerB(req, res, url.pathname);
  });
  serverB.on("upgrade", (req, socket) => {
    wsUpgrades.push(`B:${new URL(req.url ?? "/", "http://localhost").pathname}`);
    socket.destroy();
  });
  await new Promise<void>((resolve) => serverA.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.2", resolve));
  portA = (serverA.address() as AddressInfo).port;
  portB = (serverB.address() as AddressInfo).port;
  baseA = `http://127.0.0.1:${portA}`;
  baseB = `http://127.0.0.2:${portB}`;
});

afterAll(async () => {
  for (const res of heldResponses) res.destroy();
  serverA.closeAllConnections?.();
  serverB.closeAllConnections?.();
  await Promise.all([
    new Promise<void>((resolve) => serverA.close(() => resolve())),
    new Promise<void>((resolve) => serverB.close(() => resolve())),
  ]);
  await rm(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  aHits.length = 0;
  bHits.length = 0;
  wsUpgrades.length = 0;
  hangWaiters.length = 0;
});

describe("插件隔离浏览器：逐跳安全守卫（真实 Chromium）", () => {
  it("导航重定向逐跳校验：允许首跳内网、拦截第二跳内网且日志只含 origin", async () => {
    const settings = makeConfig();
    const { logger, lines } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    try {
      const deps = renderDeps(settings);
      const result = await renderWithPlaywright(pool, deps, logger, `${baseA}/chain-start?token=startsecret`, {
        isolate: true,
        minTextChars: 1,
        networkIdleTimeoutMs: 300,
        settleTimeoutMs: 200,
      });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("FETCH_BLOCKED");
      expect(bHits).toEqual([]);
      expect(aHits).toContain("/chain-mid");
      expect(aHits.some((hit) => hit.startsWith("/secret"))).toBe(false);

      const logs = lines.join("\n");
      expect(logs).toContain(baseB);
      expect(logs).not.toContain("/chain-start");
      expect(logs).not.toContain("token=startsecret");
      expect(logs).not.toContain("/secret");
      expect(logs).not.toContain("secretquery");
    } finally {
      await pool.closeAll();
    }
  }, 15_000);

  it("重定向到凭据与 file 协议均被拦截，不命中目标且不回显路径/凭据", async () => {
    const settings = makeConfig();
    const { logger, lines } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    try {
      const deps = renderDeps(settings);
      const creds = await renderWithPlaywright(pool, deps, logger, `${baseA}/redir-to-creds`, {
        isolate: true,
        minTextChars: 1,
        networkIdleTimeoutMs: 200,
        settleTimeoutMs: 100,
      });
      expect(creds.ok).toBe(false);
      expect(aHits).not.toContain("/cred-target");
      const credsText = `${creds.errorMessage ?? ""}\n${lines.join("\n")}`;
      expect(credsText).not.toContain("sekret");
      expect(credsText).not.toContain("topsecret");
      expect(credsText).not.toContain("/cred-target");

      const fileResult = await renderWithPlaywright(pool, deps, logger, `${baseA}/redir-to-file`, {
        isolate: true,
        minTextChars: 1,
        networkIdleTimeoutMs: 200,
        settleTimeoutMs: 100,
      });
      expect(fileResult.ok).toBe(false);
      expect(fileResult.html ?? "").not.toContain("FILE-SECRET");

      const initialCreds = await renderWithPlaywright(
        pool,
        deps,
        logger,
        `http://user:sekret@127.0.0.1:${portA}/cred-target?token=topsecret`,
        { isolate: true },
      );
      expect(initialCreds.ok).toBe(false);
      expect(initialCreds.errorMessage ?? "").not.toContain("sekret");
      expect(aHits).not.toContain("/cred-target");
    } finally {
      await pool.closeAll();
    }
  }, 20_000);

  it("子资源及其重定向同样逐跳拦截（直连、重定向、凭据）", async () => {
    const settings = makeConfig();
    const { logger } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    try {
      const deps = renderDeps(settings);
      const result = await renderWithPlaywright(
        pool,
        deps,
        logger,
        `${baseA}/subresources?token=subsecret`,
        { isolate: true, minTextChars: 1, networkIdleTimeoutMs: 500, settleTimeoutMs: 200 },
      );
      expect(result.ok).toBe(true);
      expect(bHits).toEqual([]);
      expect(aHits).toContain("/chain-mid");
      expect(aHits).not.toContain("/cred-img");
      expect(result.html ?? "").not.toContain("SECRET-B");
    } finally {
      await pool.closeAll();
    }
  }, 15_000);

  it("service worker 被屏蔽、WebSocket 不连接内网", async () => {
    const settings = makeConfig({ fetch: { block_private_ips: false } });
    const { logger } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    const session = await pool.acquireIsolatedSession();
    try {
      await session.page.goto(`${baseA}/sw-page`, { waitUntil: "domcontentloaded", timeout: 5000 });
      await session.page.waitForTimeout(200);
      const swState = await session.page.evaluate(async () => {
        const registrations = await navigator.serviceWorker.getRegistrations();
        return { controller: navigator.serviceWorker.controller !== null, count: registrations.length };
      });
      expect(swState).toEqual({ controller: false, count: 0 });
      expect(bHits).not.toContain("/sw-leak");

      await session.page.goto(`${baseA}/ws-page`, { waitUntil: "domcontentloaded", timeout: 5000 });
      await session.page.waitForTimeout(200);
      expect(wsUpgrades).toEqual([]);

      const shared = await pool.acquireRenderSession();
      await shared.page.goto(`${baseA}/ws-page`, { waitUntil: "domcontentloaded", timeout: 5000 });
      await shared.page.waitForTimeout(200);
      expect(wsUpgrades).toContain("B:/ws");
    } finally {
      await session.close();
      await pool.closeAll();
    }
  }, 15_000);

  it("遵守网关 SSRF 配置：豁免段内目标可重定向访问", async () => {
    const settings = makeConfig({
      fetch: { private_ip_exempt_cidrs: ["127.0.0.0/8"] },
    });
    const { logger } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    try {
      const deps = renderDeps(settings);
      const result = await renderWithPlaywright(pool, deps, logger, `${baseA}/redir-to-b`, {
        isolate: true,
        minTextChars: 1,
        networkIdleTimeoutMs: 300,
        settleTimeoutMs: 100,
      });
      expect(result.ok).toBe(true);
      expect(result.html).toContain("SECRET-B");
      expect(bHits).toContain("/secret");
    } finally {
      await pool.closeAll();
    }
  }, 15_000);
});

describe("插件隔离浏览器：上下文隔离、取消、并发槽与池生命周期", () => {
  it("隔离上下文互不可见且不影响共享渲染页；close 幂等", async () => {
    const settings = makeConfig({
      fetch: { block_private_ips: false },
      browser: { max_concurrent: 3 },
    });
    const { logger } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    const left = await pool.acquireIsolatedSession();
    const right = await pool.acquireIsolatedSession();
    try {
      expect(left.page.context()).not.toBe(right.page.context());
      await left.page.goto(`${baseA}/ok`);
      await left.page.evaluate(() => {
        document.cookie = "iso=1; path=/";
        localStorage.setItem("iso-key", "left");
      });
      await right.page.goto(`${baseA}/ok`);
      expect(await right.page.evaluate(() => document.cookie)).not.toContain("iso=1");
      expect(await right.page.evaluate(() => localStorage.getItem("iso-key"))).toBeNull();

      const shared = await pool.acquireRenderSession();
      await shared.page.goto(`${baseA}/ok`);
      expect(await shared.page.evaluate(() => document.cookie)).not.toContain("iso=1");

      await left.close();
      await left.close();
      expect(right.page.isClosed()).toBe(false);
    } finally {
      await left.close();
      await right.close();
      await pool.closeAll();
    }
  }, 15_000);

  it("已取消的排队与启动不占用并发槽、不启动浏览器", async () => {
    const settings = makeConfig({
      fetch: { block_private_ips: false },
      browser: { max_concurrent: 1 },
    });
    const { logger } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    try {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(pool.acquireIsolatedSession({ signal: preAborted.signal })).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(pool.isRunning()).toBe(false);

      const first = await pool.acquireIsolatedSession();
      const queuedController = new AbortController();
      const queued = pool.acquireIsolatedSession({ signal: queuedController.signal });
      queuedController.abort();
      await expect(queued).rejects.toMatchObject({ name: "AbortError" });
      await first.close();

      const next = await pool.acquireIsolatedSession();
      expect(next.page.isClosed()).toBe(false);
      await next.close();
    } finally {
      await pool.closeAll();
    }
  }, 15_000);

  it("隔离渲染取消后释放并发槽，后续渲染继续成功", async () => {
    const settings = makeConfig({
      fetch: { block_private_ips: false },
      browser: { max_concurrent: 1 },
    });
    const { logger } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    try {
      const deps = renderDeps(settings);
      const started = new Promise<void>((resolve) => hangWaiters.push(resolve));
      const controller = new AbortController();
      const first = renderWithPlaywright(pool, deps, logger, `${baseA}/hang`, {
        isolate: true,
        signal: controller.signal,
        minTextChars: 1,
        networkIdleTimeoutMs: 50,
        settleTimeoutMs: 50,
      });
      await started;
      const second = renderWithPlaywright(pool, deps, logger, `${baseA}/ok`, {
        isolate: true,
        minTextChars: 1,
        networkIdleTimeoutMs: 100,
        settleTimeoutMs: 100,
      });
      controller.abort();
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult.ok).toBe(false);
      expect(firstResult.errorMessage).toContain("取消");
      expect(secondResult.ok).toBe(true);
      expect(secondResult.html).toContain("OK-A");
    } finally {
      await pool.closeAll();
    }
  }, 15_000);

  it("隔离会话存续期间不会被 idle_ttl 误判空闲关闭，关闭后再按 TTL 回收", async () => {
    const settings = makeConfig({
      fetch: { block_private_ips: false },
      browser: { idle_ttl_ms: 200, max_concurrent: 1 },
    });
    const { logger } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    try {
      const session = await pool.acquireIsolatedSession();
      await session.page.goto(`${baseA}/ok`);
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(pool.isRunning()).toBe(true);
      expect(session.page.isClosed()).toBe(false);
      expect(await session.page.evaluate(() => document.body.innerText)).toContain("OK-A");
      await session.close();
      expect(await waitUntil(() => !pool.isRunning(), 1500)).toBe(true);
    } finally {
      await pool.closeAll();
    }
  }, 15_000);

  it("renderWithPlaywright 借用宿主 deadline 时不重复计时", async () => {
    vi.useFakeTimers();
    const settings = makeConfig({
      fetch: { timeout_ms: 3000, block_private_ips: false },
      browser: { timeout_ms: 5000, max_concurrent: 1 },
    });
    const { logger } = capturingLogger();
    const pool = {
      enabled: true,
      acquireRenderSession: () => new Promise(() => {}),
      acquireIsolatedSession: () => new Promise(() => {}),
    } as unknown as BrowserPool;
    const baseline = vi.getTimerCount();
    const host = startDeadline(100, new AbortController().signal);
    try {
      expect(vi.getTimerCount()).toBe(baseline + 1);
      const pending = renderWithPlaywright(
        pool,
        renderDeps(settings),
        logger,
        "https://example.test/slow",
        { deadline: host, isolate: true, minTextChars: 0 },
      );
      expect(vi.getTimerCount()).toBe(baseline + 1);
      await vi.advanceTimersByTimeAsync(100);
      const result = await pending;
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("FETCH_TIMEOUT");
      expect(vi.getTimerCount()).toBe(baseline);
    } finally {
      host.dispose();
      vi.useRealTimers();
    }
  });

  it("ctx.browser.render 遵循 browser/fetch 超时中较短者的整次上限", async () => {
    const settings = makeConfig({
      fetch: { timeout_ms: 3000, block_private_ips: false },
      browser: { timeout_ms: 150, max_concurrent: 1 },
    });
    const { logger } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    try {
      const warm = await pool.acquireRenderSession();
      await warm.page.goto(`${baseA}/ok`);
      const api = bindBrowser(
        { fetch: settings.fetch, browser: settings.browser, pool, logger },
        new AbortController().signal,
      );
      const started = new Promise<void>((resolve) => hangWaiters.push(resolve));
      const pending = api.render(`${baseA}/hang`).catch((error: unknown) => error);
      await started;
      const error = await pending;
      expect(error).toMatchObject({ code: "FETCH_TIMEOUT" });
      expect((error as Error).message).toContain("超时");
    } finally {
      await pool.closeAll();
    }

    const fetchShort = makeConfig({
      fetch: { timeout_ms: 120, block_private_ips: false },
      browser: { timeout_ms: 3000, max_concurrent: 1 },
    });
    const pool2 = new BrowserPool(browserPoolDeps(fetchShort), logger);
    try {
      const api = bindBrowser(
        { fetch: fetchShort.fetch, browser: fetchShort.browser, pool: pool2, logger },
        new AbortController().signal,
      );
      await expect(api.render(`${baseA}/hang`)).rejects.toMatchObject({ code: "FETCH_TIMEOUT" });
    } finally {
      await pool2.closeAll();
    }
  }, 15_000);

  it("closeAll 回收活动隔离 context 并释放槽，之后仍可延迟创建新会话", async () => {
    const settings = makeConfig({ fetch: { block_private_ips: false } });
    const { logger } = capturingLogger();
    const pool = new BrowserPool(browserPoolDeps(settings), logger);
    try {
      const session = await pool.acquireIsolatedSession();
      const context = session.page.context();
      await pool.closeAll();
      expect(context.isClosed()).toBe(true);
      expect(pool.isRunning()).toBe(false);
      await session.close();

      const again = await pool.acquireIsolatedSession();
      expect(again.page.isClosed()).toBe(false);
      expect(again.page.context().isClosed()).toBe(false);
      await again.close();

      const shared = await pool.acquireRenderSession();
      expect(shared.page.isClosed()).toBe(false);
    } finally {
      await pool.closeAll();
    }
  }, 15_000);
});
