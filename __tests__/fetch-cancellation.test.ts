import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BrowserPool } from "../src/browser/pool.js";
import { createFlareSolverrClient } from "../src/fetch/flaresolverr.js";
import { createFetchService } from "../src/fetch/service.js";
import { Logger } from "../src/logger.js";
import { makeFetchStub } from "./helpers/network.js";
import { flareSolverrDeps, fetchServiceDeps, makeSettings } from "./helpers/settings.js";

const logger = new Logger("error");
logger.debug = () => {};
logger.info = () => {};
logger.warn = () => {};
logger.error = () => {};

let server: ReturnType<typeof createServer>;
let base = "";

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if ((req.url ?? "").startsWith("/spa")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><head><title>SPA</title></head><body><div id='app'></div><script src='/bundle.js'></script></body></html>");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("plain");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("对象读取与通用抓取取消", () => {
  it("web@ 在浏览器渲染挂起时取消立即返回，且迟到操作不写通用缓存", async () => {
    let releaseGoto!: () => void;
    let markGotoStarted!: () => void;
    const gotoGate = new Promise<void>((resolve) => {
      releaseGoto = resolve;
    });
    const gotoStarted = new Promise<void>((resolve) => {
      markGotoStarted = resolve;
    });
    let gotoCalls = 0;
    let closeCalls = 0;
    const discarded: unknown[] = [];
    const makePage = () => ({
      close: async () => {
        closeCalls += 1;
      },
      goto: async () => {
        gotoCalls += 1;
        if (gotoCalls === 1) {
          markGotoStarted();
          await gotoGate;
        }
      },
      waitForLoadState: async () => {},
      waitForSelector: async () => {},
      evaluate: async () => 100,
      waitForTimeout: async () => {},
      content: async () => "<html><head><title>Late</title></head><body><p>迟到正文</p></body></html>",
      url: () => `${base}/spa`,
    });
    const pool = {
      enabled: true,
      acquireSession: async () => ({ page: makePage(), lastActiveAt: Date.now() }),
      acquireRenderSession: async () => ({ page: makePage(), lastActiveAt: Date.now() }),
      discardRenderPage: (page: unknown) => {
        discarded.push(page);
      },
    } as unknown as BrowserPool;
    const settings = makeSettings({
      fetch: { timeout_ms: 3000, max_bytes: 65536, block_private_ips: false },
      flaresolverr: { enabled: false },
      browser: { enabled: true },
    });
    const svc = createFetchService(fetchServiceDeps(settings), logger, pool);
    const controller = new AbortController();
    const pending = svc.resolve(`web@${base}/spa`, { signal: controller.signal });
    await gotoStarted;
    expect(gotoCalls).toBe(1);
    controller.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, code: "OBJECT_ABORTED" });
    expect(closeCalls).toBe(1);
    expect(discarded).toHaveLength(1);

    // 首次导航仍未释放时，取消已释放串行队列；同一资源再读必须重新抓取，不能写回旧请求缓存。
    const reread = await svc.resolve(`web@${base}/spa`);
    expect(reread).toMatchObject({ ok: true });
    expect(gotoCalls).toBe(2);
    releaseGoto();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });

  it("FlareSolverr 请求等待取消后释放并发槽，后续请求仍可执行", async () => {
    let calls = 0;
    let markFirstCall!: () => void;
    const firstCall = new Promise<void>((resolve) => {
      markFirstCall = resolve;
    });
    const stub = makeFetchStub((_url, init) => {
      calls += 1;
      if (calls === 1) {
        markFirstCall();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }
      return new Response(
        JSON.stringify({ status: "ok", solution: { url: "https://target.example/", status: 200, response: "<p>ok</p>" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", stub.fetch);
    const cfg = makeSettings({
      flaresolverr: { enabled: true, url: "http://flare.test", max_concurrent: 1, timeout_ms: 5000 },
      fetch: { block_private_ips: false },
    });
    const client = createFlareSolverrClient(flareSolverrDeps(cfg));
    const controller = new AbortController();
    const pending = client.requestGet("https://example.com/a", controller.signal);
    await firstCall;
    controller.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, errorKind: "timeout" });
    await expect(client.requestGet("https://example.com/b")).resolves.toMatchObject({ ok: true, renderedHtml: "<p>ok</p>" });
    expect(calls).toBe(2);
  });
});
