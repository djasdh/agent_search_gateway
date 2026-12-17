/**
 * 请求级统一时间预算（S-05）：全局排队、源级排队、上游调用、轮换与兜底共享同一截止时间。
 *
 * 调用方必须 dispose()，避免遗留计时器（虚拟时钟测试要求）。
 */

export interface BudgetChild {
  signal: AbortSignal;
  timedOut: () => boolean;
  canceled: () => boolean;
  dispose: () => void;
}

function abortError(): Error {
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

export class RequestBudget {
  private readonly controller = new AbortController();
  private readonly startedAt: number;
  private readonly deadlineAt: number;
  private timedOutFlag = false;
  private canceledFlag = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onExternalAbort = (): void => {
    if (this.disposed) return;
    this.canceledFlag = true;
    if (!this.controller.signal.aborted) this.controller.abort();
  };

  constructor(
    readonly totalMs: number,
    private readonly externalSignal?: AbortSignal,
    now = Date.now(),
  ) {
    this.startedAt = now;
    this.deadlineAt = now + Math.max(1, Math.ceil(totalMs));
    if (externalSignal?.aborted) {
      this.canceledFlag = true;
      this.controller.abort();
    } else if (externalSignal) {
      externalSignal.addEventListener("abort", this.onExternalAbort, { once: true });
    }
    if (!this.canceledFlag) {
      this.timer = setTimeout(() => {
        if (this.disposed) return;
        if (!this.controller.signal.aborted) {
          this.timedOutFlag = true;
          this.controller.abort();
        }
      }, Math.max(1, Math.ceil(totalMs)));
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get timedOut(): boolean {
    return this.timedOutFlag || (!this.canceledFlag && Date.now() >= this.deadlineAt);
  }

  get canceled(): boolean {
    return this.canceledFlag;
  }

  get exhausted(): boolean {
    return this.controller.signal.aborted || Date.now() >= this.deadlineAt;
  }

  /** 剩余预算（ms，至少 0）。 */
  remainingMs(now = Date.now()): number {
    if (this.controller.signal.aborted) return 0;
    return Math.max(0, this.deadlineAt - now);
  }

  elapsedMs(now = Date.now()): number {
    return Math.max(0, now - this.startedAt);
  }

  /**
   * 创建子超时/取消信号：单源超时不得超过剩余预算；父信号中止会联动子信号。
   */
  child(timeoutMs: number): BudgetChild {
    const childController = new AbortController();
    let childTimedOut = false;
    let childCanceled = false;
    let disposedChild = false;

    const parentAbort = (): void => {
      if (this.canceledFlag) childCanceled = true;
      if (!childController.signal.aborted) childController.abort();
    };

    if (this.controller.signal.aborted) {
      parentAbort();
    } else {
      this.controller.signal.addEventListener("abort", parentAbort, { once: true });
    }

    const remaining = this.remainingMs();
    const effectiveTimeout = Math.max(0, Math.min(timeoutMs, remaining));
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!childController.signal.aborted) {
      timer = setTimeout(() => {
        if (disposedChild) return;
        if (!childController.signal.aborted) {
          childTimedOut = true;
          childController.abort();
        }
      }, Math.max(1, Math.ceil(effectiveTimeout)));
    }

    return {
      signal: childController.signal,
      timedOut: () => childTimedOut || this.timedOut,
      canceled: () => childCanceled || this.canceled,
      dispose: () => {
        if (disposedChild) return;
        disposedChild = true;
        if (timer !== undefined) clearTimeout(timer);
        this.controller.signal.removeEventListener("abort", parentAbort);
      },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.externalSignal?.removeEventListener("abort", this.onExternalAbort);
    // 空结果、提前失败等路径不再等待预取的查询向量或图床请求。
    this.controller.abort();
  }
}

export { abortError };
