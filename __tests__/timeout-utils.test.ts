import { afterEach, describe, expect, it, vi } from "vitest";
import { isAbortLikeError, startTimeout } from "../src/utils/timeout.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("startTimeout（虚拟时钟）", () => {
  it("在超时边界前不中止，到点中止且只触发一次", () => {
    vi.useFakeTimers();
    const handle = startTimeout(100);
    let aborted = 0;
    handle.signal.addEventListener("abort", () => {
      aborted += 1;
    });

    expect(handle.timedOut()).toBe(false);
    vi.advanceTimersByTime(99);
    expect(handle.signal.aborted).toBe(false);
    expect(aborted).toBe(0);

    vi.advanceTimersByTime(1);
    expect(handle.signal.aborted).toBe(true);
    expect(handle.timedOut()).toBe(true);
    expect(aborted).toBe(1);

    vi.advanceTimersByTime(1000);
    expect(aborted).toBe(1);
    handle.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("提前 dispose 后不再触发中止，并清理定时器", () => {
    vi.useFakeTimers();
    const handle = startTimeout(100);
    handle.dispose();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(1000);
    expect(handle.signal.aborted).toBe(false);
    expect(handle.timedOut()).toBe(false);
  });

  it("边界值与非法值归一到至少 1ms", () => {
    vi.useFakeTimers();
    const zero = startTimeout(0);
    vi.advanceTimersByTime(1);
    expect(zero.signal.aborted).toBe(true);
    zero.dispose();

    const fractional = startTimeout(1.2);
    vi.advanceTimersByTime(1);
    expect(fractional.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(fractional.signal.aborted).toBe(true);
    fractional.dispose();

    const invalid = startTimeout(Number.NaN);
    vi.advanceTimersByTime(1);
    expect(invalid.signal.aborted).toBe(true);
    invalid.dispose();
  });

  it("isAbortLikeError 识别 AbortError / TimeoutError", () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    const timeout = new Error("timeout");
    timeout.name = "TimeoutError";
    expect(isAbortLikeError(abort)).toBe(true);
    expect(isAbortLikeError(timeout)).toBe(true);
    expect(isAbortLikeError(new Error("network"))).toBe(false);
    expect(isAbortLikeError(undefined)).toBe(false);
  });
});
