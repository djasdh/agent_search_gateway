import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserPool } from "../src/browser/pool.js";
import { renderWithPlaywright } from "../src/browser/render.js";
import { Logger } from "../src/logger.js";
import type { Settings } from "../src/settings/index.js";
import { ssrfOf } from "../src/settings/index.js";
import { mcpSessionContext } from "../src/utils/session-context.js";
import { browserPoolDeps, deepMerge, makeSettings, type DeepPartial } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

function makeConfig(overrides: DeepPartial<Settings> = {}): Settings {
  const base: DeepPartial<Settings> = {
    fetch: { block_private_ips: false },
    browser: { timeout_ms: 5000, idle_ttl_ms: 600000 },
  };
  return makeSettings(deepMerge(base, overrides));
}

let server: ReturnType<typeof createHttpServer>;
let base = "";
const hangWaiters: Array<() => void> = [];

beforeAll(async () => {
  server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/hang") {
      for (const notify of hangWaiters.splice(0)) notify();
      // 保持响应悬挂，直到页面被取消/关闭。
      return;
    }
    if (url.pathname === "/ok") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<html><head><title>渲染成功</title></head><body><h1>渲染成功</h1><p>动态内容</p></body></html>",
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><head><title>测试页</title></head><body><h1>测试页</h1></body></html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("BrowserPool 生命周期与渲染隔离（真实 playwright）", () => {
  it("session page 被关闭后在同一 context 重建 page 并保留 cookie", async () => {
    const settings = makeConfig();
    const pool = new BrowserPool(browserPoolDeps(settings), silentLogger);
    try {
      const first = await mcpSessionContext.run("rebuild-page", () => pool.acquireSession());
      await first.page.goto(base);
      await first.page.evaluate(() => {
        document.cookie = "keep=1; path=/";
      });
      const context = first.page.context();
      await first.page.close();

      const second = await mcpSessionContext.run("rebuild-page", () => pool.acquireSession());
      expect(second.page.isClosed()).toBe(false);
      expect(second.page).not.toBe(first.page);
      expect(second.page.context()).toBe(context);
      await second.page.goto(base);
      expect(await second.page.evaluate(() => document.cookie)).toContain("keep=1");
    } finally {
      await pool.closeAll();
    }
  });

  it("context 被关闭后再次 acquire 能新建 context 而不抛错", async () => {
    const settings = makeConfig();
    const pool = new BrowserPool(browserPoolDeps(settings), silentLogger);
    try {
      const first = await mcpSessionContext.run("closed-context", () => pool.acquireSession());
      const oldContext = first.page.context();
      await oldContext.close();
      const second = await mcpSessionContext.run("closed-context", () => pool.acquireSession());
      expect(second.page.isClosed()).toBe(false);
      expect(second.page.context()).not.toBe(oldContext);

      // 无 sessionId 的共享路径同样能重建。
      const sharedFirst = await pool.acquireSession();
      const sharedContext = sharedFirst.page.context();
      await sharedContext.close();
      const sharedSecond = await pool.acquireSession();
      expect(sharedSecond.page.isClosed()).toBe(false);
      expect(sharedSecond.page.context()).not.toBe(sharedContext);
    } finally {
      await pool.closeAll();
    }
  });

  it("渲染页与工具会话隔离；丢弃渲染页后在同一 context 重建并保留 cookie", async () => {
    const settings = makeConfig();
    const pool = new BrowserPool(browserPoolDeps(settings), silentLogger);
    try {
      await mcpSessionContext.run("render-isolation", async () => {
        const tool = await pool.acquireSession();
        await tool.page.goto(base);
        await tool.page.evaluate(() => {
          document.cookie = "tool=1; path=/";
        });

        const renderFirst = await pool.acquireRenderSession();
        expect(renderFirst.page).not.toBe(tool.page);
        expect(renderFirst.page.context()).not.toBe(tool.page.context());
        await renderFirst.page.goto(base);
        await renderFirst.page.evaluate(() => {
          document.cookie = "render=1; path=/";
        });

        // 丢弃非渲染页不影响任何状态。
        pool.discardRenderPage(tool.page);
        expect((await pool.acquireRenderSession()).page).toBe(renderFirst.page);
        expect((await pool.acquireSession()).page).toBe(tool.page);

        // 丢弃渲染页不影响工具会话页，下一次在当前 context 重建渲染页。
        pool.discardRenderPage(renderFirst.page);
        const toolAfter = await pool.acquireSession();
        expect(toolAfter.page).toBe(tool.page);
        expect(toolAfter.page.isClosed()).toBe(false);

        const renderSecond = await pool.acquireRenderSession();
        expect(renderSecond.page).not.toBe(renderFirst.page);
        expect(renderSecond.page.context()).toBe(renderFirst.page.context());
        await renderSecond.page.goto(base);
        const renderCookie = await renderSecond.page.evaluate(() => document.cookie);
        expect(renderCookie).toContain("render=1");
        expect(renderCookie).not.toContain("tool=1");

        // 渲染 context 被关闭后也能重建新 context。
        const oldRenderContext = renderSecond.page.context();
        await oldRenderContext.close();
        const renderThird = await pool.acquireRenderSession();
        expect(renderThird.page.isClosed()).toBe(false);
        expect(renderThird.page.context()).not.toBe(oldRenderContext);
      });
    } finally {
      await pool.closeAll();
    }
  });

  it("取消 renderWithPlaywright 不关闭工具会话页，取消后再次渲染成功", async () => {
    const settings = makeConfig();
    const pool = new BrowserPool(browserPoolDeps(settings), silentLogger);
    const deps = { browser: settings.browser, ssrf: ssrfOf(settings.fetch) };
    try {
      const tool = await mcpSessionContext.run("render-cancel", () => pool.acquireSession());
      await tool.page.goto(base);
      await tool.page.evaluate(() => {
        document.cookie = "tool=keep; path=/";
      });
      const renderBefore = await pool.acquireRenderSession();

      const hangStarted = new Promise<void>((resolve) => hangWaiters.push(resolve));
      const controller = new AbortController();
      const pending = renderWithPlaywright(pool, deps, silentLogger, `${base}hang`, {
        minTextChars: 1,
        signal: controller.signal,
        settleTimeoutMs: 50,
        networkIdleTimeoutMs: 50,
      });
      await hangStarted;
      controller.abort();
      const canceled = await pending;
      expect(canceled.ok).toBe(false);
      expect(canceled.errorMessage).toContain("取消");

      // 工具会话页仍可用且 cookie 保留。
      expect(tool.page.isClosed()).toBe(false);
      await tool.page.goto(base);
      expect(await tool.page.evaluate(() => document.cookie)).toContain("tool=keep");

      const renderAfter = await pool.acquireRenderSession();
      expect(renderAfter.page).not.toBe(renderBefore.page);

      const rendered = await renderWithPlaywright(pool, deps, silentLogger, `${base}ok`, {
        minTextChars: 1,
        settleTimeoutMs: 100,
        networkIdleTimeoutMs: 100,
      });
      expect(rendered.ok).toBe(true);
      expect(rendered.html).toContain("渲染成功");
      expect(tool.page.isClosed()).toBe(false);
    } finally {
      await pool.closeAll();
    }
  });

  it("page.close() 挂起时有界等待，不阻塞后续渲染串行链", async () => {
    const settings = makeConfig();
    const deps = { browser: settings.browser, ssrf: ssrfOf(settings.fetch) };
    const discarded: Page[] = [];
    let closeCalls = 0;
    let gotoCalls = 0;
    let markGotoStarted!: () => void;
    const gotoStarted = new Promise<void>((resolve) => {
      markGotoStarted = resolve;
    });
    const makePage = (label: string): Page => ({
      goto: async () => {
        gotoCalls += 1;
        if (label === "first") {
          markGotoStarted();
          await new Promise<void>(() => {});
        }
      },
      waitForLoadState: async () => {},
      waitForSelector: async () => {},
      evaluate: async () => 100,
      waitForTimeout: async () => {},
      content: async () => `<html><body>${label}</body></html>`,
      url: () => "https://example.com/",
      close: () => {
        if (label === "first") {
          closeCalls += 1;
          return new Promise<void>(() => {});
        }
        return Promise.resolve();
      },
    }) as unknown as Page;
    const firstPage = makePage("first");
    const secondPage = makePage("second");
    let acquireCount = 0;
    const pool = {
      enabled: true,
      acquireRenderSession: async () => {
        acquireCount += 1;
        return {
          page: acquireCount === 1 ? firstPage : secondPage,
          lastActiveAt: Date.now(),
        };
      },
      discardRenderPage: (page: Page) => {
        discarded.push(page);
      },
    } as unknown as BrowserPool;

    const controller = new AbortController();
    const first = renderWithPlaywright(pool, deps, silentLogger, "https://example.com/slow", {
      minTextChars: 0,
      signal: controller.signal,
    });
    await gotoStarted;
    const second = renderWithPlaywright(pool, deps, silentLogger, "https://example.com/ok", {
      minTextChars: 0,
    });
    controller.abort();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("渲染串行链被挂起的 page.close 阻塞")), 3000);
        timer.unref?.();
      });
      const [firstResult, secondResult] = await Promise.race([
        Promise.all([first, second]),
        timeout,
      ]);
      expect(firstResult.ok).toBe(false);
      expect(firstResult.errorMessage).toContain("取消");
      expect(secondResult.ok).toBe(true);
      expect(secondResult.html).toContain("second");
      expect(gotoCalls).toBe(2);
      expect(closeCalls).toBe(1);
      expect(discarded).toEqual([firstPage]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
});
