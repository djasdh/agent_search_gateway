import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserPool } from "../src/browser/pool.js";
import { directFetch } from "../src/fetch/direct.js";
import { createFlareSolverrClient } from "../src/fetch/flaresolverr.js";
import { createObjectPlugin, type ObjectPlugin, type ObjectResolveFunction } from "../src/extensions/objects.js";
import { createFetchService } from "../src/fetch/service.js";
import type { FetchService, FetchServiceDeps } from "../src/fetch/service.js";
import { FetchStore } from "../src/fetch/store.js";
import type { Settings } from "../src/settings/index.js";
import { startDeadline } from "../src/utils/timeout.js";
import { createSilentLogger } from "./helpers/logger.js";
import {
  deepMerge,
  directDeps,
  fetchServiceDeps,
  flareSolverrDeps,
  makeSettings,
  type DeepPartial,
} from "./helpers/settings.js";
import {
  delayWithSignal,
  hangUntilAbort,
  makeFetchStub,
  responseWithStream,
} from "./helpers/network.js";

const dnsLookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));

type PdfProbeResult = { ok: true; text: string; pages: number } | { ok: false; error: string };
const pdfProbe = vi.hoisted(() => ({
  calls: 0,
  impl: null as null | ((bytes: Uint8Array) => Promise<PdfProbeResult>),
}));
vi.mock("../src/fetch/pdf.js", () => ({
  pdfToText: (bytes: Uint8Array): Promise<PdfProbeResult> => {
    pdfProbe.calls += 1;
    if (pdfProbe.impl) return pdfProbe.impl(bytes);
    return Promise.resolve({ ok: true, text: "PDF 默认正文", pages: 1 });
  },
}));

const htmlProbe = vi.hoisted(() => ({ onHtml: null as null | (() => void) }));
vi.mock("../src/fetch/html2md.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/fetch/html2md.js")>();
  return {
    ...actual,
    htmlToMarkdown: (...args: Parameters<typeof actual.htmlToMarkdown>) => {
      htmlProbe.onHtml?.();
      return actual.htmlToMarkdown(...args);
    },
  };
});

const testLogger = createSilentLogger();

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function pendingProbe<T>(promise: Promise<T>): { isSettled: () => boolean } {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return { isSettled: () => settled };
}

function makeServiceDeps(overrides: DeepPartial<Settings> = {}): FetchServiceDeps {
  const base: DeepPartial<Settings> = {
    fetch: { timeout_ms: 100, max_bytes: 65536, max_download_bytes: 65536, block_private_ips: false },
    browser: { enabled: false },
    flaresolverr: { enabled: false },
  };
  return fetchServiceDeps(makeSettings(deepMerge(base, overrides)));
}

function makePluginService(resolve: ObjectResolveFunction): FetchService {
  const plugin = createObjectPlugin({
    pluginId: "demo",
    definitions: [{ type: "note", schema: { type: "object" } }],
    resolve,
    context: {},
  });
  const deps = makeServiceDeps();
  deps.plugins.objects = new Map<string, ObjectPlugin>([["demo", plugin]]);
  return createFetchService(deps, testLogger);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  dnsLookup.mockReset();
  pdfProbe.calls = 0;
  pdfProbe.impl = null;
  htmlProbe.onHtml = null;
});

describe("startDeadline 期限语义", () => {
  it("墙钟前跳不触达到期；单调时间到边界才超时并清理计时器", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const deadline = startDeadline(100);
    expect(deadline.remainingMs()).toBe(100);
    vi.setSystemTime(new Date("2031-01-01T00:00:00Z"));
    expect(deadline.remainingMs()).toBe(100);
    expect(deadline.timedOut()).toBe(false);
    expect(deadline.canceled()).toBe(false);
    expect(deadline.expired()).toBe(false);
    expect(deadline.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(99);
    expect(deadline.remainingMs()).toBe(1);
    expect(deadline.timedOut()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(deadline.timedOut()).toBe(true);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.expired()).toBe(true);
    expect(deadline.signal.aborted).toBe(true);
    deadline.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("先触发的终态冻结：预取消、取消、超时、dispose 均不互相覆盖", () => {
    vi.useFakeTimers();
    const preAborted = new AbortController();
    preAborted.abort();
    const already = startDeadline(100, preAborted.signal);
    expect(already.canceled()).toBe(true);
    expect(already.timedOut()).toBe(false);
    expect(already.remainingMs()).toBe(0);
    expect(already.expired()).toBe(true);
    expect(already.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    already.dispose();

    const cancelController = new AbortController();
    const canceled = startDeadline(100, cancelController.signal);
    cancelController.abort();
    expect(canceled.canceled()).toBe(true);
    expect(canceled.timedOut()).toBe(false);
    expect(canceled.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(canceled.canceled()).toBe(true);
    expect(canceled.timedOut()).toBe(false);
    canceled.dispose();

    const timeoutController = new AbortController();
    const timedOut = startDeadline(100, timeoutController.signal);
    vi.advanceTimersByTime(100);
    expect(timedOut.timedOut()).toBe(true);
    expect(timedOut.canceled()).toBe(false);
    expect(timedOut.signal.aborted).toBe(true);
    timeoutController.abort();
    expect(timedOut.canceled()).toBe(false);
    expect(timedOut.timedOut()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    timedOut.dispose();

    const disposed = startDeadline(100);
    expect(vi.getTimerCount()).toBe(1);
    disposed.dispose();
    expect(disposed.remainingMs()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(disposed.expired()).toBe(false);
    expect(disposed.signal.aborted).toBe(false);
  });
});

describe("请求总期限：direct 与 FlareSolverr", () => {
  it("direct 的 DNS 校验与多跳重定向共享总期限，迟到 DNS 不再发请求", async () => {
    vi.useFakeTimers();
    const lookups: Array<(records: Array<{ address: string; family: number }>) => void> = [];
    dnsLookup.mockImplementation(
      () => new Promise((resolve) => { lookups.push(resolve); }),
    );
    let fetchCalls = 0;
    const stub = makeFetchStub(() => {
      fetchCalls += 1;
      return new Response(null, { status: 302, headers: { Location: "http://b.example/next" } });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const deps = directDeps(makeSettings({
      fetch: { timeout_ms: 100, max_bytes: 65536, block_private_ips: true },
    }));

    const pending = directFetch(deps, "http://a.example/start");
    await vi.advanceTimersByTimeAsync(0);
    expect(lookups).toHaveLength(1);
    lookups[0]!([{ address: "93.184.216.34", family: 4 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchCalls).toBe(1);
    expect(lookups).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("timeout");
    expect(result.errorMessage).toContain("100ms");
    expect(vi.getTimerCount()).toBe(0);

    lookups[1]!([{ address: "93.184.216.34", family: 4 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchCalls).toBe(1);
  });

  it("FlareSolverr 的 SSRF DNS 受阶段期限与调用方取消约束，迟到解析不发 HTTP 请求", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(() => {
      throw new Error("不应请求 FlareSolverr");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const cfg = makeSettings({
      fetch: { block_private_ips: true },
      flaresolverr: { url: "http://flare.test", timeout_ms: 100, max_concurrent: 1 },
    });
    const client = createFlareSolverrClient(flareSolverrDeps(cfg));

    let resolveLookup: ((records: Array<{ address: string; family: number }>) => void) | undefined;
    dnsLookup.mockImplementationOnce(() => new Promise((resolve) => { resolveLookup = resolve; }));
    const timed = client.requestGet("https://slow.example/");
    const timedProbe = pendingProbe(timed);
    await vi.advanceTimersByTimeAsync(99);
    expect(timedProbe.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const timedResult = await timed;
    expect(timedResult).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(timedResult.errorMessage).toContain("100ms");
    expect(vi.getTimerCount()).toBe(0);
    resolveLookup?.([{ address: "93.184.216.34", family: 4 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    const slowCfg = makeSettings({
      fetch: { block_private_ips: true },
      flaresolverr: { url: "http://flare.test", timeout_ms: 5000, max_concurrent: 1 },
    });
    const slowClient = createFlareSolverrClient(flareSolverrDeps(slowCfg));
    let resolveSlowLookup: ((records: Array<{ address: string; family: number }>) => void) | undefined;
    dnsLookup.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSlowLookup = resolve; }),
    );
    const controller = new AbortController();
    const canceled = slowClient.requestGet("https://slow2.example/", controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveSlowLookup).toBeDefined();
    controller.abort();
    const canceledResult = await canceled;
    expect(canceledResult).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(canceledResult.errorMessage).toContain("取消");
    expect(vi.getTimerCount()).toBe(0);
    resolveSlowLookup?.([{ address: "93.184.216.34", family: 4 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("FlareSolverr 超时后释放迟到响应体且清理计时器", async () => {
    vi.useFakeTimers();
    const lateResponse = deferred<Response>();
    const fetchSpy = vi.fn(() => lateResponse.promise);
    vi.stubGlobal("fetch", fetchSpy);
    const cfg = makeSettings({
      fetch: { block_private_ips: false },
      flaresolverr: { url: "http://flare.test", timeout_ms: 100, max_concurrent: 1 },
    });
    const client = createFlareSolverrClient(flareSolverrDeps(cfg));
    const pending = client.requestGet("https://target.example/");
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(vi.getTimerCount()).toBe(0);

    let canceled = false;
    lateResponse.resolve(responseWithStream(undefined, {
      headers: { "Content-Type": "application/json" },
      chunks: [{ text: '{"status":"ok"}' }],
      hang: true,
      onCancel: () => { canceled = true; },
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(canceled).toBe(true);
  });

  it("FlareSolverr 上层剩余更短时复用父期限，出站 maxTimeout 受限且不新建计时器", async () => {
    vi.useFakeTimers();
    let maxTimeout: number | undefined;
    const fetchSpy = vi.fn((_url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body)) as { maxTimeout?: number };
      maxTimeout = body.maxTimeout;
      return hangUntilAbort(init.signal);
    });
    vi.stubGlobal("fetch", fetchSpy);
    const cfg = makeSettings({
      fetch: { block_private_ips: false },
      flaresolverr: { url: "http://flare.test", timeout_ms: 5000, max_concurrent: 1 },
    });
    const client = createFlareSolverrClient(flareSolverrDeps(cfg));
    const parent = startDeadline(100);
    vi.advanceTimersByTime(60);
    const pending = client.requestGet("https://target.example/", parent.signal, parent);
    await vi.advanceTimersByTimeAsync(0);
    expect(maxTimeout).toBe(40);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(40);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(parent.timedOut()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    parent.dispose();
  });

  it("FlareSolverr 自有配置更短时启用阶段预算，结束后不销毁父期限", async () => {
    vi.useFakeTimers();
    let maxTimeout: number | undefined;
    const fetchSpy = vi.fn((_url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body)) as { maxTimeout?: number };
      maxTimeout = body.maxTimeout;
      return hangUntilAbort(init.signal);
    });
    vi.stubGlobal("fetch", fetchSpy);
    const cfg = makeSettings({
      fetch: { block_private_ips: false },
      flaresolverr: { url: "http://flare.test", timeout_ms: 100, max_concurrent: 1 },
    });
    const client = createFlareSolverrClient(flareSolverrDeps(cfg));
    const parent = startDeadline(1000);
    const pending = client.requestGet("https://target.example/", parent.signal, parent);
    await vi.advanceTimersByTimeAsync(0);
    expect(maxTimeout).toBe(100);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, errorKind: "timeout" });
    expect(parent.expired()).toBe(false);
    expect(parent.signal.aborted).toBe(false);
    expect(parent.remainingMs()).toBe(900);
    expect(vi.getTimerCount()).toBe(1);
    parent.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("请求总期限：FetchService 各阶段与副作用", () => {
  it("无调用方 signal 的普通抓取也按总期限超时；迟到响应不写缓存", async () => {
    vi.useFakeTimers();
    const firstResponse = deferred<Response>();
    let observedSignal: AbortSignal | undefined;
    let calls = 0;
    const fetchSpy = vi.fn((_url: string, init: RequestInit = {}) => {
      calls += 1;
      if (calls === 1) {
        observedSignal = init.signal ?? undefined;
        return firstResponse.promise;
      }
      return Promise.resolve(new Response(
        "<html><head><title>新页</title></head><body><p>新内容</p></body></html>",
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
      ));
    });
    vi.stubGlobal("fetch", fetchSpy);
    const svc = createFetchService(makeServiceDeps(), testLogger);
    const pending = svc.fetch({ url: "http://example.test/page" });
    const probe = pendingProbe(pending);
    await vi.advanceTimersByTimeAsync(99);
    expect(probe.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await pending;
    expect(outcome).toMatchObject({
      ok: false,
      code: "FETCH_TIMEOUT",
      text: expect.stringContaining("超时"),
    });
    expect(observedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    let canceled = false;
    firstResponse.resolve(responseWithStream(undefined, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
      chunks: [{ text: "<html><body><p>late</p></body></html>" }],
      closeDelayMs: 1,
      onCancel: () => { canceled = true; },
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(canceled).toBe(true);

    const fresh = await svc.fetch({ url: "http://example.test/page" });
    expect(fresh).toMatchObject({ ok: true, text: expect.stringContaining("新内容") });
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("直接抓取耗时计入总期限，后续 FlareSolverr 阶段不重新计时", async () => {
    vi.useFakeTimers();
    let flareCalls = 0;
    let flareSignal: AbortSignal | undefined;
    let flareMaxTimeout: number | undefined;
    const stub = makeFetchStub((url, init) => {
      if (url === "http://target.example/page") {
        return delayWithSignal(
          60,
          () => new Response("<html><body>403</body></html>", {
            status: 403,
            headers: { "Content-Type": "text/html" },
          }),
          init.signal,
        );
      }
      if (url === "http://flare.test/v1") {
        flareCalls += 1;
        flareSignal = init.signal ?? undefined;
        flareMaxTimeout = (JSON.parse(String(init.body)) as { maxTimeout?: number }).maxTimeout;
        return hangUntilAbort(init.signal);
      }
      throw new Error(`意外请求：${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const svc = createFetchService(makeServiceDeps({
      flaresolverr: { enabled: true, url: "http://flare.test", timeout_ms: 5000, max_concurrent: 1 },
    }), testLogger);
    const pending = svc.fetch({ url: "http://target.example/page" });
    const probe = pendingProbe(pending);
    await vi.advanceTimersByTimeAsync(60);
    expect(flareCalls).toBe(1);
    expect(flareMaxTimeout).toBe(40);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(39);
    expect(probe.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await pending;
    expect(outcome).toMatchObject({
      ok: false,
      code: "FETCH_TIMEOUT",
      text: expect.stringContaining("超时"),
    });
    expect(flareSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("HTML 转换跨过总期限时返回超时，不写缓存也不落盘内嵌图片", async () => {
    vi.useFakeTimers();
    const root = mkdtempSync(join(tmpdir(), "fetch-deadline-html-"));
    const dir = join(root, "downloads");
    try {
      const store = new FetchStore(dir, 60_000, 1024 * 1024);
      let calls = 0;
      const fetchSpy = vi.fn(async () => {
        calls += 1;
        return new Response(
          "<html><head><title>内嵌图</title></head><body><p>正文内容足够长，不触发渲染。</p>" +
            "<img alt='chart' src='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='></body></html>",
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      });
      vi.stubGlobal("fetch", fetchSpy);
      const svc = createFetchService(makeServiceDeps(), testLogger, undefined, store);
      let monotonicNow = performance.now();
      vi.spyOn(performance, "now").mockImplementation(() => monotonicNow);
      htmlProbe.onHtml = () => {
        monotonicNow += 1000;
      };
      const outcome = await svc.fetch({ url: "http://html-deadline.example/page" });
      expect(outcome).toMatchObject({
        ok: false,
        code: "FETCH_TIMEOUT",
        text: expect.stringContaining("超时"),
      });
      expect(existsSync(dir)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      htmlProbe.onHtml = null;
      const fresh = await svc.fetch({ url: "http://html-deadline.example/page" });
      expect(fresh).toMatchObject({ ok: true, text: expect.stringContaining("正文内容") });
      expect(calls).toBe(2);
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("PDF 抽取挂起受总期限约束；超时后迟到结果不写缓存或文件", async () => {
    vi.useFakeTimers();
    const root = mkdtempSync(join(tmpdir(), "fetch-deadline-pdf-"));
    const dir = join(root, "downloads");
    try {
      const store = new FetchStore(dir, 60_000, 1024 * 1024);
      const pdfResult = deferred<{ ok: true; text: string; pages: number }>();
      pdfProbe.impl = () => pdfResult.promise;
      let calls = 0;
      const fetchSpy = vi.fn(async () => {
        calls += 1;
        return new Response(Buffer.from("%PDF-1.4\n"), {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        });
      });
      vi.stubGlobal("fetch", fetchSpy);
      const svc = createFetchService(makeServiceDeps(), testLogger, undefined, store);
      const pending = svc.fetch({ url: "http://pdf-deadline.example/file.pdf" });
      await vi.advanceTimersByTimeAsync(0);
      expect(pdfProbe.calls).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      const outcome = await pending;
      expect(outcome).toMatchObject({
        ok: false,
        code: "FETCH_TIMEOUT",
        text: expect.stringContaining("超时"),
      });
      expect(vi.getTimerCount()).toBe(0);

      pdfResult.resolve({ ok: true, text: "迟到正文", pages: 1 });
      await vi.advanceTimersByTimeAsync(0);
      expect(existsSync(dir)).toBe(false);

      pdfProbe.impl = async () => ({ ok: true, text: "新 PDF 正文", pages: 1 });
      const fresh = await svc.fetch({ url: "http://pdf-deadline.example/file.pdf" });
      expect(fresh).toMatchObject({ ok: true, text: expect.stringContaining("新 PDF 正文") });
      expect(calls).toBe(2);
      expect(existsSync(dir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("浏览器渲染超时释放页面、不写缓存，迟到结果不覆盖后续请求", async () => {
    vi.useFakeTimers();
    let gotoCalls = 0;
    let closeCalls = 0;
    let releaseGoto: (() => void) | undefined;
    const discarded: unknown[] = [];
    const started = deferred<void>();
    const makePage = () => ({
      close: async () => {
        closeCalls += 1;
      },
      goto: async () => {
        gotoCalls += 1;
        if (gotoCalls === 1) {
          started.resolve();
          await new Promise<void>((resolve) => {
            releaseGoto = resolve;
          });
        }
      },
      waitForLoadState: async () => {},
      waitForSelector: async () => {},
      evaluate: async () => 100,
      waitForTimeout: async () => {},
      content: async () => gotoCalls === 1
        ? "<html><head><title>迟到</title></head><body><p>迟到正文</p></body></html>"
        : "<html><head><title>新渲染</title></head><body><p>新渲染正文</p></body></html>",
      url: () => "https://rendered.example/",
    });
    const pool = {
      enabled: true,
      acquireSession: async () => ({ page: makePage(), lastActiveAt: Date.now() }),
      acquireRenderSession: async () => ({ page: makePage(), lastActiveAt: Date.now() }),
      discardRenderPage: (page: unknown) => {
        discarded.push(page);
      },
    } as unknown as BrowserPool;
    let calls = 0;
    const fetchSpy = vi.fn(async () => {
      calls += 1;
      return new Response(
        "<html><head><title>SPA</title></head><body><div id='app'></div><script src='/b.js'></script></body></html>",
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    });
    vi.stubGlobal("fetch", fetchSpy);
    const svc = createFetchService(
      makeServiceDeps({ browser: { enabled: true } }),
      testLogger,
      pool,
    );
    const pending = svc.fetch({ url: "http://browser-deadline.example/spa" });
    await started.promise;
    await vi.advanceTimersByTimeAsync(100);
    const outcome = await pending;
    expect(outcome).toMatchObject({
      ok: false,
      code: "FETCH_TIMEOUT",
      text: expect.stringContaining("超时"),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(closeCalls).toBe(1);
    expect(discarded).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    releaseGoto?.();
    await vi.advanceTimersByTimeAsync(0);
    const fresh = await svc.fetch({ url: "http://browser-deadline.example/spa" });
    expect(fresh).toMatchObject({ ok: true, text: expect.stringContaining("新渲染正文") });
    expect(calls).toBe(2);
    expect(gotoCalls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("请求总期限：resolve 对象读取", () => {
  it("第三方对象插件未传 signal 也受总期限约束，挂起返回 OBJECT_TIMEOUT 并中止插件信号", async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    const svc = makePluginService((_address, options) => {
      seenSignal = options.signal;
      return new Promise<never>(() => {});
    });
    const pending = svc.resolve("demo@note=1");
    const probe = pendingProbe(pending);
    await vi.advanceTimersByTimeAsync(99);
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(false);
    expect(probe.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, ref: "demo@note=1", code: "OBJECT_TIMEOUT" });
    expect(result.text).toContain("[OBJECT_TIMEOUT]");
    expect(result.text).toContain("超时");
    expect(seenSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("插件因网关超时而自行抛中止错误仍归类 OBJECT_TIMEOUT；真实调用方取消才是 OBJECT_ABORTED", async () => {
    vi.useFakeTimers();
    const svc = makePluginService((_address, options) =>
      new Promise<never>((_resolve, reject) => {
        options.signal.addEventListener("abort", () => {
          const error = new Error("插件内部中止");
          error.name = "AbortError";
          reject(error);
        }, { once: true });
      }),
    );
    const pending = svc.resolve("demo@note=1");
    await vi.advanceTimersByTimeAsync(100);
    const timedResult = await pending;
    expect(timedResult).toMatchObject({ ok: false, code: "OBJECT_TIMEOUT" });
    expect(timedResult.code).not.toBe("OBJECT_ABORTED");
    expect(vi.getTimerCount()).toBe(0);

    const controller = new AbortController();
    const canceled = svc.resolve("demo@note=2", { signal: controller.signal });
    controller.abort();
    const canceledResult = await canceled;
    expect(canceledResult).toMatchObject({ ok: false, code: "OBJECT_ABORTED" });
    expect(canceledResult.text).toContain("取消");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("web@ 通用抓取网关超时返回 FETCH_TIMEOUT，而非 OBJECT_TIMEOUT / OBJECT_ABORTED", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn((_url: string, init: RequestInit = {}) =>
      hangUntilAbort(init.signal),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const svc = createFetchService(makeServiceDeps(), testLogger);
    const pending = svc.resolve("web@http://web-deadline.example/page");
    const probe = pendingProbe(pending);
    await vi.advanceTimersByTimeAsync(99);
    expect(probe.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result).toMatchObject({
      ok: false,
      ref: "web@http://web-deadline.example/page",
      code: "FETCH_TIMEOUT",
    });
    expect(result.text).toContain("[FETCH_TIMEOUT]");
    expect(result.text).toContain("超时");
    expect(result.code).not.toBe("OBJECT_TIMEOUT");
    expect(result.code).not.toBe("OBJECT_ABORTED");
    expect(vi.getTimerCount()).toBe(0);
  });
});
