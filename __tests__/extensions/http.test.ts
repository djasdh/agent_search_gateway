import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FetchSettings } from "../../src/settings/index.js";
import {
  bindHttp,
  HttpRequestError,
  requestBytes,
  withRequestDeadline,
  type PluginHttpOptions,
} from "../../src/extensions/http.js";
import { ErrorCodes } from "../../src/utils/errors.js";
import { refreshDeadline, startDeadline } from "../../src/utils/timeout.js";
import {
  hangUntilAbort,
  makeFetchStub,
  responseWithStream,
} from "../helpers/network.js";
import { deepMerge, makeSettings, type DeepPartial } from "../helpers/settings.js";

const dnsLookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup: dnsLookup }));

const BASE_FETCH = {
  timeout_ms: 1000,
  max_bytes: 1024,
  max_download_bytes: 4096,
  block_private_ips: false,
} as const;

function testSettings(overrides: DeepPartial<FetchSettings> = {}): FetchSettings {
  return makeSettings({ fetch: deepMerge(BASE_FETCH, overrides) }).fetch;
}

function freshSignal(): AbortSignal {
  return new AbortController().signal;
}

async function captureError(promise: Promise<unknown>): Promise<HttpRequestError> {
  try {
    await promise;
  } catch (error) {
    return error as HttpRequestError;
  }
  throw new Error("预期请求失败");
}

function redirectBody(location: string, status = 302, onCancel?: () => void): Response {
  return responseWithStream(undefined, {
    status,
    headers: { Location: location },
    chunks: [{ text: "redirect-body" }],
    hang: true,
    ...(onCancel ? { onCancel } : {}),
  });
}

function headersOf(init: RequestInit): Headers {
  return new Headers(init.headers);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  dnsLookup.mockReset();
});

describe("ctx.http 基础响应", () => {
  it("发送指定方法与请求体，构造原生 Response 并忽略额外 RequestInit 字段", async () => {
    const stub = makeFetchStub(() =>
      new Response("created", {
        status: 201,
        statusText: "Created",
        headers: { "X-Trace": "abc" },
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());
    const options = {
      method: "post",
      headers: { "Content-Type": "application/json", "X-Custom": "1" },
      body: '{"ok":true}',
      redirect: "follow",
      credentials: "include",
      mode: "cors",
    } as PluginHttpOptions;
    const response = await http.request("https://example.test/path?q=1", options);

    expect(stub.calls).toHaveLength(1);
    const call = stub.calls[0]!;
    expect(call.url).toBe("https://example.test/path?q=1");
    expect(call.init.method).toBe("POST");
    expect(call.init.body).toBe('{"ok":true}');
    expect(call.init.redirect).toBe("manual");
    expect(call.init).not.toHaveProperty("credentials");
    expect(call.init).not.toHaveProperty("mode");
    expect(headersOf(call.init).get("x-custom")).toBe("1");

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(201);
    expect(response.statusText).toBe("Created");
    expect(response.ok).toBe(true);
    expect(response.url).toBe("https://example.test/path?q=1");
    expect(response.redirected).toBe(false);
    expect(response.headers.get("x-trace")).toBe("abc");
    expect(await response.text()).toBe("created");
  });

  it("bindHttp 在每次 request 时解析 ServiceSignal 函数并刷新期限", async () => {
    const stub = makeFetchStub(() => new Response("ok"));
    vi.stubGlobal("fetch", stub.fetch);
    const first = new AbortController();
    const second = new AbortController();
    let active = first.signal;
    let resolutions = 0;
    const http = bindHttp(testSettings(), () => {
      resolutions += 1;
      return active;
    });

    const response = await http.request("https://example.test/first");
    expect(await response.text()).toBe("ok");
    expect(resolutions).toBe(1);

    second.abort();
    active = second.signal;
    const error = await captureError(http.request("https://example.test/second"));
    expect(error.name).toBe("AbortError");
    expect(resolutions).toBe(2);
    expect(stub.calls).toHaveLength(1);
  });

  it("保留非 2xx、HEAD 与 204 响应语义", async () => {
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/missing")) {
        return new Response("not here", { status: 404, statusText: "Not Found" });
      }
      if (url.endsWith("/no-content")) return new Response(null, { status: 204 });
      return new Response("ignored-for-head", { status: 200 });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());

    const missing = await http.request("https://example.test/missing");
    expect(missing.status).toBe(404);
    expect(missing.ok).toBe(false);
    expect(await missing.text()).toBe("not here");

    const noContent = await http.request("https://example.test/no-content");
    expect(noContent.status).toBe(204);
    expect(noContent.body).toBeNull();

    const head = await http.request("https://example.test/resource", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(stub.calls[2]!.init.method).toBe("HEAD");
  });
});

describe("手动重定向与安全校验", () => {
  it("最多跟随 5 次并取消每次中间响应体，第 6 次重定向报错", async () => {
    const cancels: number[] = [];
    let calls = 0;
    const stub = makeFetchStub(() => {
      calls += 1;
      if (calls <= 5) {
        return redirectBody(`/hop-${calls}`, 302, () => cancels.push(calls));
      }
      return new Response("done", { status: 200 });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());
    const response = await http.request("https://example.test/hop-0");

    expect(await response.text()).toBe("done");
    expect(response.url).toBe("https://example.test/hop-5");
    expect(response.redirected).toBe(true);
    expect(cancels).toEqual([1, 2, 3, 4, 5]);

    calls = 0;
    const cancelLimit: number[] = [];
    const looping = makeFetchStub(() => {
      calls += 1;
      return redirectBody("/next", 302, () => cancelLimit.push(calls));
    });
    vi.stubGlobal("fetch", looping.fetch);
    const error = await captureError(http.request("https://example.test/loop"));
    expect(error.code).toBe(ErrorCodes.FETCH_HTTP_STATUS);
    expect(looping.calls).toHaveLength(6);
    expect(cancelLimit).toHaveLength(6);
  });

  it("303/301/302 将 POST 改为 GET 并丢弃请求体与实体头", async () => {
    const stub = makeFetchStub((_url, init) => {
      if (init.method === "POST") return redirectBody("/final", 303);
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());
    const response = await http.request("https://example.test/start", {
      method: "POST",
      headers: { Authorization: "Bearer same-origin", "Content-Type": "text/plain" },
      body: "payload",
    });

    expect(await response.text()).toBe("ok");
    expect(stub.calls).toHaveLength(2);
    const second = stub.calls[1]!.init;
    expect(second.method).toBe("GET");
    expect(second.body).toBeUndefined();
    const secondHeaders = headersOf(second);
    expect(secondHeaders.get("content-type")).toBeNull();
    expect(secondHeaders.get("authorization")).toBe("Bearer same-origin");
  });

  it("307 同源保留方法与请求体，303 对 HEAD 保持 HEAD", async () => {
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/start")) return redirectBody("/final", 307);
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());
    await http.request("https://example.test/start", { method: "POST", body: "keep-body" });
    expect(stub.calls[1]!.init.method).toBe("POST");
    expect(stub.calls[1]!.init.body).toBe("keep-body");

    const headStub = makeFetchStub((url) => {
      if (url.endsWith("/head")) return redirectBody("/head-final", 303);
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", headStub.fetch);
    const head = await http.request("https://example.test/head", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(headStub.calls[1]!.init.method).toBe("HEAD");
    expect(headStub.calls[1]!.init.body).toBeUndefined();
  });

  it("同源 307 不重放已消费的流式请求体，并取消重定向响应体", async () => {
    let canceled = false;
    const stub = makeFetchStub(() => redirectBody("/final", 307, () => { canceled = true; }));
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("once"));
        controller.close();
      },
    });
    const error = await captureError(
      http.request("https://example.test/start", { method: "POST", body }),
    );
    expect(error.code).toBe(ErrorCodes.FETCH_NETWORK);
    expect(error.message).toContain("重放");
    expect(stub.calls).toHaveLength(1);
    expect(canceled).toBe(true);
  });

  it("跨域重定向仅透传安全协商头，丢弃敏感头、实体头与请求体", async () => {
    const stub = makeFetchStub((url) => {
      if (url.startsWith("https://a.test/")) return redirectBody("https://b.test/next", 307);
      return new Response("cross-ok", { status: 200 });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());
    const response = await http.request("https://a.test/start", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Accept-Language": "zh-CN",
        "User-Agent": "CrossAgent/1",
        "Cache-Control": "no-cache",
        Authorization: "Bearer secret",
        Cookie: "sid=secret",
        "X-Api-Key": "secret",
        Authentication: "auth-secret",
        "X-Session": "session-secret",
        Referer: "https://a.test/private",
        "X-Custom": "drop",
        "Content-Type": "application/json",
      },
      body: "cross-body",
    });

    expect(await response.text()).toBe("cross-ok");
    expect(response.redirected).toBe(true);
    expect(stub.calls).toHaveLength(2);
    const second = stub.calls[1]!.init;
    const headers = headersOf(second);
    expect(second.method).toBe("POST");
    expect(second.body).toBeUndefined();
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("accept-language")).toBe("zh-CN");
    expect(headers.get("user-agent")).toBe("CrossAgent/1");
    expect(headers.get("cache-control")).toBe("no-cache");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("x-api-key")).toBeNull();
    expect(headers.get("authentication")).toBeNull();
    expect(headers.get("x-session")).toBeNull();
    expect(headers.get("referer")).toBeNull();
    expect(headers.get("x-custom")).toBeNull();
    expect(headers.get("content-type")).toBeNull();
  });

  it("逐跳拒绝非 http、凭据与内网重定向，且不泄漏路径凭据", async () => {
    dnsLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/protocol")) return redirectBody("file:///etc/secret-file");
      if (url.endsWith("/cred")) return redirectBody("https://u:pw-secret@public.test/private?token=t");
      return redirectBody("http://localhost/private?token=x");
    });
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings({ block_private_ips: true }), freshSignal());

    const protocolError = await captureError(http.request("https://public.test/protocol"));
    expect(protocolError.code).toBe(ErrorCodes.FETCH_INVALID_URL);
    expect(protocolError.message).not.toContain("secret-file");

    const credError = await captureError(http.request("https://public.test/cred"));
    expect(credError.code).toBe(ErrorCodes.FETCH_INVALID_URL);
    expect(credError.message).not.toContain("pw-secret");
    expect(credError.message).not.toContain("private");

    const ssrfError = await captureError(http.request("https://public.test/ssrf"));
    expect(ssrfError.code).toBe(ErrorCodes.FETCH_BLOCKED);
    expect(ssrfError.message).not.toContain("private");
    expect(stub.calls).toHaveLength(3);
  });

  it("初始 URL 的凭据与协议错误脱敏且不发起请求", async () => {
    const stub = makeFetchStub(() => new Response("unexpected"));
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());

    const credError = await captureError(
      http.request("https://user:pw-secret@example.test/private?token=abc"),
    );
    expect(credError.code).toBe(ErrorCodes.FETCH_INVALID_URL);
    expect(credError.message).not.toContain("pw-secret");
    expect(credError.message).not.toContain("private");
    expect(credError.message).not.toContain("token");

    const protocolError = await captureError(http.request("file:///etc/passwd"));
    expect(protocolError.code).toBe(ErrorCodes.FETCH_INVALID_URL);
    expect(protocolError.message).not.toContain("/etc/passwd");
    expect(stub.calls).toHaveLength(0);
  });

  it("拒绝 Host 等危险请求头且不回显请求头值", async () => {
    const stub = makeFetchStub(() => new Response("unexpected"));
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());
    const cases: Array<[string, string]> = [
      ["Host", "evil.test"],
      ["Content-Length", "123"],
      ["Connection", "keep-alive"],
      ["Transfer-Encoding", "chunked"],
      ["Proxy-Authorization", "Basic secret-value"],
    ];
    for (const [name, value] of cases) {
      const error = await captureError(
        http.request("https://example.test/", { headers: { [name]: value } }),
      );
      expect(error.code).toBe("HTTP_INVALID_HEADER");
      expect(error.message).not.toContain(value);
    }
    expect(stub.calls).toHaveLength(0);
  });
});

describe("响应体上限与期限控制", () => {
  it("按 max_bytes 有界读取：恰好上限成功，超限拒绝并取消响应流", async () => {
    let canceled = false;
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/exact")) {
        return responseWithStream(undefined, {
          chunks: [{ text: "12345" }, { text: "67890" }],
          headers: { "Content-Type": "text/plain" },
        });
      }
      return responseWithStream(undefined, {
        chunks: [{ text: "too-large-body" }],
        headers: { "Content-Type": "text/plain" },
        hang: true,
        onCancel: () => {
          canceled = true;
        },
      });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings({ max_bytes: 10 }), freshSignal());

    const exact = await http.request("https://example.test/exact");
    expect(await exact.text()).toBe("1234567890");

    const error = await captureError(http.request("https://example.test/big"));
    expect(error.code).toBe(ErrorCodes.FETCH_TOO_LARGE);
    expect(canceled).toBe(true);
  });

  it("Content-Length 预检超限立即拒绝并取消响应体", async () => {
    let canceled = false;
    const stub = makeFetchStub(() =>
      responseWithStream(undefined, {
        headers: { "Content-Length": "9999", "Content-Type": "text/plain" },
        chunks: [{ text: "x" }],
        hang: true,
        onCancel: () => {
          canceled = true;
        },
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings({ max_bytes: 10 }), freshSignal());
    const error = await captureError(http.request("https://example.test/big"));
    expect(error.code).toBe(ErrorCodes.FETCH_TOO_LARGE);
    expect(canceled).toBe(true);
  });

  it("虚拟时钟下请求头挂起超时，保留 TimeoutError 并清理计时器", async () => {
    vi.useFakeTimers();
    const stub = makeFetchStub((_url, init) => hangUntilAbort(init.signal));
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings({ timeout_ms: 100 }), freshSignal());
    const pending = captureError(http.request("https://example.test/slow"));

    await vi.advanceTimersByTimeAsync(100);
    const error = await pending;
    expect(error).toBeInstanceOf(HttpRequestError);
    expect(error.name).toBe("TimeoutError");
    expect(error.code).toBe(ErrorCodes.FETCH_TIMEOUT);
    expect(error.message).toContain("超时");
    expect(stub.calls[0]!.init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("响应体读取挂起时超时并取消 reader", async () => {
    vi.useFakeTimers();
    let canceled = false;
    const response = responseWithStream(undefined, {
      headers: { "Content-Type": "text/plain" },
      chunks: [{ text: "partial" }],
      hang: true,
      onCancel: () => { canceled = true; },
    });
    const stub = makeFetchStub(() => response);
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings({ timeout_ms: 100 }), freshSignal());
    const pending = captureError(http.request("https://example.test/slow-body"));

    await vi.advanceTimersByTimeAsync(100);
    const error = await pending;
    expect(error.name).toBe("TimeoutError");
    expect(canceled).toBe(true);
    expect(response.body?.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时后迟到的响应体会被取消", async () => {
    vi.useFakeTimers();
    let resolveResponse: ((res: Response) => void) | undefined;
    let lateCanceled = false;
    const stub = makeFetchStub(
      () => new Promise<Response>((resolve) => {
        resolveResponse = resolve;
      }),
    );
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings({ timeout_ms: 50 }), freshSignal());
    const pending = captureError(http.request("https://example.test/late"));

    await vi.advanceTimersByTimeAsync(50);
    expect((await pending).name).toBe("TimeoutError");
    resolveResponse!(
      responseWithStream(undefined, {
        chunks: [{ text: "late-body" }],
        hang: true,
        onCancel: () => {
          lateCanceled = true;
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(lateCanceled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时参数非法时拒绝，超过 settings 上限时按上限截断", async () => {
    vi.useFakeTimers();
    const stub = makeFetchStub((_url, init) => hangUntilAbort(init.signal));
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings({ timeout_ms: 100 }), freshSignal());
    const invalidValues = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10" as unknown as number];
    for (const timeoutMs of invalidValues) {
      const error = await captureError(
        http.request("https://example.test/invalid", { timeoutMs }),
      );
      expect(error.code).toBe("HTTP_INVALID_OPTIONS");
    }
    expect(stub.calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    const pending = captureError(
      http.request("https://example.test/capped", { timeoutMs: 10_000 }),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect((await pending).name).toBe("TimeoutError");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("合并调用方与请求信号，取消时抛 AbortError 并取消迟到响应体", async () => {
    const stub = makeFetchStub(() => new Response("unexpected"));
    vi.stubGlobal("fetch", stub.fetch);
    const preAborted = new AbortController();
    preAborted.abort();
    const http = bindHttp(testSettings(), freshSignal());
    const preError = await captureError(
      http.request("https://example.test/pre", { signal: preAborted.signal }),
    );
    expect(preError.name).toBe("AbortError");
    expect(stub.calls).toHaveLength(0);

    let resolveResponse: ((res: Response) => void) | undefined;
    let canceled = false;
    const pendingStub = makeFetchStub(
      () => new Promise<Response>((resolve) => {
        resolveResponse = resolve;
      }),
    );
    vi.stubGlobal("fetch", pendingStub.fetch);
    const controller = new AbortController();
    const request = captureError(
      http.request("https://example.test/abort", { signal: controller.signal }),
    );
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    const abortError = await request;
    expect(abortError.name).toBe("AbortError");
    expect(abortError.code).toBe(ErrorCodes.FETCH_TIMEOUT);
    resolveResponse!(
      responseWithStream(undefined, {
        chunks: [{ text: "late" }],
        hang: true,
        onCancel: () => {
          canceled = true;
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(canceled).toBe(true);
  });

  it("子期限在微任务执行 run 前刷新父期限，父期限惰性到期则不执行 run", async () => {
    vi.useFakeTimers();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const parent = startDeadline(100);
    let ran = false;
    const pending = withRequestDeadline(
      testSettings({ timeout_ms: 500 }),
      parent.signal,
      undefined,
      async () => {
        ran = true;
        return "ok";
      },
    );
    now.mockReturnValue(150);
    const error = await captureError(pending);
    expect(ran).toBe(false);
    expect(error.name).toBe("AbortError");
    expect(parent.timedOut()).toBe(true);
    parent.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("子期限惰性刷新父期限并联动中止", async () => {
    vi.useFakeTimers();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const parent = startDeadline(100);
    const probe = withRequestDeadline(testSettings({ timeout_ms: 500 }), parent.signal, undefined, async (deadline) => {
      now.mockReturnValue(150);
      refreshDeadline(deadline.signal);
      return "late";
    });
    const probeError = await captureError(probe);
    expect(probeError.name).toBe("AbortError");
    expect(parent.timedOut()).toBe(true);
    parent.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("出站响应返回时刷新父期限，惰性到期取消响应体且不再跳转", async () => {
    vi.useFakeTimers();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const parent = startDeadline(100);
    let canceled = false;
    const stub = makeFetchStub(() => {
      now.mockReturnValue(150);
      return redirectBody("/next", 302, () => {
        canceled = true;
      });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings({ timeout_ms: 500 }), parent.signal);
    const error = await captureError(http.request("https://example.test/start"));
    expect(error.name).toBe("AbortError");
    expect(stub.calls).toHaveLength(1);
    expect(canceled).toBe(true);
    expect(parent.timedOut()).toBe(true);
    parent.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("响应体逐块读取前刷新父期限，惰性到期后停止读取并取消流", async () => {
    vi.useFakeTimers();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const parent = startDeadline(100);
    const encoder = new TextEncoder();
    let canceled = false;
    let firstRead = true;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (firstRead) {
          firstRead = false;
          controller.enqueue(encoder.encode("first"));
          return;
        }
        now.mockReturnValue(150);
        controller.enqueue(encoder.encode("second"));
      },
      cancel() {
        canceled = true;
      },
    });
    const stub = makeFetchStub(() => new Response(stream, { status: 200 }));
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings({ timeout_ms: 500 }), parent.signal);
    const error = await captureError(http.request("https://example.test/stream"));
    expect(error.name).toBe("AbortError");
    expect(canceled).toBe(true);
    expect(parent.timedOut()).toBe(true);
    parent.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("错误脱敏与 requestBytes", () => {
  it("网络异常脱敏且不透传任意上游 code，仅保留可信白名单与中止/超时名", async () => {
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/net")) {
        const error = Object.assign(new Error("https://u:pw@x/private?token=1"), {
          code: "AUTH_SECRET_TOKEN",
        });
        return Promise.reject(error);
      }
      if (url.endsWith("/abort")) {
        const error = Object.assign(new Error("secret /path"), {
          name: "AbortError",
          code: "E_ABORT",
        });
        return Promise.reject(error);
      }
      if (url.endsWith("/trusted")) {
        const error = Object.assign(new Error("secret /path"), {
          code: ErrorCodes.FETCH_TOO_LARGE,
        });
        return Promise.reject(error);
      }
      return Promise.reject(new Error("secret /path"));
    });
    vi.stubGlobal("fetch", stub.fetch);
    const http = bindHttp(testSettings(), freshSignal());

    const netError = await captureError(http.request("https://example.test/net"));
    expect(netError.code).toBe(ErrorCodes.FETCH_NETWORK);
    expect(netError.code).not.toContain("AUTH_SECRET");
    expect(netError.message).toBe("网络请求失败");
    expect(netError.message).not.toContain("pw");
    expect(netError.message).not.toContain("private");

    const abortError = await captureError(http.request("https://example.test/abort"));
    expect(abortError.name).toBe("AbortError");
    expect(abortError.code).toBe(ErrorCodes.FETCH_TIMEOUT);
    expect(abortError.code).not.toBe("E_ABORT");
    expect(abortError.message).toBe("请求已取消");

    const trustedError = await captureError(http.request("https://example.test/trusted"));
    expect(trustedError.code).toBe(ErrorCodes.FETCH_TOO_LARGE);
    expect(trustedError.message).toBe("网络请求失败");

    const plainError = await captureError(http.request("https://example.test/plain"));
    expect(plainError.code).toBe(ErrorCodes.FETCH_NETWORK);
    expect(plainError.message).not.toContain("secret");
  });

  it("requestBytes 返回字节、最终地址、非 2xx 与重定向元数据", async () => {
    let canceled = false;
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/start")) return redirectBody("/final", 302, () => { canceled = true; });
      return new Response("missing-bytes", {
        status: 404,
        statusText: "Not Found",
        headers: { "X-Result": "yes" },
      });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const settings = testSettings();
    const result = await withRequestDeadline(settings, freshSignal(), {}, (deadline) =>
      requestBytes(settings, "https://example.test/start", {}, deadline, 100),
    );
    expect(result.bytes.toString("utf8")).toBe("missing-bytes");
    expect(result.url).toBe("https://example.test/final");
    expect(result.status).toBe(404);
    expect(result.statusText).toBe("Not Found");
    expect(result.headers.get("x-result")).toBe("yes");
    expect(result.redirected).toBe(true);
    expect(canceled).toBe(true);
  });

  it("requestBytes 超限取消流且 HEAD 返回空字节", async () => {
    let canceled = false;
    const stub = makeFetchStub((url) => {
      if (url.endsWith("/head")) return new Response("ignored", { status: 200 });
      return responseWithStream(undefined, {
        chunks: [{ text: "0123456789" }],
        hang: true,
        onCancel: () => {
          canceled = true;
        },
      });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const settings = testSettings();
    const head = await withRequestDeadline(settings, freshSignal(), {}, (deadline) =>
      requestBytes(settings, "https://example.test/head", { method: "HEAD" }, deadline, 5),
    );
    expect(head.bytes.length).toBe(0);
    expect(head.status).toBe(200);

    const error = await captureError(
      withRequestDeadline(settings, freshSignal(), {}, (deadline) =>
        requestBytes(settings, "https://example.test/big", {}, deadline, 5),
      ),
    );
    expect(error.code).toBe(ErrorCodes.FETCH_TOO_LARGE);
    expect(canceled).toBe(true);
  });
});

let server: ReturnType<typeof createServer>;
let base = "";

function echoHandler(req: IncomingMessage, res: ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      method: req.method ?? "",
      body: Buffer.concat(chunks).toString("utf8"),
      authorization: req.headers.authorization ?? null,
      cookie: req.headers.cookie ?? null,
      accept: req.headers.accept ?? null,
      contentType: req.headers["content-type"] ?? null,
    }));
  });
}

const LOOPBACK_ROUTES: Record<string, (req: IncomingMessage, res: ServerResponse) => void> = {
  "/hello": (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "X-Mode": "ok" });
    res.end("你好");
  },
  "/redirect": (_req, res) => {
    res.writeHead(302, { Location: "/hello" });
    res.end("middle");
  },
  "/missing": (_req, res) => {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("nope");
  },
  "/no-content": (_req, res) => {
    res.writeHead(204);
    res.end();
  },
  "/redirect-307": (_req, res) => {
    res.writeHead(307, { Location: "/echo" });
    res.end("moving");
  },
  "/redirect-to": (req, res) => {
    const to = new URL(req.url ?? "/", "http://localhost").searchParams.get("to") ?? "/echo";
    res.writeHead(307, { Location: to });
    res.end("cross-moving");
  },
  "/echo": echoHandler,
};

function handleLoopback(req: IncomingMessage, res: ServerResponse): void {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  const route = LOOPBACK_ROUTES[pathname];
  if (route) route(req, res);
  else {
    res.writeHead(404);
    res.end();
  }
}

beforeAll(async () => {
  server = createServer(handleLoopback);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

describe("真实回环", () => {
  it("通过 bindHttp 访问真实 HTTP 服务并保留重定向、HEAD 与 204 语义", async () => {
    const settings = testSettings({ timeout_ms: 5000, max_bytes: 4096 });
    const http = bindHttp(settings, freshSignal());

    const hello = await http.request(`${base}/hello`);
    expect(hello.status).toBe(200);
    expect(hello.url).toBe(`${base}/hello`);
    expect(hello.redirected).toBe(false);
    expect(hello.headers.get("x-mode")).toBe("ok");
    expect(await hello.text()).toBe("你好");

    const redirect = await http.request(`${base}/redirect`);
    expect(redirect.status).toBe(200);
    expect(redirect.url).toBe(`${base}/hello`);
    expect(redirect.redirected).toBe(true);
    expect(await redirect.text()).toBe("你好");

    const missing = await http.request(`${base}/missing`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("nope");

    const head = await http.request(`${base}/hello`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();

    const noContent = await http.request(`${base}/no-content`);
    expect(noContent.status).toBe(204);
    expect(noContent.body).toBeNull();
  });

  it("真实 Node fetch 下同源 307 保留 POST 方法与请求体", async () => {
    const settings = testSettings({ timeout_ms: 5000, max_bytes: 4096 });
    const http = bindHttp(settings, freshSignal());
    const response = await http.request(`${base}/redirect-307`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "keep-real-body",
    });
    expect(response.redirected).toBe(true);
    expect(response.url).toBe(`${base}/echo`);
    expect(await response.json()).toMatchObject({
      method: "POST",
      body: "keep-real-body",
    });
  });

  it("真实 Node fetch 下跨域 307 保留 POST 方法但去除凭据、自定义头与请求体", async () => {
    const other = createServer(echoHandler);
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    try {
      const settings = testSettings({ timeout_ms: 5000, max_bytes: 4096 });
      const http = bindHttp(settings, freshSignal());
      const target = `${otherBase}/echo`;
      const response = await http.request(
        `${base}/redirect-to?to=${encodeURIComponent(target)}`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            Authorization: "Bearer real-secret",
            Cookie: "sid=real-secret",
            "X-Custom": "drop-me",
            "Content-Type": "text/plain",
          },
          body: "cross-real-body",
        },
      );
      expect(response.redirected).toBe(true);
      expect(response.url).toBe(target);
      expect(await response.json()).toEqual({
        method: "POST",
        body: "",
        authorization: null,
        cookie: null,
        accept: "application/json",
        contentType: null,
      });
    } finally {
      await new Promise<void>((resolve) => {
        other.close(() => resolve());
        other.closeAllConnections();
      });
    }
  });

  it("通过 requestBytes 下载真实回环响应字节", async () => {
    const settings = testSettings({ timeout_ms: 5000, max_bytes: 4096 });
    const result = await withRequestDeadline(settings, freshSignal(), {}, (deadline) =>
      requestBytes(settings, `${base}/redirect`, {}, deadline, 4096),
    );
    expect(result.status).toBe(200);
    expect(result.url).toBe(`${base}/hello`);
    expect(result.redirected).toBe(true);
    expect(result.bytes.toString("utf8")).toBe("你好");
  });
});
