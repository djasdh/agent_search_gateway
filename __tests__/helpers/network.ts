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

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      let elapsed = 0;
      for (const chunk of options.chunks ?? []) {
        elapsed += chunk.delayMs ?? 0;
        schedule(elapsed, () => {
          if (done) return;
          try {
            c.enqueue(encoder.encode(chunk.text));
          } catch {
            /* 流已关闭或出错 */
          }
        });
      }

      if (options.hang) return;
      if (options.error) {
        const err = options.error;
        schedule(elapsed + (err.delayMs ?? 0), () =>
          finishError(err.error ?? new TypeError("terminated")),
        );
        return;
      }
      schedule(elapsed + (options.closeDelayMs ?? 0), finishClose);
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
