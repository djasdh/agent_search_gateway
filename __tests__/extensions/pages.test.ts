import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BrowserPool } from "../../src/browser/pool.js";
import type { RenderResult } from "../../src/browser/render.js";
import { HttpRequestError } from "../../src/extensions/http.js";
import { bindBrowser, bindFetch, type PageDependencies } from "../../src/extensions/pages.js";
import {
  browserErrorCode,
  browserFailureReason,
} from "../../src/fetch/page-content.js";
import { createFetchService } from "../../src/fetch/service.js";
import type { Settings } from "../../src/settings/index.js";
import { makeMinimalPdf } from "../helpers/pdf-fixture.js";
import { createSilentLogger } from "../helpers/logger.js";
import { makeFetchStub, hangUntilAbort } from "../helpers/network.js";
import {
  browserPoolDeps,
  deepMerge,
  fetchServiceDeps,
  makeSettings,
  type DeepPartial,
} from "../helpers/settings.js";

const renderProbe = vi.hoisted(() => ({
  impl: null as null | (() => RenderResult | Promise<RenderResult>),
  signal: undefined as AbortSignal | undefined,
  calls: 0,
}));

vi.mock("../../src/browser/render.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/browser/render.js")>();
  return {
    ...actual,
    renderWithPlaywright: (...args: Parameters<typeof actual.renderWithPlaywright>) => {
      renderProbe.signal = args[4]?.signal;
      renderProbe.calls += 1;
      if (renderProbe.impl) return Promise.resolve(renderProbe.impl());
      return actual.renderWithPlaywright(...args);
    },
  };
});

const htmlProbe = vi.hoisted(() => ({
  fail: null as null | (() => void),
}));

vi.mock("../../src/fetch/html2md.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/fetch/html2md.js")>();
  return {
    ...actual,
    htmlToMarkdown: (...args: Parameters<typeof actual.htmlToMarkdown>) => {
      htmlProbe.fail?.();
      return actual.htmlToMarkdown(...args);
    },
  };
});

function makeConfig(overrides: DeepPartial<Settings> = {}): Settings {
  const base: DeepPartial<Settings> = {
    fetch: {
      timeout_ms: 3000,
      max_bytes: 65536,
      max_output_chars: 20000,
      block_private_ips: false,
      download_dir: "/tmp/should-not-leak-downloads",
    },
    browser: { timeout_ms: 5000, max_concurrent: 2, idle_ttl_ms: 600000 },
    flaresolverr: { enabled: false },
  };
  return makeSettings(deepMerge(base, overrides) as DeepPartial<Settings>);
}

function depsOf(
  settings: Settings,
  pool?: BrowserPool,
  logger = createSilentLogger(),
): PageDependencies {
  return { fetch: settings.fetch, browser: settings.browser, pool, logger };
}

function capturingLogger() {
  const lines: string[] = [];
  const logger = createSilentLogger();
  logger.debug = (message: string) => { lines.push(message); };
  return { logger, lines };
}

let server: ReturnType<typeof createHttpServer>;
let base = "";
let count = 0;
const hangWaiters: Array<() => void> = [];
let sharedPool: BrowserPool;
const sharedLogger = createSilentLogger();

function waitForHangRequest(): Promise<void> {
  return new Promise<void>((resolve) => { hangWaiters.push(resolve); });
}

type Route = (res: import("node:http").ServerResponse) => void;

function sendHtml(res: import("node:http").ServerResponse, html: string): void {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

const routes = new Map<string, Route>([
  ["/redirect", (res) => {
    res.writeHead(302, { Location: "/html" });
    res.end();
  }],
  ["/html", (res) => sendHtml(
    res,
    "<html><head><title>页面标题</title></head><body><article><h1>标题正文</h1>" +
    "<p>第一段正文</p><a href=\"/next\">下一节</a></article></body></html>",
  )],
  ["/text", (res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("纯文本正文\n第二行");
  }],
  ["/json", (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"b":1,"a":[1,2]}');
  }],
  ["/pdf", (res) => {
    res.writeHead(200, { "Content-Type": "application/pdf" });
    res.end(makeMinimalPdf("Hello PDF Plugin"));
  }],
  ["/binary", (res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }],
  ["/longtext", (res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("A".repeat(500));
  }],
  ["/count", (res) => {
    count += 1;
    sendHtml(res, `<html><head><title>计数</title></head><body><p>count:${count}</p></body></html>`);
  }],
  ["/shell", (res) => sendHtml(
    res,
    "<html><head><title>SPA</title></head><body><div id='app'></div>" +
    "<script>document.getElementById('app').innerHTML='<h1>动态渲染正文</h1><p>客户端脚本生成</p>';</script>" +
    "</body></html>",
  )],
  ["/cookie", (res) => sendHtml(
    res,
    "<html><head><title>Cookie 隔离</title></head><body><div id='out'></div>" +
    "<script src='/cookie.js'></script></body></html>",
  )],
  ["/cookie.js", (res) => {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    res.end(
      "const seen='cookie='+document.cookie+';local='+(localStorage.getItem('plugin-key')||'');" +
      "document.cookie='plugin=1; path=/';localStorage.setItem('plugin-key','set');" +
      "document.getElementById('out').textContent=seen;",
    );
  }],
  ["/big", (res) => sendHtml(
    res,
    `<html><head><title>大页</title></head><body><p>${"大".repeat(1200)}</p></body></html>`,
  )],
  ["/long-html", (res) => sendHtml(
    res,
    `<html><head><title>长页</title></head><body><article><h1>标题</h1><p>${"A".repeat(400)}</p></article></body></html>`,
  )],
  ["/sparse", (res) => sendHtml(
    res,
    "<html><head><title>稀疏</title></head><body><div id='app'></div>" +
    "<p>短</p><script src='/app.js'></script></body></html>",
  )],
  ["/empty-text", (res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("");
  }],
  ["/big-binary", (res) => {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(Buffer.alloc(200, 7));
  }],
  ["/bad-location", (res) => {
    res.writeHead(302, {
      Location: "https://loc-user:loc-secret@example.test/private-location?token=loc-token",
    });
    res.end();
  }],
]);

function handlePath(path: string, res: import("node:http").ServerResponse): void {
  if (path === "/hang") {
    for (const notify of hangWaiters.splice(0)) notify();
    return;
  }
  const route = routes.get(path);
  if (route) {
    route(res);
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
}

beforeAll(async () => {
  server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    handlePath(url.pathname, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const settings = makeConfig();
  sharedPool = new BrowserPool(browserPoolDeps(settings), sharedLogger);
});

afterAll(async () => {
  await sharedPool?.closeAll();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  hangWaiters.length = 0;
  renderProbe.impl = null;
  renderProbe.signal = undefined;
  renderProbe.calls = 0;
  htmlProbe.fail = null;
});

describe("ctx.fetch.page / extract 通用抓取", () => {
  it("虚拟时钟下超时与取消受统一期限约束并清理计时器", async () => {
    vi.useFakeTimers();
    const baselineTimers = vi.getTimerCount();
    const settings = makeConfig({ fetch: { timeout_ms: 100 } });
    const stub = makeFetchStub((_url, init) => hangUntilAbort(init.signal));
    vi.stubGlobal("fetch", stub.fetch);
    const api = bindFetch(depsOf(settings), new AbortController().signal);

    const timed = api.page("https://slow.example/page", { timeoutMs: 100 });
    const timedError = timed.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    await expect(timedError).resolves.toMatchObject({
      code: "FETCH_TIMEOUT",
      name: "TimeoutError",
      message: expect.stringContaining("100ms"),
    });
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]!.init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(baselineTimers);

    const controller = new AbortController();
    const canceled = api.page("https://slow.example/second", { signal: controller.signal });
    const canceledError = canceled.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(stub.calls).toHaveLength(2);
    controller.abort();
    await expect(canceledError).resolves.toMatchObject({
      code: "FETCH_TIMEOUT",
      name: "AbortError",
      message: expect.stringContaining("取消"),
    });
    expect(stub.calls[1]!.init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(baselineTimers);
  });

  it("ctx.browser.render 单次期限取 browser/fetch 较小值并中止底层渲染", async () => {
    const cases: Array<[number, number, number]> = [
      [3000, 120, 0],
      [3000, 120, 5000],
      [90, 5000, 0],
      [3000, 5000, 60],
    ];
    for (const [fetchMs, browserMs, requestedMs] of cases) {
      vi.useFakeTimers();
      const baseline = vi.getTimerCount();
      const expected =
        requestedMs > 0
          ? Math.min(fetchMs, browserMs, requestedMs)
          : Math.min(fetchMs, browserMs);
      const settings = makeConfig({
        fetch: { timeout_ms: fetchMs },
        browser: { timeout_ms: browserMs },
      });
      const api = bindBrowser(depsOf(settings, sharedPool), new AbortController().signal);
      renderProbe.impl = () => new Promise<RenderResult>(() => {});
      const pending = api.render(
        "https://slow-browser.test/private?token=secret",
        requestedMs > 0 ? { timeoutMs: requestedMs } : undefined,
      );
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });
      const captured = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(captured).resolves.toMatchObject({
        code: "FETCH_TIMEOUT",
        name: "TimeoutError",
        message: expect.stringContaining(`${expected}ms`),
      });
      expect(renderProbe.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(baseline);
      vi.useRealTimers();
    }
  });

  it("ctx.fetch.page 浏览器回退遵守更短浏览器预算且不重置抓取原期限", async () => {
    const shellHtml =
      "<html><head><title>SPA</title></head><body><div id='app'></div>" +
      "<script src='/bundle.js'></script></body></html>";
    async function runCase(fetchMs: number, browserMs: number, expectedMs: number) {
      vi.useFakeTimers();
      const baseline = vi.getTimerCount();
      renderProbe.impl = () => new Promise<RenderResult>(() => {});
      renderProbe.calls = 0;
      const settings = makeConfig({
        fetch: { timeout_ms: fetchMs },
        browser: { timeout_ms: browserMs },
      });
      const stub = makeFetchStub(() =>
        Promise.resolve(
          new Response(shellHtml, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          }),
        ),
      );
      vi.stubGlobal("fetch", stub.fetch);
      const api = bindFetch(depsOf(settings, sharedPool), new AbortController().signal);
      const pending = api.page("https://fallback-timeout.test/page?token=secret");
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });
      const captured = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(renderProbe.calls).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(expectedMs - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(captured).resolves.toMatchObject({
        code: "FETCH_TIMEOUT",
        name: "TimeoutError",
        message: expect.stringContaining(`${expectedMs}ms`),
      });
      expect(renderProbe.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(baseline);
      expect(stub.calls).toHaveLength(1);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
    await runCase(3000, 120, 120);
    await runCase(150, 5000, 150);
  });

  it("browserFailureReason/browserErrorCode 白名单不使用原型键", () => {
    for (const key of ["toString", "__proto__", "constructor", "valueOf"]) {
      expect(browserFailureReason(key)).toBe("渲染过程发生错误");
      expect(browserErrorCode(key)).toBe("BROWSER_ERROR");
    }
    expect(browserFailureReason("FETCH_TOO_LARGE")).toContain("max_bytes");
    expect(browserErrorCode("FETCH_TOO_LARGE")).toBe("FETCH_TOO_LARGE");
  });

  it("HTML、文本、JSON、PDF 与二进制引导均走通用实现", async () => {
    const settings = makeConfig();
    const api = bindFetch(depsOf(settings), new AbortController().signal);

    const html = await api.page(`${base}/html`);
    expect(html).toContain("# 页面标题");
    expect(html).toContain("第一段正文");
    expect(html).toContain(`${base}/next`);

    expect(await api.page(`${base}/text`)).toContain("纯文本正文");
    const json = await api.page(`${base}/json`);
    expect(json).toContain("```json");
    expect(json).toContain('{"b":1,"a":[1,2]}');

    const pdf = await api.page(`${base}/pdf`);
    expect(pdf).toContain("PDF 正文（共 1 页）");
    expect(pdf).toContain("Hello PDF Plugin");

    const binary = await api.page(`${base}/binary`);
    expect(binary).toContain("ctx.files.download");
    expect(binary).not.toContain(settings.fetch.download_dir);
    expect(binary).not.toContain("/tmp/");
  });

  it("跟随受限重定向且不自动缓存；页面重复调用重新抓取", async () => {
    const settings = makeConfig();
    const api = bindFetch(depsOf(settings), new AbortController().signal);
    const redirected = await api.page(`${base}/redirect`);
    expect(redirected).toContain("第一段正文");

    count = 0;
    const first = await api.page(`${base}/count`);
    const second = await api.page(`${base}/count`);
    expect(first).toContain("count:1");
    expect(second).toContain("count:2");
  });

  it("maxChars 与 max_bytes 限制输出长度及响应体读取", async () => {
    const settings = makeConfig({ fetch: { max_bytes: 64 } });
    const api = bindFetch(depsOf(settings), new AbortController().signal);
    const text = await api.page(`${base}/longtext`, { maxChars: 120 });
    expect(text.length).toBeLessThanOrEqual(120);
    expect(text).toContain("内容已截断");
  });

  it("extract 基于 baseUrl 解析链接、不落盘 data 图片并脱敏凭据", async () => {
    const settings = makeConfig();
    const api = bindFetch(depsOf(settings), new AbortController().signal);
    const html =
      "<html><head><title>提取</title></head><body><a href=\"rel\">文档</a>" +
      "<img alt=\"图\" src=\"data:image/png;base64,AAAA\"></body></html>";
    const text = await api.extract(html, "https://user:sekret@example.com/dir/page");
    expect(text).toContain("# 提取");
    expect(text).toContain("https://example.com/dir/rel");
    expect(text).not.toContain("sekret");
    expect(text).not.toContain("data:image");
    expect(text).not.toContain("/files/");
  });

  it("带凭据 URL 被拒绝，日志与错误不回显密码、路径或查询串", async () => {
    const settings = makeConfig();
    const { logger, lines } = capturingLogger();
    const api = bindFetch(depsOf(settings, undefined, logger), new AbortController().signal);
    const error = await api
      .page("https://user:sekret@example.test/private-path?token=query-secret#frag")
      .catch((err: unknown) => err);
    expect(error).toMatchObject({
      code: "FETCH_INVALID_URL",
      message: expect.not.stringMatching(/sekret|private-path|query-secret|frag/),
    });
    const logs = lines.join("\n");
    expect(logs).not.toMatch(/sekret|private-path|query-secret|frag/);
    expect(logs).toContain("example.test/");
  });

  it("日志只保留来源主机，不含普通 URL 的路径与查询凭据", async () => {
    const settings = makeConfig();
    const { logger, lines } = capturingLogger();
    const api = bindFetch(depsOf(settings, undefined, logger), new AbortController().signal);
    const text = await api.page(`${base}/html?token=query-secret#frag`);
    expect(text).toContain("第一段正文");
    expect(lines.join("\n")).not.toMatch(/query-secret|token=|frag|\/html/);
    expect(lines.join("\n")).toContain(`${base}/`);

    const browserLines: string[] = [];
    const browserLogger = createSilentLogger();
    browserLogger.debug = (message: string) => { browserLines.push(message); };
    const browserApi = bindBrowser(
      depsOf(settings, sharedPool, browserLogger),
      new AbortController().signal,
    );
    renderProbe.impl = () => ({ ok: true, html: "<html><body>ok</body></html>" });
    await browserApi.render("https://user:sekret@example.test/private-path?token=url-secret");
    expect(browserLines.join("\n")).not.toMatch(/sekret|private-path|url-secret/);
    expect(browserLines.join("\n")).toContain("https://example.test/");
  });

  it("非法 render 与选项被明确拒绝，且不发起网络请求", async () => {
    const stub = makeFetchStub(() => new Response("should-not-fetch"));
    vi.stubGlobal("fetch", stub.fetch);
    const settings = makeConfig();
    const api = bindFetch(depsOf(settings, sharedPool), new AbortController().signal);
    const badOptions: unknown[] = [
      { render: "bogus" },
      { render: "" },
      { render: null },
      { maxChars: 0 },
      { maxChars: -1 },
      { maxChars: Number.NaN },
      { maxChars: Number.POSITIVE_INFINITY },
      { maxChars: 1.5 },
      { maxChars: "10" },
      { timeoutMs: 0 },
      { timeoutMs: "100" },
      { signal: {} },
    ];
    for (const options of badOptions) {
      await expect(
        api.page("https://options.test/private?token=option-secret", options as never),
      ).rejects.toMatchObject({
        code: "HTTP_INVALID_OPTIONS",
        message: expect.not.stringMatching(/private|option-secret/),
      });
    }
    await expect(
      api.page("https://options.test/", null as never),
    ).rejects.toMatchObject({ code: "HTTP_INVALID_OPTIONS" });

    const browserApi = bindBrowser(depsOf(settings, sharedPool), new AbortController().signal);
    await expect(
      browserApi.render("https://options.test/", { timeoutMs: -5 }),
    ).rejects.toMatchObject({ code: "HTTP_INVALID_OPTIONS" });
    await expect(
      browserApi.render("https://options.test/", null as never),
    ).rejects.toMatchObject({ code: "HTTP_INVALID_OPTIONS" });
    expect(stub.calls).toHaveLength(0);
  });

  it("extract 约束输入字节与输出上限，保留正常文档链接且不导出宿主路径", async () => {
    const limited = makeConfig({ fetch: { max_bytes: 64, max_output_chars: 2048 } });
    const limitedApi = bindFetch(depsOf(limited), new AbortController().signal);
    await expect(
      limitedApi.extract(`<p>${"中".repeat(30)}</p>`),
    ).rejects.toMatchObject({
      code: "FETCH_TOO_LARGE",
      message: expect.stringContaining("max_bytes"),
    });
    expect(await limitedApi.extract("<p>ok</p>")).toContain("ok");

    const shortOutput = makeConfig({ fetch: { max_bytes: 4096, max_output_chars: 60 } });
    const shortApi = bindFetch(depsOf(shortOutput), new AbortController().signal);
    const clipped = await shortApi.extract(`<p>${"A".repeat(300)}</p>`);
    expect(clipped.length).toBeLessThanOrEqual(60);

    const api = bindFetch(depsOf(makeConfig()), new AbortController().signal);
    const linkHtml =
      "<html><body><p>正文</p>" +
      "<a href=\"https://docs.example/guide?q=1\">文档</a>" +
      "<a href=\"rel?x=2\">相对文档</a></body></html>";
    const linked = await api.extract(linkHtml, "https://user:pass@example.test/dir/page?token=base-secret");
    expect(linked).toContain("https://docs.example/guide?q=1");
    expect(linked).toContain("https://example.test/dir/rel?x=2");
    expect(linked).not.toMatch(/pass|base-secret/);

    const fileBase = await api.extract(
      "<p><a href=\"rel\">文档</a></p>",
      "file:///home/host/secret-host-path",
    );
    expect(fileBase).toContain("[文档](rel)");
    expect(fileBase).not.toMatch(/file:|\/home\/|secret-host-path/);

    await expect(api.extract(42 as never)).rejects.toMatchObject({
      code: "FETCH_UNSUPPORTED_TYPE",
      message: expect.not.stringMatching(/\/home\/|secret/),
    });
    await expect(api.extract("<p>内容</p>", 42 as never)).rejects.toMatchObject({
      code: "HTTP_INVALID_OPTIONS",
    });
  });

  it("extract 底层异常不带出消息、路径或任意 code", async () => {
    const { logger, lines } = capturingLogger();
    const api = bindFetch(depsOf(makeConfig(), undefined, logger), new AbortController().signal);
    htmlProbe.fail = () => {
      throw Object.assign(
        new Error(
          "https://user:leak-pass@example.test/private-extract?token=leak-token /home/umr/leak-path",
        ),
        { code: "EVIL_CUSTOM_CODE" },
      );
    };
    await expect(api.extract("<p>内容</p>")).rejects.toMatchObject({
      code: "FETCH_NETWORK",
      message: expect.not.stringMatching(
        /leak-pass|private-extract|leak-token|leak-path|EVIL_CUSTOM_CODE/,
      ),
    });
    htmlProbe.fail = () => {
      throw new HttpRequestError(
        "FETCH_TOO_LARGE",
        "https://user:forged-pass@example.test/forged-path?token=forged-token",
      );
    };
    await expect(api.extract("<p>内容</p>")).rejects.toMatchObject({
      code: "FETCH_NETWORK",
      message: expect.not.stringMatching(
        /forged-pass|forged-path|forged-token|FETCH_TOO_LARGE/,
      ),
    });
    expect(lines.join("\n")).not.toMatch(/leak-pass|private-extract|leak-token|leak-path/);
  });

  it("maxChars 覆盖文本、二进制、PDF、HTML 与各类注释", async () => {
    const api = bindFetch(depsOf(makeConfig()), new AbortController().signal);
    const cases: Array<[string, number, { render?: "never" }?]> = [
      [`${base}/longtext`, 25],
      [`${base}/pdf`, 12],
      [`${base}/binary`, 9],
      [`${base}/empty-text`, 5],
      [`${base}/sparse`, 15, { render: "never" }],
      [`${base}/long-html`, 20],
    ];
    for (const [url, maxChars, options] of cases) {
      const text = await api.page(url, { ...options, maxChars });
      expect(text.length, url).toBeGreaterThan(0);
      expect(text.length, url).toBeLessThanOrEqual(maxChars);
    }

    const defaultLimited = makeConfig({ fetch: { max_output_chars: 20 } });
    const defaultApi = bindFetch(depsOf(defaultLimited), new AbortController().signal);
    expect((await defaultApi.page(`${base}/longtext`)).length).toBeLessThanOrEqual(20);
    expect((await defaultApi.page(`${base}/long-html`)).length).toBeLessThanOrEqual(20);
  });

  it("max_bytes 用于文本和 HTML，max_download_bytes 限制二进制/PDF 下载", async () => {
    const mixed = makeConfig({ fetch: { max_bytes: 160, max_download_bytes: 8 } });
    const mixedApi = bindFetch(depsOf(mixed), new AbortController().signal);
    const html = await mixedApi.page(`${base}/long-html`, { maxChars: 400 });
    expect(html).toContain("页面超过");
    expect(html).not.toContain("A".repeat(400));
    await expect(mixedApi.page(`${base}/longtext`, { maxChars: 300 })).resolves.toContain(
      "内容已截断",
    );

    const binaryAllowed = makeConfig({ fetch: { max_bytes: 32, max_download_bytes: 1024 } });
    const binaryApi = bindFetch(depsOf(binaryAllowed), new AbortController().signal);
    const guidance = await binaryApi.page(`${base}/big-binary`, { maxChars: 500 });
    expect(guidance).toContain("200 字节");

    const binaryLimited = makeConfig({ fetch: { max_bytes: 65536, max_download_bytes: 16 } });
    const limitedApi = bindFetch(depsOf(binaryLimited), new AbortController().signal);
    await expect(limitedApi.page(`${base}/big-binary`)).rejects.toMatchObject({
      code: "FETCH_TOO_LARGE",
      message: expect.stringContaining("max_download_bytes"),
    });
    await expect(limitedApi.page(`${base}/pdf`)).rejects.toMatchObject({
      code: "FETCH_TOO_LARGE",
      message: expect.stringContaining("max_download_bytes"),
    });
  });

  it("浏览器失败回退与错误只输出稳定原因，不泄漏底层消息、URL 或宿主路径", async () => {
    const { logger, lines } = capturingLogger();
    const deps = depsOf(makeConfig(), sharedPool, logger);
    const fetchApi = bindFetch(deps, new AbortController().signal);
    const browserApi = bindBrowser(deps, new AbortController().signal);
    const secretPattern =
      /plugin-secret|private-browser|plugin-token|host-secret-path|RAW_EVIL_CODE/;
    renderProbe.impl = () => ({
      ok: false,
      errorCode: "RAW_EVIL_CODE",
      errorMessage:
        "https://user:plugin-secret@example.test/private-browser?token=plugin-token /home/umr/host-secret-path",
    });

    await expect(
      browserApi.render("https://example.test/page-path?url-secret=1"),
    ).rejects.toMatchObject({
      code: "BROWSER_ERROR",
      message: expect.not.stringMatching(secretPattern),
    });

    const fallback = await fetchApi.page(`${base}/sparse`, { render: "always", maxChars: 200 });
    expect(fallback.length).toBeLessThanOrEqual(200);
    expect(fallback).toContain("已返回直连内容");
    expect(fallback).not.toMatch(secretPattern);

    await expect(
      fetchApi.page(`${base}/shell`, { render: "always" }),
    ).rejects.toMatchObject({
      code: "FETCH_RENDER_FAIL",
      message: expect.not.stringMatching(secretPattern),
    });
    expect(lines.join("\n")).not.toMatch(secretPattern);
  });

  it("page 正文转换底层异常收敛为稳定错误，不泄漏 URL 或宿主路径", async () => {
    const { logger, lines } = capturingLogger();
    const api = bindFetch(depsOf(makeConfig(), sharedPool, logger), new AbortController().signal);
    htmlProbe.fail = () => {
      throw Object.assign(
        new Error(
          "https://user:page-secret@example.test/private-page?token=page-token /home/umr/page-path",
        ),
        { code: "PAGE_EVIL_CODE" },
      );
    };
    await expect(api.page(`${base}/html`)).rejects.toMatchObject({
      code: "FETCH_NETWORK",
      message: expect.not.stringMatching(
        /page-secret|private-page|page-token|page-path|PAGE_EVIL_CODE/,
      ),
    });
    expect(lines.join("\n")).not.toMatch(/page-secret|private-page|page-token|page-path/);
  });

  it("direct 重定向 Location 凭据与路径不进入错误；Service 同样稳定脱敏", async () => {
    const api = bindFetch(depsOf(makeConfig()), new AbortController().signal);
    await expect(api.page(`${base}/bad-location`)).rejects.toMatchObject({
      code: "FETCH_INVALID_URL",
      message: expect.not.stringMatching(/loc-secret|private-location|loc-token|example\.test/),
    });
    const svc = createFetchService(fetchServiceDeps(makeConfig()), createSilentLogger());
    const outcome = await svc.fetch({ url: `${base}/bad-location` });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("FETCH_INVALID_URL");
    expect(outcome.text).not.toMatch(/loc-secret|private-location|loc-token/);
  });

  it("ServiceSignal 为函数时每次调用取一次当前信号", async () => {
    const settings = makeConfig();
    const aborted = new AbortController();
    aborted.abort();
    let current = aborted.signal;
    const api = bindFetch(depsOf(settings), () => current);
    await expect(api.extract("<p>内容</p>")).rejects.toMatchObject({ name: "AbortError" });
    current = new AbortController().signal;
    expect(await api.extract("<p>内容</p>")).toContain("内容");
  });
});

describe("ctx.fetch.page / ctx.browser.render 与真实隔离渲染", () => {
  it("页面 auto 在本地浏览器可用时回退；render=never 拒绝空壳", async () => {
    const settings = makeConfig();
    const deps = depsOf(settings, sharedPool);
    const api = bindFetch(deps, new AbortController().signal);
    const rendered = await api.page(`${base}/shell`);
    expect(rendered).toContain("动态渲染正文");
    expect(rendered).toContain("浏览器渲染");

    await expect(api.page(`${base}/shell`, { render: "never" })).rejects.toMatchObject({
      code: "FETCH_RENDER_FAIL",
    });

    const noPoolApi = bindFetch(depsOf(settings), new AbortController().signal);
    await expect(noPoolApi.page(`${base}/shell`)).rejects.toMatchObject({
      code: "FETCH_RENDER_FAIL",
    });
  }, 15_000);

  it("browser.render 只返回 HTML，且每次隔离 context 不泄漏 cookie/存储", async () => {
    const settings = makeConfig();
    const deps = depsOf(settings, sharedPool);
    const browserApi = bindBrowser(deps, new AbortController().signal);

    const html = await browserApi.render(`${base}/html`);
    expect(html).toContain("<title>页面标题</title>");
    expect(html).toContain("第一段正文");

    const shared = await sharedPool.acquireRenderSession();
    await shared.page.goto(`${base}/html`);
    await shared.page.evaluate(() => { document.cookie = "shared_cookie=1; path=/"; });
    await shared.page.evaluate(() => { localStorage.setItem("shared-key", "shared"); });

    const first = await browserApi.render(`${base}/cookie`);
    const second = await browserApi.render(`${base}/cookie`);
    expect(first).toContain("cookie=;local=");
    expect(second).toContain("cookie=;local=");
    expect(first).not.toContain("shared_cookie");
    expect(second).not.toContain("plugin=1");

    // 插件页面渲染也不与共享渲染页互泄漏。
    const fetchApi = bindFetch(deps, new AbortController().signal);
    await fetchApi.page(`${base}/shell`);
    expect(await shared.page.evaluate(() => document.cookie)).toContain("shared_cookie=1");
    expect(await shared.page.evaluate(() => document.cookie)).not.toContain("plugin=1");
    expect(await shared.page.evaluate(() => localStorage.getItem("shared-key"))).toBe("shared");

    // 并发隔离调用各自独立 context，初始化时都看不到彼此 cookie。
    const [left, right] = await Promise.all([
      browserApi.render(`${base}/cookie`),
      browserApi.render(`${base}/cookie`),
    ]);
    expect(left).toContain("cookie=;local=");
    expect(right).toContain("cookie=;local=");
  }, 20_000);

  it("取消与超时会中止真实 Chromium 渲染，回收后仍可继续渲染", async () => {
    const settings = makeConfig();
    const browserApi = bindBrowser(depsOf(settings, sharedPool), new AbortController().signal);

    const started = waitForHangRequest();
    const controller = new AbortController();
    const pending = browserApi.render(`${base}/hang`, { signal: controller.signal });
    const rejected = pending.catch((error: unknown) => error);
    await started;
    controller.abort();
    await expect(rejected).resolves.toMatchObject({
      code: "FETCH_TIMEOUT",
      message: expect.stringContaining("取消"),
    });

    const afterCancel = await browserApi.render(`${base}/html`);
    expect(afterCancel).toContain("第一段正文");

    await expect(browserApi.render(`${base}/hang`, { timeoutMs: 150 })).rejects.toMatchObject({
      code: "FETCH_TIMEOUT",
      message: expect.stringContaining("150ms"),
    });
    const afterTimeout = await browserApi.render(`${base}/html`);
    expect(afterTimeout).toContain("第一段正文");
  }, 20_000);

  it("浏览器渲染受 max_bytes、协议、凭据与 SSRF 限制且错误脱敏", async () => {
    const { logger, lines } = capturingLogger();
    const limits = makeConfig({ fetch: { max_bytes: 512 } });
    const browserApi = bindBrowser(depsOf(limits, sharedPool, logger), new AbortController().signal);

    await expect(browserApi.render(`${base}/big`)).rejects.toMatchObject({
      code: "FETCH_TOO_LARGE",
      message: expect.not.stringContaining("sekret"),
    });
    await expect(browserApi.render("https://user:sekret@example.com/")).rejects.toMatchObject({
      code: "FETCH_INVALID_URL",
      message: expect.not.stringContaining("sekret"),
    });
    await expect(browserApi.render("file:///etc/passwd")).rejects.toMatchObject({
      code: "FETCH_INVALID_URL",
    });

    const ssrfSettings = makeConfig({ fetch: { block_private_ips: true } });
    const ssrfApi = bindBrowser(depsOf(ssrfSettings, sharedPool, logger), new AbortController().signal);
    await expect(ssrfApi.render(`${base}/html`)).rejects.toMatchObject({
      code: "FETCH_BLOCKED",
      message: expect.stringContaining("SSRF"),
    });
    expect(lines.join("\n")).not.toContain("sekret");
  }, 15_000);

  it("pool 未启用时 ctx.browser.render 明确拒绝", async () => {
    const settings = makeConfig();
    const disabledPool = new BrowserPool(
      browserPoolDeps(makeConfig({ browser: { enabled: false } })),
      sharedLogger,
    );
    try {
      const browserApi = bindBrowser(
        depsOf(settings, disabledPool),
        new AbortController().signal,
      );
      await expect(browserApi.render(`${base}/html`)).rejects.toMatchObject({
        code: "BROWSER_UNAVAILABLE",
      });
    } finally {
      await disabledPool.closeAll();
    }
  });
});
