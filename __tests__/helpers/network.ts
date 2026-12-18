/** 虚拟时钟 / 网络故障测试工具：可中止的延迟、挂起与可断流 Response。 */

export function abortError(signal?: AbortSignal | null): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

export function delayWithSignal<T>(
  ms: number,
  produce: () => T | Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      Promise.resolve()
        .then(produce)
        .then(resolve, reject);
    }, ms);
  });
}

export function hangUntilAbort(signal?: AbortSignal | null): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    signal?.addEventListener("abort", () => reject(abortError(signal)), { once: true });
  });
}

export interface StreamChunk {
  text: string;
  delayMs?: number;
}

export interface StreamResponseOptions {
  status?: number;
  headers?: Record<string, string>;
  chunks?: StreamChunk[];
  closeDelayMs?: number;
  /** 发送完 chunks 后不关闭，保持挂起直到 abort / cancel。 */
  hang?: boolean;
  /** 在 chunks 之后（可再延迟）让响应体断流报错。 */
  error?: { delayMs?: number; error?: Error };
  onCancel?: (reason: unknown) => void;
}

/** 构造与 AbortSignal 联动的 Response：超时会中断响应体读取，断流/取消可观测。 */
export function responseWithStream(
  signal: AbortSignal | null | undefined,
  options: StreamResponseOptions = {},
): Response {
  const encoder = new TextEncoder();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let done = false;

  const cleanup = (): void => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    signal?.removeEventListener("abort", onAbort);
  };
  const finishError = (err: Error): void => {
    if (done) return;
    done = true;
    cleanup();
    controller.error(err);
  };
  const finishClose = (): void => {
    if (done) return;
    done = true;
    cleanup();
    controller.close();
  };
  const onAbort = (): void => finishError(abortError(signal));
  const schedule = (ms: number, fn: () => void): void => {
    if (ms <= 0) {
      fn();
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };

  const enqueueChunk = (c: ReadableStreamDefaultController<Uint8Array>, text: string): void => {
    if (done) return;
    try {
      c.enqueue(encoder.encode(text));
    } catch {
      /* 流已关闭或出错 */
    }
  };
  const scheduleChunks = (c: ReadableStreamDefaultController<Uint8Array>): number => {
    let elapsed = 0;
    for (const chunk of options.chunks ?? []) {
      elapsed += chunk.delayMs ?? 0;
      schedule(elapsed, () => enqueueChunk(c, chunk.text));
    }
    return elapsed;
  };
  const scheduleCompletion = (elapsed: number): void => {
    if (options.hang) return;
    if (options.error) {
      const err = options.error;
      schedule(elapsed + (err.delayMs ?? 0), () =>
        finishError(err.error ?? new TypeError("terminated")),
      );
      return;
    }
    schedule(elapsed + (options.closeDelayMs ?? 0), finishClose);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      scheduleCompletion(scheduleChunks(c));
    },
    cancel(reason) {
      done = true;
      cleanup();
      options.onCancel?.(reason);
    },
  });

  return new Response(stream, {
    status: options.status ?? 200,
    headers: options.headers,
  });
}

export interface FetchCall {
  url: string;
  init: RequestInit;
}

/** 构造可记录调用的 fetch 模拟函数（由测试自行 vi.stubGlobal）。 */
export function makeFetchStub(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): { fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetch = async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return await handler(url, init);
  };
  return { fetch, calls };
}

/** 搜索上游网络故障夹具：与 SearchService 虚拟时钟测试共用的响应模式与延迟。 */
const SEARCH_JSON_HEADERS = { "Content-Type": "application/json" };

export type SearxngFaultMode =
  | "ok"
  | "empty"
  | "http500"
  | "timeout"
  | "body_hang"
  | "network"
  | "invalid_json"
  | "cancelled";

export type DeepseekFaultMode =
  | "ok"
  | "empty"
  | "api"
  | "auth"
  | "timeout"
  | "body_hang"
  | "network"
  | "invalid"
  | "cancelled";

/** 默认配置下的响应/超时边界延迟（ms）：SearXNG 超时 20ms，DeepSeek 超时 15ms。 */
export const SEARXNG_FAULT_DELAY: Record<SearxngFaultMode, number> = {
  ok: 5,
  empty: 4,
  http500: 3,
  timeout: 20,
  body_hang: 20,
  network: 3,
  invalid_json: 3,
  cancelled: 2,
};

export const DEEPSEEK_FAULT_DELAY: Record<DeepseekFaultMode, number> = {
  ok: 5,
  empty: 4,
  api: 3,
  auth: 3,
  timeout: 15,
  body_hang: 15,
  network: 3,
  invalid: 3,
  cancelled: 2,
};

export interface SearxngFaultOptions {
  /** HTTP 错误响应体被消费方取消时回调（验证取消路径）。 */
  onBodyCancel?: () => void;
}

type SearxngFaultHandler = (
  query: string,
  signal: AbortSignal | null,
  options: SearxngFaultOptions,
) => Response | Promise<Response>;

const SEARXNG_FAULT_HANDLERS: Record<SearxngFaultMode, SearxngFaultHandler> = {
  ok: (query, signal) =>
    delayWithSignal(
      SEARXNG_FAULT_DELAY.ok,
      () =>
        new Response(
          JSON.stringify({
            results: [
              {
                url: `https://searx.example/${query}`,
                title: `SearxngHit:${query}`,
                content: "searx content",
                engine: "mock",
                score: 0.9,
              },
            ],
          }),
          { status: 200, headers: SEARCH_JSON_HEADERS },
        ),
      signal,
    ),
  empty: (_query, signal) =>
    delayWithSignal(
      SEARXNG_FAULT_DELAY.empty,
      () =>
        new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: SEARCH_JSON_HEADERS,
        }),
      signal,
    ),
  http500: (_query, signal, options) =>
    delayWithSignal(
      SEARXNG_FAULT_DELAY.http500,
      () =>
        responseWithStream(signal, {
          status: 500,
          headers: SEARCH_JSON_HEADERS,
          chunks: [{ text: "searxng failure" }],
          hang: true,
          onCancel: () => options.onBodyCancel?.(),
        }),
      signal,
    ),
  timeout: (_query, signal) => hangUntilAbort(signal),
  body_hang: (_query, signal) =>
    Promise.resolve(
      responseWithStream(signal, {
        headers: SEARCH_JSON_HEADERS,
        chunks: [{ text: '{"results":[' }],
        hang: true,
      }),
    ),
  network: (_query, signal) =>
    delayWithSignal(
      SEARXNG_FAULT_DELAY.network,
      () => {
        throw new Error("searxng network down");
      },
      signal,
    ),
  invalid_json: (_query, signal) =>
    delayWithSignal(
      SEARXNG_FAULT_DELAY.invalid_json,
      () =>
        new Response("<not-json>", {
          status: 200,
          headers: SEARCH_JSON_HEADERS,
        }),
      signal,
    ),
  cancelled: (_query, signal) =>
    delayWithSignal(
      SEARXNG_FAULT_DELAY.cancelled,
      () => {
        const err = new Error("searxng request cancelled");
        err.name = "AbortError";
        throw err;
      },
      signal,
    ),
};

export function buildSearxngFaultResponse(
  mode: SearxngFaultMode,
  query: string,
  signal: AbortSignal | null,
  options: SearxngFaultOptions = {},
): Response | Promise<Response> {
  return SEARXNG_FAULT_HANDLERS[mode](query, signal, options);
}

type DeepseekFaultHandler = (
  query: string,
  signal: AbortSignal | null,
) => Response | Promise<Response>;

const DEEPSEEK_FAULT_HANDLERS: Record<DeepseekFaultMode, DeepseekFaultHandler> = {
  ok: (query, signal) =>
    delayWithSignal(
      DEEPSEEK_FAULT_DELAY.ok,
      () =>
        new Response(
          JSON.stringify({
            results: [
              {
                url: `https://deep.example/${query}`,
                title: `DeepHit:${query}`,
                summary: "deep content",
                rerank_score: 2.4,
              },
            ],
          }),
          { status: 200, headers: SEARCH_JSON_HEADERS },
        ),
      signal,
    ),
  empty: (_query, signal) =>
    delayWithSignal(
      DEEPSEEK_FAULT_DELAY.empty,
      () =>
        new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: SEARCH_JSON_HEADERS,
        }),
      signal,
    ),
  api: (_query, signal) =>
    delayWithSignal(
      DEEPSEEK_FAULT_DELAY.api,
      () =>
        new Response(JSON.stringify({ error: { message: "deep api fail" } }), {
          status: 500,
          headers: SEARCH_JSON_HEADERS,
        }),
      signal,
    ),
  auth: (_query, signal) =>
    delayWithSignal(
      DEEPSEEK_FAULT_DELAY.auth,
      () =>
        new Response(JSON.stringify({ error: { message: "unauthorized" } }), {
          status: 401,
          headers: SEARCH_JSON_HEADERS,
        }),
      signal,
    ),
  timeout: (_query, signal) => hangUntilAbort(signal),
  body_hang: (_query, signal) =>
    Promise.resolve(
      responseWithStream(signal, {
        headers: SEARCH_JSON_HEADERS,
        chunks: [{ text: '{"results":[' }],
        hang: true,
      }),
    ),
  network: (_query, signal) =>
    delayWithSignal(
      DEEPSEEK_FAULT_DELAY.network,
      () => {
        throw new Error("deepseek network down");
      },
      signal,
    ),
  invalid: (_query, signal) =>
    delayWithSignal(
      DEEPSEEK_FAULT_DELAY.invalid,
      () =>
        new Response("<not-json>", {
          status: 200,
          headers: SEARCH_JSON_HEADERS,
        }),
      signal,
    ),
  cancelled: (_query, signal) =>
    delayWithSignal(
      DEEPSEEK_FAULT_DELAY.cancelled,
      () => {
        const err = new Error("deepseek request cancelled");
        err.name = "AbortError";
        throw err;
      },
      signal,
    ),
};

export function buildDeepseekFaultResponse(
  mode: DeepseekFaultMode,
  query: string,
  signal: AbortSignal | null,
): Response | Promise<Response> {
  return DEEPSEEK_FAULT_HANDLERS[mode](query, signal);
}
