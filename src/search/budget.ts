/**
 * 请求级统一时间预算（S-05）：全局排队、源级排队、上游调用、轮换与兜底共享同一截止时间。
 *
 * 调用方必须 dispose()，避免遗留计时器（虚拟时钟测试要求）。
 */

import {
  registerDeadlineCheck,
  startDeadline,
  type DeadlineHandle,
} from "../utils/timeout.js";

export interface BudgetChild {
  signal: AbortSignal;
  timedOut: () => boolean;
  canceled: () => boolean;
  dispose: () => void;
}

const NOOP_DEADLINE_CHECK = (): void => {};

export class RequestBudget {
  private readonly deadline: DeadlineHandle;
  private readonly controller = new AbortController();
  private readonly startedAt: number;
  private disposed = false;
  private readonly onDeadlineAbort = (): void => {
    if (!this.controller.signal.aborted) this.controller.abort();
  };

  constructor(
    readonly totalMs: number,
    externalSignal?: AbortSignal,
    now = performance.now(),
  ) {
    this.startedAt = now;
    this.deadline = startDeadline(totalMs, externalSignal);
    if (this.deadline.signal.aborted) {
      this.controller.abort();
    } else {
      this.deadline.signal.addEventListener("abort", this.onDeadlineAbort, { once: true });
    }
    registerDeadlineCheck(this.signal, () => {
      if (!this.disposed) void this.deadline.timedOut();
    });
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get timedOut(): boolean {
    return this.deadline.timedOut();
  }

  get canceled(): boolean {
    return this.deadline.canceled();
  }

  get exhausted(): boolean {
    return this.signal.aborted || this.deadline.expired();
  }

  /** 剩余预算（ms，至少 0）。 */
  remainingMs(now?: number): number {
    const current = performance.now();
    const remaining = this.deadline.remainingMs();
    if (this.signal.aborted) return 0;
    if (now === undefined) return remaining;
    return Math.max(0, remaining - (now - current));
  }

  elapsedMs(now = performance.now()): number {
    return Math.max(0, now - this.startedAt);
  }

  /**
   * 创建子超时/取消信号：单源超时不得超过剩余预算；父信号中止会联动子信号。
   * 子信号的惰性检查沿父转发信号回溯，覆盖父期限与更短的单源期限。
   */
  child(timeoutMs: number): BudgetChild {
    const remaining = this.remainingMs();
    const effectiveTimeout = Math.max(0, Math.min(timeoutMs, remaining));
    const childDeadline = startDeadline(effectiveTimeout, this.signal);
    return {
      signal: childDeadline.signal,
      timedOut: () => childDeadline.timedOut() || this.timedOut,
      canceled: () => this.canceled,
      dispose: () => childDeadline.dispose(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    registerDeadlineCheck(this.signal, NOOP_DEADLINE_CHECK);
    this.deadline.dispose();
    this.deadline.signal.removeEventListener("abort", this.onDeadlineAbort);
    this.controller.abort();
  }
}
