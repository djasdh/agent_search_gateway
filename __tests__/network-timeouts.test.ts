import { afterEach, describe, expect, it, vi } from "vitest";
import { directFetch } from "../src/fetch/direct.js";
import { createFlareSolverrClient } from "../src/fetch/flaresolverr.js";
import { searchSearxng } from "../src/search/searxng.js";
import { deepMerge, directDeps, flareSolverrDeps, makeSettings } from "./helpers/settings.js";
import {
  abortError,
  delayWithSignal,
  hangUntilAbort,
  makeFetchStub,
  responseWithStream,
} from "./helpers/network.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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

function directDepsFor(timeoutMs = 100) {
  return directDeps(
    makeSettings(
      deepMerge(
        { fetch: { timeout_ms: timeoutMs, max_bytes: 65536, max_download_bytes: 65536, block_private_ips: false } },
        {},
      ),
    ),
  );
}

function flareDepsFor(overrides: Record<string, unknown> = {}) {
  return flareSolverrDeps(
    makeSettings(
      deepMerge(
        {
          fetch: { block_private_ips: false },
          flaresolverr: { url: "http://flare.test", timeout_ms: 100, max_concurrent: 1 },
        },
        overrides,
      ),
    ),
  );
}

const OK_FLARE_BODY = JSON.stringify({
  status: "ok",
  solution: { url: "https://target.example/", status: 200, response: "<html><body>ok</body></html>" },
});

describe("SearXNG 超时与故障分类（虚拟时钟）", () => {
  it("响应体在预算内分块返回 → 成功，清理定时器", async () => {
    vi.useFakeTimers();
    const stub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "application/json" },
        chunks: [
          { text: '{"results":[', delayMs: 20 },
          { text: '{"url":"https://a.example","title":"A"}]}', delayMs: 20 },
        ],
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);

    const promise = searchSearxng("http://searx.test", 100, { query: "q" });
    await vi.advanceTimersByTimeAsync(40);
    const result = await promise;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.results[0]?.title).toBe("A");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("响应头挂起 → 在精确超时边界返回 timeout，并中止 signal", async () => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit = {}) => {
        observedSignal = init.signal ?? undefined;
        return hangUntilAbort(init.signal);
      }),
    );

    const promise = searchSearxng("http://searx.test", 100, { query: "q" });
    const probe = pendingProbe(promise);
    await vi.advanceTimersByTimeAsync(99);
    expect(probe.isSettled()).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("timeout");
      expect(result.error.message).toContain("100ms");
    }
    expect(observedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("响应头正常、响应体挂起 → timeout，而不是 invalid_json（回归）", async () => {
    vi.useFakeTimers();
    const stub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "application/json" },
        chunks: [{ text: '{"results":[' }],
        hang: true,
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);

    const promise = searchSearxng("http://searx.test", 100, { query: "q" });
    const probe = pendingProbe(promise);
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("timeout");
    expect(probe.isSettled()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("响应体断流 → network，而不是 invalid_json", async () => {
    vi.useFakeTimers();
    const stub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "application/json" },
        chunks: [{ text: '{"res' }],
        error: { delayMs: 10, error: new TypeError("terminated") },
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);

    const promise = searchSearxng("http://searx.test", 100, { query: "q" });
    await vi.advanceTimersByTimeAsync(10);
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("network");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("完整返回的非法 JSON → invalid_json；HTTP 错误取消响应体；普通异常 → network", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 200 })));
    const bad = await searchSearxng("http://searx.test", 100, { query: "q" });
    expect(!bad.ok && bad.error.kind).toBe("invalid_json");
    expect(vi.getTimerCount()).toBe(0);

    let cancelled = false;
    const stub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        status: 503,
        chunks: [{ text: "oops" }],
        hang: true,
        onCancel: () => {
          cancelled = true;
        },
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);
    const httpErr = await searchSearxng("http://searx.test", 100, { query: "q" });
    expect(!httpErr.ok && httpErr.error.kind).toBe("http");
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("boom");
      }),
    );
    const netErr = await searchSearxng("http://searx.test", 100, { query: "q" });
    expect(!netErr.ok && netErr.error.kind).toBe("network");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Direct Fetch 超时与故障分类（虚拟时钟）", () => {
  it("响应头挂起 → timeout 边界精确；响应体挂起 → timeout", async () => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit = {}) => {
        observedSignal = init.signal ?? undefined;
        return hangUntilAbort(init.signal);
      }),
    );
    const headPromise = directFetch(directDepsFor(100), "http://example.test/");
    const probe = pendingProbe(headPromise);
    await vi.advanceTimersByTimeAsync(99);
    expect(probe.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const headResult = await headPromise;
    expect(headResult.errorKind).toBe("timeout");
    expect(observedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const stub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "text/html" },
        chunks: [{ text: "<html>" }],
        hang: true,
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);
    const bodyPromise = directFetch(directDepsFor(100), "http://example.test/");
    await vi.advanceTimersByTimeAsync(100);
    const bodyResult = await bodyPromise;
    expect(bodyResult.errorKind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("响应体内延迟完成 → 成功；断流/普通异常 → network；清理定时器", async () => {
    vi.useFakeTimers();
    const okStub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "text/html" },
        chunks: [
          { text: "<html><body>", delayMs: 10 },
          { text: "ok</body></html>", delayMs: 10 },
        ],
      }),
    );
    vi.stubGlobal("fetch", okStub.fetch);
    const okPromise = directFetch(directDepsFor(100), "http://example.test/");
    await vi.advanceTimersByTimeAsync(20);
    const ok = await okPromise;
    expect(ok.ok).toBe(true);
    expect(ok.html).toContain("ok");
    expect(vi.getTimerCount()).toBe(0);

    const breakStub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "text/html" },
        chunks: [{ text: "<html>" }],
        error: { delayMs: 10, error: new TypeError("terminated") },
      }),
    );
    vi.stubGlobal("fetch", breakStub.fetch);
    const breakPromise = directFetch(directDepsFor(100), "http://example.test/");
    await vi.advanceTimersByTimeAsync(10);
    const broken = await breakPromise;
    expect(broken.errorKind).toBe("network");
    expect(vi.getTimerCount()).toBe(0);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("boom");
      }),
    );
    const thrown = await directFetch(directDepsFor(100), "http://example.test/");
    expect(thrown.errorKind).toBe("network");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("多跳重定向共享请求总期限：每跳各 60ms 不重置预算，100ms 超时", async () => {
    vi.useFakeTimers();
    const stub = makeFetchStub((url, init) => {
      if (url.endsWith("/start")) {
        return delayWithSignal(
          60,
          () => new Response(null, { status: 302, headers: { Location: "/next" } }),
          init.signal,
        );
      }
      return delayWithSignal(
        60,
        () => new Response("<html><body>hop2</body></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
        init.signal,
      );
    });
    vi.stubGlobal("fetch", stub.fetch);

    const promise = directFetch(directDepsFor(100), "http://example.test/start");
    const probe = pendingProbe(promise);
    await vi.advanceTimersByTimeAsync(60);
    expect(stub.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(39);
    expect(probe.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(result.ok).toBe(false);
    expect(result.errorKind).toBe("timeout");
    expect(result.errorMessage).toContain("100ms");
    expect(probe.isSettled()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("Content-Length 超限预检取消响应体，不等待挂起的 body", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const stub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "application/octet-stream", "Content-Length": "999999" },
        chunks: [{ text: "x" }],
        hang: true,
        onCancel: () => {
          cancelled = true;
        },
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);

    const result = await directFetch(directDepsFor(100), "http://example.test/bin");
    expect(result.errorKind).toBe("too_large");
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("FlareSolverr 超时、并发释放与故障分类（虚拟时钟）", () => {
  it("响应头挂起 → timeout 精确边界；响应体挂起 → timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit = {}) => hangUntilAbort(init.signal)),
    );
    const headClient = createFlareSolverrClient(flareDepsFor());
    const headPromise = headClient.requestGet("https://target.example/");
    const probe = pendingProbe(headPromise);
    await vi.advanceTimersByTimeAsync(99);
    expect(probe.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const head = await headPromise;
    expect(head.ok).toBe(false);
    expect(head.errorKind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);

    const stub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "application/json" },
        chunks: [{ text: '{"status":"ok","solution":' }],
        hang: true,
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);
    const bodyClient = createFlareSolverrClient(flareDepsFor());
    const bodyPromise = bodyClient.requestGet("https://target.example/");
    await vi.advanceTimersByTimeAsync(100);
    const body = await bodyPromise;
    expect(body.ok).toBe(false);
    expect(body.errorKind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("响应体断流 → network；普通异常 → network；HTTP 错误取消响应体", async () => {
    vi.useFakeTimers();
    const stub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "application/json" },
        chunks: [{ text: '{"status":' }],
        error: { delayMs: 10, error: new TypeError("terminated") },
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);
    const client = createFlareSolverrClient(flareDepsFor());
    const promise = client.requestGet("https://target.example/");
    await vi.advanceTimersByTimeAsync(10);
    const broken = await promise;
    expect(broken.ok).toBe(false);
    expect(broken.errorKind).toBe("network");
    expect(vi.getTimerCount()).toBe(0);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("boom");
      }),
    );
    const thrown = await client.requestGet("https://target.example/");
    expect(thrown.errorKind).toBe("network");
    expect(vi.getTimerCount()).toBe(0);

    let cancelled = false;
    const httpStub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        status: 500,
        headers: { "Content-Type": "application/json" },
        chunks: [{ text: "err" }],
        hang: true,
        onCancel: () => {
          cancelled = true;
        },
      }),
    );
    vi.stubGlobal("fetch", httpStub.fetch);
    const httpErr = await client.requestGet("https://target.example/");
    expect(httpErr.errorKind).toBe("http");
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("排队请求释放：首请求超时后第二个请求获得共享信号量槽位，并发始终 ≤ 1", async () => {
    vi.useFakeTimers();
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit = {}) => {
        calls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        const signal = init.signal ?? undefined;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = (): void => {
              active -= 1;
              reject(abortError(signal));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return delayWithSignal(
          30,
          () => {
            active -= 1;
            return new Response(OK_FLARE_BODY, {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
          signal,
        );
      }),
    );

    const client = createFlareSolverrClient(flareDepsFor({ flaresolverr: { max_concurrent: 1 } }));
    const first = client.requestGet("https://target.example/first");
    const second = client.requestGet("https://target.example/second");
    const firstProbe = pendingProbe(first);
    const secondProbe = pendingProbe(second);

    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(firstProbe.isSettled()).toBe(false);
    expect(secondProbe.isSettled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);

    await vi.advanceTimersByTimeAsync(30);
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok).toBe(false);
    expect(a.errorKind).toBe("timeout");
    expect(b.ok).toBe(true);
    expect(maxActive).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
