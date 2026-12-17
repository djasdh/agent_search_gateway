/**
 * 统一的超时控制：setTimeout + AbortController。
 *
 * 调用方必须在 finally 中 dispose()，并且要让 fetch 与响应体读取都处于同一个
 * 超时作用域内，避免只约束响应头、不约束响应体。
 */
export interface TimeoutHandle {
  signal: AbortSignal;
  /** 定时器是否已触发；用于区分超时与其它中止/网络异常。 */
  timedOut: () => boolean;
  /** 清理定时器（可重复调用）。 */
  dispose: () => void;
}

/** 是否属于中止/超时类异常（兼容不同运行时的 AbortError / TimeoutError）。 */
export function isAbortLikeError(err: unknown): boolean {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

export function abortError(timeout = false): Error {
  const error = new Error(timeout ? "操作超时" : "操作已取消");
  error.name = timeout ? "TimeoutError" : "AbortError";
  return error;
}

/** 调用方不再等待时，仍消费已启动任务的迟到异常。 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeout: () => boolean = () => false,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(timeout()));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

export function startTimeout(timeoutMs: number): TimeoutHandle {
  const controller = new AbortController();
  let timedOut = false;
  const delay = Number.isFinite(timeoutMs) ? Math.max(1, Math.ceil(timeoutMs)) : 1;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, delay);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => clearTimeout(timer),
  };
}
