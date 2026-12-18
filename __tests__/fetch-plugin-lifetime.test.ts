import { afterEach, describe, expect, it, vi } from "vitest";
import { createFetchProviderRegistry } from "../src/fetch/plugins/registry.js";
import type { FetchProvider, FetchProviderContext, FetchProviderResult } from "../src/fetch/plugins/types.js";
import { directFetch } from "../src/fetch/direct.js";
import { createFetchService } from "../src/fetch/service.js";
import { Logger } from "../src/logger.js";
import { directDeps, fetchServiceDeps, makeSettings } from "./helpers/settings.js";

const dnsLookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));
const logger = new Logger("error");
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function makeProvider(fetch: FetchProvider["fetch"]): FetchProvider {
  return { id: "fake", platform: "fake", name: "fake", displayName: "Fake", capabilities: [{ name: "page" }], match: () => true, fetch };
}
function expectContextAborted(ctx: FetchProviderContext | undefined, expected: boolean): void {
  expect(ctx?.signal?.aborted).toBe(expected);
}
function createSvc(timeoutMs = 5000, provider?: FetchProvider) {
  const deps = fetchServiceDeps(makeSettings({ fetch: { timeout_ms: timeoutMs, max_bytes: 65536, block_private_ips: false } }));
  if (provider) deps.plugins.registry = createFetchProviderRegistry([provider]);
  return createFetchService(deps, logger);
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("抓取插件请求生命周期", () => {
  it("调用方取消中止插件信号并立即返回；预取消不进入插件", async () => {
    let seenCtx: FetchProviderContext | undefined;
    let calls = 0;
    const provider = makeProvider((_url, ctx) => {
      calls += 1;
      seenCtx = ctx;
      return new Promise<FetchProviderResult>(() => {});
    });
    const svc = createSvc(5000, provider);
    const fetchSpy = vi.fn(() => { throw new Error("不应回退通用抓取"); });
    vi.stubGlobal("fetch", fetchSpy);
    const controller = new AbortController();
    const pending = svc.fetch({ url: "https://plugin.example/cancel", signal: controller.signal });
    controller.abort();
    const outcome = await pending;
    expect(outcome).toMatchObject({ ok: false, code: "FETCH_TIMEOUT", text: expect.stringContaining("取消") });
    expect(seenCtx?.signal?.aborted).toBe(true);

    const preOutcome = await svc.fetch({ url: "https://plugin.example/pre", signal: AbortSignal.abort() });
    expect(preOutcome).toMatchObject({ ok: false, code: "FETCH_TIMEOUT", text: expect.stringContaining("取消") });
    expect(calls).toBe(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["调用方信号", true],
    ["无调用方信号", false],
  ])("超时（%s）中止上下文信号、不回退并消费迟到拒绝", async (_label, withCaller) => {
    vi.useFakeTimers();
    let seenCtx: FetchProviderContext | undefined;
    const late = deferred<FetchProviderResult>();
    const provider = makeProvider((_url, ctx) => {
      seenCtx = ctx;
      return late.promise;
    });
    const svc = createSvc(100, provider);
    const fetchSpy = vi.fn(() => { throw new Error("不应回退通用抓取"); });
    vi.stubGlobal("fetch", fetchSpy);
    const caller = withCaller ? new AbortController() : undefined;
    const pending = svc.fetch({
      url: "https://plugin.example/slow",
      ...(caller ? { signal: caller.signal } : {}),
    });
    expectContextAborted(seenCtx, false);
    await vi.advanceTimersByTimeAsync(100);
    const outcome = await pending;
    expect(outcome).toMatchObject({ ok: false, code: "FETCH_TIMEOUT", text: expect.stringContaining("超时") });
    expectContextAborted(seenCtx, true);
    if (caller) expect(caller.signal.aborted).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    late.reject(new Error("迟到拒绝"));
    await Promise.resolve();
  });

  it("通用抓取取消后迟到响应不写回缓存", async () => {
    const firstCall = deferred<void>();
    const firstResponse = deferred<Response>();
    const lateBodyDone = deferred<void>();
    let calls = 0;
    const fetchSpy = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        firstCall.resolve(undefined);
        return firstResponse.promise;
      }
      return new Response("<p>新内容</p>");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const svc = createSvc();
    const controller = new AbortController();
    const pending = svc.fetch({ url: "http://example.test/page", signal: controller.signal });
    await firstCall.promise;
    controller.abort();
    const canceled = await pending;
    expect(canceled).toMatchObject({ ok: false, code: "FETCH_TIMEOUT", text: expect.stringContaining("取消") });

    const body = new ReadableStream<Uint8Array>({ cancel() { lateBodyDone.resolve(undefined); } });
    firstResponse.resolve(new Response(body));
    await lateBodyDone.promise;
    const fresh = await svc.fetch({ url: "http://example.test/page" });
    expect(fresh).toMatchObject({ ok: true, text: expect.stringContaining("新内容") });
    expect(calls).toBe(2);
  });

  it("通用抓取请求头超时丢弃迟到响应并释放 body，迟到拒绝不泄漏", async () => {
    vi.useFakeTimers();
    const first = deferred<Response>();
    let observedSignal: AbortSignal | undefined;
    const fetchSpy = vi.fn((_url: string, init: RequestInit = {}) => {
      observedSignal = init.signal ?? undefined;
      return first.promise;
    });
    vi.stubGlobal("fetch", fetchSpy);
    const deps = directDeps(makeSettings({ fetch: { timeout_ms: 100, max_bytes: 65536, block_private_ips: false } }));
    const pending = directFetch(deps, "http://example.test/slow");
    let settled = false;
    void pending.finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      errorKind: "timeout",
      errorMessage: expect.stringContaining("100ms"),
    });
    expect(observedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const bodyDone = deferred<void>();
    first.resolve(new Response(new ReadableStream<Uint8Array>({
      cancel() { bodyDone.resolve(undefined); },
    })));
    await bodyDone.promise;

    const lateReject = deferred<Response>();
    fetchSpy.mockImplementationOnce(() => lateReject.promise);
    const second = directFetch(deps, "http://example.test/reject");
    await vi.advanceTimersByTimeAsync(100);
    await expect(second).resolves.toMatchObject({ ok: false, errorKind: "timeout" });
    expect(vi.getTimerCount()).toBe(0);
    lateReject.reject(new Error("迟到拒绝"));
    await Promise.resolve();
    await Promise.resolve();
  });

  it("慢 DNS 校验受每跳 timeout_ms 约束，取消后完成校验也不发出请求", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn(() => new Response("<p>不应请求</p>"));
    vi.stubGlobal("fetch", fetchSpy);
    const deps = directDeps(makeSettings({ fetch: { timeout_ms: 100, max_bytes: 65536, block_private_ips: true } }));
    const hangingLookup = deferred<Array<{ address: string; family: number }>>();
    dnsLookup.mockReturnValueOnce(hangingLookup.promise);
    const timed = directFetch(deps, "http://slow.example/page");
    await vi.advanceTimersByTimeAsync(100);
    await expect(timed).resolves.toMatchObject({
      ok: false,
      errorKind: "timeout",
      errorMessage: expect.stringContaining("100ms"),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    hangingLookup.resolve([{ address: "93.184.216.34", family: 4 }]);
    await Promise.resolve();
    expect(fetchSpy).not.toHaveBeenCalled();

    const caller = new AbortController();
    const lateLookup = deferred<Array<{ address: string; family: number }>>();
    dnsLookup.mockReturnValueOnce(lateLookup.promise);
    const canceled = directFetch(deps, "http://slow2.example/page", undefined, { signal: caller.signal });
    caller.abort();
    await expect(canceled).resolves.toMatchObject({
      ok: false,
      errorKind: "timeout",
      errorMessage: "抓取已取消",
    });
    lateLookup.resolve([{ address: "93.184.216.34", family: 4 }]);
    await Promise.resolve();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
