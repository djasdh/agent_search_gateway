/**
 * Node.js setTimeout 支持的最大延迟（2^31-1 毫秒）；超过会溢出并按 1ms 处理。
 * 对外暴露毫秒预算的入口据此校验上限。
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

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

/**
 * 统一请求期限：调用方取消与网关总超时合并为同一个信号。
 *
 * `timedOut()` 还会在同步长任务跨过截止时间后惰性触发中止，避免只在事件循环
 * 返回时才感知超时。`dispose()` 清理定时器与外部监听器（可重复调用）。
 */
export interface DeadlineHandle {
  signal: AbortSignal;
  /** 剩余真实时间（毫秒，单调且非负；耗尽或终止后为 0）。 */
  remainingMs: () => number;
  timedOut: () => boolean;
  canceled: () => boolean;
  expired: () => boolean;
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

function normalizeTimeoutMs(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) ? Math.max(1, Math.ceil(timeoutMs)) : 1;
}

export function startTimeout(timeoutMs: number): TimeoutHandle {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, normalizeTimeoutMs(timeoutMs));
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => clearTimeout(timer),
  };
}

type DeadlineState = "active" | "canceled" | "timedOut" | "disposed";

/** 信号上的宿主惰性期限探针；仅进程内部使用，不修改信号对象。 */
const deadlineChecks = new WeakMap<AbortSignal, () => void>();

/** 为既有信号登记惰性期限检查；后登记会替换旧检查。 */
export function registerDeadlineCheck(signal: AbortSignal, check: () => void): void {
  deadlineChecks.set(signal, check);
}

/** 触发信号上登记的惰性期限检查；未登记时为空操作。 */
export function refreshDeadline(signal: AbortSignal): void {
  deadlineChecks.get(signal)?.();
}

/**
 * 创建单次请求的总期限：外部取消与内部到期共用同一 AbortSignal。
 * 使用单调时钟做惰性到期检查；先触发的终态会被保留，后续原因不再覆盖。
 */
export function startDeadline(timeoutMs: number, externalSignal?: AbortSignal): DeadlineHandle {
  const delay = normalizeTimeoutMs(timeoutMs);
  const deadlineAt = performance.now() + delay;
  const controller = new AbortController();
  let state: DeadlineState = "active";
  let timer: ReturnType<typeof setTimeout> | undefined;

  function stopWatching(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }

  function settle(next: Exclude<DeadlineState, "active">): void {
    if (state !== "active") return;
    state = next;
    stopWatching();
    if (deadlineChecks.get(controller.signal) === checkDeadline) {
      deadlineChecks.delete(controller.signal);
    }
    if (next !== "disposed") controller.abort();
  }

  function onExternalAbort(): void {
    settle("canceled");
  }

  function expire(): void {
    settle("timedOut");
  }

  const timedOut = (): boolean => {
    if (state === "active" && performance.now() >= deadlineAt) expire();
    return state === "timedOut";
  };

  const remainingMs = (): number => {
    const now = performance.now();
    if (state === "active" && now >= deadlineAt) expire();
    return state === "active" ? deadlineAt - now : 0;
  };

  function checkDeadline(): void {
    if (state === "active" && externalSignal) refreshDeadline(externalSignal);
    void timedOut();
  }

  if (externalSignal?.aborted) {
    settle("canceled");
  } else {
    registerDeadlineCheck(controller.signal, checkDeadline);
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    timer = setTimeout(expire, delay);
  }

  return {
    signal: controller.signal,
    remainingMs,
    timedOut,
    canceled: () => state === "canceled",
    expired: () => {
      checkDeadline();
      return state === "canceled" || state === "timedOut";
    },
    dispose: () => settle("disposed"),
  };
}
