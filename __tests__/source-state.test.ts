import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSourceState, type SourcePolicy } from "../src/sources/state.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDbPath(): string {
  const root = mkdtempSync(join(tmpdir(), "asg-source-state-"));
  roots.push(root);
  return join(root, "nested", "source-state.sqlite");
}

function policy(overrides: Partial<SourcePolicy> = {}): SourcePolicy {
  return {
    account: "acct-a",
    limit: 10,
    period: "daily",
    retryMs: 60_000,
    units: 1,
    unit: "request",
    ...overrides,
  };
}

describe("SourceState 分发排序与游标", () => {
  it("固定顺序/随机排列不初始化数据库，轮询游标跨实例与 scope 隔离", () => {
    const path = tempDbPath();
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const state = createSourceState({ path, now: () => now });
    const items = ["a", "b", "c"];

    expect(existsSync(path)).toBe(false);
    const fixed = state.order("group", items, 2);
    expect(fixed).toEqual(items);
    expect(fixed).not.toBe(items);
    expect([...state.order("group", items, 0)].sort()).toEqual(items);
    expect(items).toEqual(["a", "b", "c"]);

    // 空列表和纯排列模式都不应写游标或建库。
    expect(state.order("group", [], 1)).toEqual([]);
    expect(existsSync(path)).toBe(false);

    expect(state.order("group", items, 1)).toEqual(["a", "b", "c"]);
    expect(state.order("group", items, 1)).toEqual(["b", "c", "a"]);
    expect(state.order("group", items, 1)).toEqual(["c", "a", "b"]);
    expect(state.order("other", ["x", "y"], 1)).toEqual(["x", "y"]);
    expect(state.order("other", ["x", "y"], 1)).toEqual(["y", "x"]);
    expect(existsSync(path)).toBe(true);
    expect(state.order("group", [], 1)).toEqual([]);

    state.close();
    expect(() => state.order("group", items, 2)).toThrow(/已关闭/);

    const reopened = createSourceState({ path, now: () => now });
    // 空列表未推进游标，group 的下一轮从 "a" 开始；other 回到初始偏移。
    expect(reopened.order("group", items, 1)).toEqual(["a", "b", "c"]);
    expect(reopened.order("other", ["x", "y"], 1)).toEqual(["x", "y"]);
    reopened.close();
    reopened.close();

    const memoryA = createSourceState();
    const memoryB = createSourceState();
    expect(memoryA.order("g", items, 1)).toEqual(["a", "b", "c"]);
    expect(memoryA.order("g", items, 1)).toEqual(["b", "c", "a"]);
    expect(memoryB.order("g", items, 1)).toEqual(["a", "b", "c"]);
    memoryA.close();
    memoryB.close();
  });
});

describe("SourceState 额度周期与状态", () => {
  it("禁用/不限/小数预占按 UTC 日与月重置，once 不重置", () => {
    let now = Date.parse("2026-03-01T12:00:00.000Z");
    const state = createSourceState({ now: () => now });

    const disabled = policy({ account: "disabled", limit: 0 });
    expect(state.reserve(disabled)).toBeUndefined();
    expect(state.status(disabled)).toEqual({ available: false, used: 0 });

    const unlimited = policy({ account: "unlimited", limit: -1 });
    for (let i = 0; i < 5; i += 1) {
      const settle = state.reserve(unlimited);
      expect(settle).toBeTypeOf("function");
      settle!({});
    }
    expect(state.status(unlimited)).toEqual({ available: true, used: 5 });

    const daily = policy({ account: "daily", limit: 1, units: 0.1 });
    for (let i = 0; i < 10; i += 1) {
      const settle = state.reserve(daily);
      expect(settle).toBeTypeOf("function");
      settle!({});
    }
    expect(state.status(daily)).toEqual({
      available: false,
      used: 1,
      retryAt: Date.parse("2026-03-02T00:00:00.000Z"),
      reason: "quota_exhausted",
    });
    expect(state.reserve(daily)).toBeUndefined();

    // 跨过 UTC 自然日零点即重置，重试本身不重置。
    now = Date.parse("2026-03-02T00:00:00.000Z");
    expect(state.status(daily)).toEqual({ available: true, used: 0 });
    state.reserve(daily)!({});

    now = Date.parse("2026-01-31T23:59:59.000Z");
    const monthly = policy({ account: "monthly", limit: 2, period: "monthly", units: 1 });
    state.reserve(monthly)!({});
    state.reserve(monthly)!({});
    expect(state.status(monthly)).toMatchObject({ available: false, used: 2, reason: "quota_exhausted" });
    expect(state.reserve(monthly)).toBeUndefined();
    now = Date.parse("2026-02-01T00:00:00.000Z");
    expect(state.status(monthly)).toEqual({ available: true, used: 0 });
    state.reserve(monthly)!({});
    now = Date.parse("2026-02-15T00:00:00.000Z");
    expect(state.status(monthly)).toEqual({ available: true, used: 1 });

    now = Date.parse("2026-01-01T00:00:00.000Z");
    const once = policy({ account: "once", limit: 1, period: "once", units: 1 });
    state.reserve(once)!({});
    now = Date.parse("2030-01-01T00:00:00.000Z");
    expect(state.status(once)).toEqual({ available: false, used: 1, reason: "quota_exhausted" });
    expect(state.reserve(once)).toBeUndefined();
    state.close();
  });
});

describe("SourceState 预扣结算与冷却", () => {
  it("预扣立即提交、结算增量调整且只生效一次，并发结果不覆盖明确耗尽", () => {
    const path = tempDbPath();
    let now = Date.parse("2026-05-10T10:00:00.000Z");
    const clock = (): number => now;
    const stateA = createSourceState({ path, now: clock });
    const stateB = createSourceState({ path, now: clock });
    const base = policy({ account: "quota", limit: 10, units: 2 });

    const settleA = stateA.reserve(base);
    expect(settleA).toBeTypeOf("function");
    // 预扣提交后，另一连接立即可见。
    expect(stateB.status(base)).toEqual({ available: true, used: 2 });

    const settleB = stateB.reserve(base);
    expect(settleB).toBeTypeOf("function");
    settleB!({ used: 0.5 });
    expect(stateB.status(base).used).toBe(2.5);

    settleA!({});
    expect(stateB.status(base).used).toBe(2.5);
    // 第二次结算不再调整。
    settleA!({ used: 5 });
    expect(stateB.status(base).used).toBe(2.5);

    const settleC = stateA.reserve(base)!;
    expect(stateB.status(base).used).toBe(4.5);
    settleC({ used: 1 });
    expect(stateB.status(base).used).toBe(3.5);

    const settleD = stateA.reserve(base)!;
    const settleE = stateB.reserve(base)!;
    expect(stateB.status(base).used).toBe(7.5);
    settleD({ used: 2, exhausted: true });
    expect(stateB.status(base)).toEqual({
      available: false,
      used: 7.5,
      retryAt: now + 60_000,
      reason: "quota_exhausted",
    });
    // 并发在途请求随后成功结算，不清除明确耗尽冷却。
    settleE({ used: 2 });
    expect(stateB.status(base)).toEqual({
      available: false,
      used: 7.5,
      retryAt: now + 60_000,
      reason: "quota_exhausted",
    });
    expect(stateA.reserve(base)).toBeUndefined();

    // 冷却到期但仍在同一 UTC 日：保留已用量，不因重试重置额度。
    now += 60_000;
    expect(stateB.status(base)).toEqual({ available: true, used: 7.5 });
    const settleF = stateA.reserve(base);
    expect(settleF).toBeTypeOf("function");
    settleF!({ used: 2 });
    expect(stateB.status(base).used).toBe(9.5);
    expect(stateA.reserve(base)).toBeUndefined();
    stateA.close();
    stateB.close();
  });

  it("上游 retryAfterMs 优先于 retryMs，普通过载仅明确 retryAfterMs 才冷却", () => {
    let now = Date.parse("2026-06-01T08:00:00.000Z");
    const state = createSourceState({ now: () => now });

    const override = policy({ account: "override", limit: 10, units: 1, retryMs: 60_000 });
    const settleOverride = state.reserve(override)!;
    settleOverride({ exhausted: true, retryAfterMs: 5_000 });
    expect(state.status(override)).toEqual({
      available: false,
      used: 1,
      retryAt: now + 5_000,
      reason: "quota_exhausted",
    });
    // 其他账户不受同一库内耗尽状态影响。
    const other = policy({ account: "other", limit: 10, units: 1 });
    expect(state.status(other)).toEqual({ available: true, used: 0 });
    expect(state.reserve(other)).toBeTypeOf("function");

    now += 5_000;
    expect(state.status(override)).toEqual({ available: true, used: 1 });

    const defaultRetry = policy({ account: "default-retry", limit: 10, units: 1, retryMs: 45_000 });
    state.reserve(defaultRetry)!({ exhausted: true });
    expect(state.status(defaultRetry)).toEqual({
      available: false,
      used: 1,
      retryAt: now + 45_000,
      reason: "quota_exhausted",
    });

    const overload = policy({ account: "overload", limit: 10, units: 1, retryMs: 60_000 });
    const first = state.reserve(overload)!;
    first({ used: 1 });
    expect(state.status(overload)).toEqual({ available: true, used: 1 });
    const second = state.reserve(overload)!;
    second({ used: 1, retryAfterMs: 3_000 });
    expect(state.status(overload)).toEqual({
      available: false,
      used: 2,
      retryAt: now + 3_000,
      reason: "rate_limited",
    });
    expect(state.reserve(overload)).toBeUndefined();

    // 冷却结束后仍是同一自然日，用量保持。
    now += 3_000;
    expect(state.status(overload)).toEqual({ available: true, used: 2 });
    state.close();
  });

  it("跨周期晚到结算不污染新周期用量", () => {
    let now = Date.parse("2026-01-31T23:59:59.000Z");
    const state = createSourceState({ now: () => now });
    const monthly = policy({ account: "boundary", limit: 1, period: "monthly", units: 1 });
    const jan = state.reserve(monthly)!;
    now += 2_000;
    const feb = state.reserve(monthly)!;
    feb({ used: 1 });
    jan({ used: 0 });
    expect(state.status(monthly)).toEqual({
      available: false,
      used: 1,
      retryAt: Date.parse("2026-03-01T00:00:00.000Z"),
      reason: "quota_exhausted",
    });
    expect(state.reserve(monthly)).toBeUndefined();
    state.close();
  });

  it("晚到结算的正负差额都不作用于新周期，耗尽与限流信号仍生效", () => {
    let now = Date.parse("2026-01-31T23:59:59.000Z");
    const state = createSourceState({ now: () => now });
    const monthly = policy({ account: "late", limit: 10, period: "monthly", units: 1 });
    const janLow = state.reserve(monthly)!;
    const janHigh = state.reserve(monthly)!;
    const janExhaust = state.reserve(monthly)!;
    const janRate = state.reserve(monthly)!;

    now += 2_000;
    const feb = state.reserve(monthly)!;
    feb({ used: 1 });
    janLow({ used: 0 });
    expect(state.status(monthly)).toEqual({ available: true, used: 1 });
    janHigh({ used: 3 });
    expect(state.status(monthly)).toEqual({ available: true, used: 1 });

    janExhaust({ used: 1, exhausted: true, retryAfterMs: 2_000 });
    janRate({ used: 1, retryAfterMs: 5_000 });
    expect(state.status(monthly)).toEqual({
      available: false,
      used: 1,
      retryAt: now + 2_000,
      reason: "quota_exhausted",
    });
    now += 2_000;
    expect(state.status(monthly)).toEqual({
      available: false,
      used: 1,
      retryAt: now + 3_000,
      reason: "rate_limited",
    });
    now += 3_000;
    expect(state.status(monthly)).toEqual({ available: true, used: 1 });
    state.close();
  });

  it("无用量差额且无额外信号时结算不开启事务", () => {
    const state = createSourceState();
    const p = policy({ account: "noop", limit: 10, units: 2 });
    const noop = state.reserve(p)!;
    const signal = state.reserve(p)!;
    const delta = state.reserve(p)!;
    state.close();

    expect(() => noop({ used: 2 })).not.toThrow();
    expect(() => noop({ exhausted: true })).not.toThrow();
    expect(() => signal({ exhausted: true })).toThrow(/已关闭/);
    expect(() => delta({ used: 0 })).toThrow(/已关闭/);
  });
});
