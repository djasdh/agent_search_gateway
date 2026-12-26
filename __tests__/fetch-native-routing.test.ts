import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NATIVE_EXPLICIT_SCOPE,
  NATIVE_FETCH_SCOPE,
  nativeAttemptBudgetMs,
  runNativeFetchAttempts,
  selectNativeCandidates,
} from "../src/fetch/native-routing.js";
import type {
  NativeFetchProvider,
  NativeFetchResult,
} from "../src/fetch/providers/native.js";
import { sourcePolicy } from "../src/sources/policy.js";
import { createSourceState, type SourceState } from "../src/sources/state.js";
import type { Settings } from "../src/settings/index.js";
import { startDeadline } from "../src/utils/timeout.js";
import {
  deepMerge,
  makeSecrets,
  makeSettings,
  type DeepPartial,
} from "./helpers/settings.js";

function makeProvider(
  id: string,
  fetchImpl: NativeFetchProvider["fetch"] = async () => ({ ok: true, text: `${id} 正文` }),
  extra: Partial<Omit<NativeFetchProvider, "id" | "fetch">> = {},
): NativeFetchProvider {
  return {
    id,
    displayName: id,
    enabled: true,
    available: true,
    timeoutMs: 1000,
    fetch: fetchImpl,
    ...extra,
  };
}

function baseSettings(overrides: DeepPartial<Settings> = {}): Settings {
  const base: DeepPartial<Settings> = {
    fetch: {
      timeout_ms: 1000,
      distribution: 2,
      tavily: { enabled: true, timeout_ms: 1000 },
      firecrawl: { enabled: true, timeout_ms: 1000 },
    },
  };
  return makeSettings(deepMerge(base, overrides));
}

const states: SourceState[] = [];
function newState(now?: () => number): SourceState {
  const state = createSourceState(now ? { now } : {});
  states.push(state);
  return state;
}

afterEach(() => {
  for (const state of states.splice(0)) state.close();
  vi.useRealTimers();
});

describe("selectNativeCandidates 过滤与排序", () => {
  it("过滤禁用、不可用与额度不可用，并按固定顺序返回", () => {
    const settings = baseSettings({ fetch: { distribution: 2 } });
    const secrets = makeSecrets();
    const state = newState();
    const providers = [
      makeProvider("native:disabled", undefined, { enabled: false }),
      makeProvider("native:unavailable", undefined, { available: false }),
      makeProvider("native:firecrawl"),
      makeProvider("native:tavily"),
    ];
    const selection = selectNativeCandidates({
      providers,
      settings,
      secrets,
      state,
    });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    expect(selection.explicit).toBe(false);
    expect(selection.candidates.map((item) => item.provider.id)).toEqual([
      "native:firecrawl",
      "native:tavily",
    ]);
  });

  it("按 fetch.distribution 调用 state.order（严格轮询跨调用轮转）", () => {
    const settings = baseSettings({ fetch: { distribution: 1 } });
    const secrets = makeSecrets();
    const state = newState();
    const orderSpy = vi.spyOn(state, "order");
    const providers = [makeProvider("native:tavily"), makeProvider("native:firecrawl")];
    const first = selectNativeCandidates({ providers, settings, secrets, state });
    const second = selectNativeCandidates({ providers, settings, secrets, state });
    expect(orderSpy).toHaveBeenCalledTimes(2);
    expect(orderSpy.mock.calls[0]?.[0]).toBe(NATIVE_FETCH_SCOPE);
    expect(orderSpy.mock.calls[0]?.[2]).toBe(1);
    expect(first.ok && first.candidates.map((item) => item.provider.id)).toEqual([
      "native:tavily",
      "native:firecrawl",
    ]);
    expect(second.ok && second.candidates.map((item) => item.provider.id)).toEqual([
      "native:firecrawl",
      "native:tavily",
    ]);
  });

  it("额度为 0 的源自动过滤，显式指定时判定不可用", () => {
    const settings = makeSettings({
      fetch: {
        distribution: 2,
        tavily: { enabled: true, quota: { limit: 0 } },
        firecrawl: { enabled: true },
      },
    });
    const secrets = makeSecrets();
    const state = newState();
    const providers = [makeProvider("native:tavily"), makeProvider("native:firecrawl")];
    const auto = selectNativeCandidates({ providers, settings, secrets, state });
    expect(auto.ok && auto.candidates.map((item) => item.provider.id)).toEqual([
      "native:firecrawl",
    ]);
    const explicit = selectNativeCandidates({
      providers,
      explicitId: "native:tavily",
      settings,
      secrets,
      state,
    });
    expect(explicit).toEqual({ ok: false, reason: "unavailable" });
  });

  it("显式来源未知、禁用或不可用时拒绝且不产生候选", () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const state = newState();
    const providers = [
      makeProvider("native:tavily"),
      makeProvider("native:firecrawl", undefined, { enabled: false }),
      makeProvider("native:other", undefined, { available: false }),
    ];
    expect(
      selectNativeCandidates({
        providers,
        explicitId: "native:missing",
        settings,
        secrets,
        state,
      }),
    ).toEqual({ ok: false, reason: "unknown" });
    expect(
      selectNativeCandidates({
        providers,
        explicitId: "native:firecrawl",
        settings,
        secrets,
        state,
      }),
    ).toEqual({ ok: false, reason: "disabled" });
    expect(
      selectNativeCandidates({
        providers,
        explicitId: "native:other",
        settings,
        secrets,
        state,
      }),
    ).toEqual({ ok: false, reason: "unavailable" });
  });

  it("显式指定仅在其余候选多个时使用独立游标，不推进自动轮询游标", () => {
    const settings = baseSettings({ fetch: { distribution: 1 } });
    const secrets = makeSecrets();
    const state = newState();
    const orderSpy = vi.spyOn(state, "order");
    const providers = [makeProvider("native:tavily"), makeProvider("native:firecrawl")];

    const auto1 = selectNativeCandidates({ providers, settings, secrets, state });
    expect(auto1.ok && auto1.candidates.map((item) => item.provider.id)).toEqual([
      "native:tavily",
      "native:firecrawl",
    ]);
    const explicit = selectNativeCandidates({
      providers,
      explicitId: "native:firecrawl",
      settings,
      secrets,
      state,
    });
    expect(explicit.ok && explicit.candidates.map((item) => item.provider.id)).toEqual([
      "native:firecrawl",
      "native:tavily",
    ]);
    expect(orderSpy).toHaveBeenCalledTimes(1);
    const auto2 = selectNativeCandidates({ providers, settings, secrets, state });
    expect(auto2.ok && auto2.candidates.map((item) => item.provider.id)).toEqual([
      "native:firecrawl",
      "native:tavily",
    ]);
    expect(orderSpy).toHaveBeenCalledTimes(2);
    expect(orderSpy.mock.calls.every(([scope]) => scope === NATIVE_FETCH_SCOPE)).toBe(true);
  });

  it("显式有多个其余候选时使用独立作用域排序，不改变自动游标", () => {
    const settings = baseSettings({ fetch: { distribution: 1 } });
    const secrets = makeSecrets();
    const state = newState();
    const orderSpy = vi.spyOn(state, "order");
    const providers = [
      makeProvider("native:a"),
      makeProvider("native:b"),
      makeProvider("native:c"),
    ];
    const auto1 = selectNativeCandidates({ providers, settings, secrets, state });
    expect(auto1.ok && auto1.candidates.map((item) => item.provider.id)).toEqual([
      "native:a",
      "native:b",
      "native:c",
    ]);
    const explicit = selectNativeCandidates({
      providers,
      explicitId: "native:c",
      settings,
      secrets,
      state,
    });
    expect(explicit.ok && explicit.candidates.map((item) => item.provider.id)).toEqual([
      "native:c",
      "native:a",
      "native:b",
    ]);
    expect(orderSpy.mock.calls[1]?.[0]).toBe(NATIVE_EXPLICIT_SCOPE);
    const auto2 = selectNativeCandidates({ providers, settings, secrets, state });
    expect(auto2.ok && auto2.candidates.map((item) => item.provider.id)).toEqual([
      "native:b",
      "native:c",
      "native:a",
    ]);
    expect(orderSpy.mock.calls[2]?.[0]).toBe(NATIVE_FETCH_SCOPE);
  });

  it("状态库 status/order 异常返回 stateFault，不伪装来源无效或固定顺序", () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const providers = [makeProvider("native:tavily")];
    const statusFaultState: SourceState = {
      order: (_scope, items) => [...items],
      status: () => {
        throw new Error("db /secret/path");
      },
      reserve: () => undefined,
      close: () => {},
    };
    expect(
      selectNativeCandidates({ providers, settings, secrets, state: statusFaultState }),
    ).toEqual({ ok: false, stateFault: "status" });
    expect(
      selectNativeCandidates({
        providers,
        explicitId: "native:tavily",
        settings,
        secrets,
        state: statusFaultState,
      }),
    ).toEqual({ ok: false, stateFault: "status" });

    const orderFaultState: SourceState = {
      order: () => {
        throw new Error("cursor locked");
      },
      status: () => ({ available: true, used: 0 }),
      reserve: () => undefined,
      close: () => {},
    };
    const multi = [makeProvider("native:tavily"), makeProvider("native:firecrawl")];
    expect(
      selectNativeCandidates({ providers: multi, settings, secrets, state: orderFaultState }),
    ).toEqual({ ok: false, stateFault: "order" });
  });

  it("显式可用来源置顶，其余可用来源仍按分布排序", () => {
    const settings = baseSettings({ fetch: { distribution: 2 } });
    const secrets = makeSecrets();
    const state = newState();
    const providers = [
      makeProvider("native:tavily"),
      makeProvider("native:firecrawl"),
      makeProvider("native:third"),
    ];
    const selection = selectNativeCandidates({
      providers,
      explicitId: "native:third",
      settings,
      secrets,
      state,
    });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    expect(selection.explicit).toBe(true);
    expect(selection.candidates.map((item) => item.provider.id)).toEqual([
      "native:third",
      "native:tavily",
      "native:firecrawl",
    ]);
  });
});

describe("runNativeFetchAttempts 路由、记账与回退顺序", () => {
  it("成功返回原始纯正文并结算实际 billing 用量", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const state = newState();
    const providers = [
      makeProvider("native:tavily", async () => ({
        ok: true,
        text: "标准纯正文",
        billing: { usage: [{ unit: "credits", amount: 0.4 }] },
      })),
    ];
    const selection = selectNativeCandidates({ providers, settings, secrets, state });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(1000);
    try {
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(result).toEqual({ status: "success", text: "标准纯正文", source: "native:tavily", attempts: [] });
      const policy = sourcePolicy(settings, secrets, "fetch", "native:tavily");
      expect(state.status(policy).used).toBeCloseTo(0.4, 9);
    } finally {
      deadline.dispose();
    }
  });

  it("业务拒绝与失败按序尝试其它源，成功保留前面失败 attempts", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const state = newState();
    const order: string[] = [];
    const providers = [
      makeProvider("native:tavily", async () => {
        order.push("native:tavily");
        return {
          ok: false,
          code: "PLAN_DENIED",
          message: "套餐不支持",
          error: { kind: "auth", message: "套餐不支持" },
        };
      }),
      makeProvider("native:firecrawl", async () => {
        order.push("native:firecrawl");
        return { ok: true, text: "Firecrawl 正文" };
      }),
    ];
    const selection = selectNativeCandidates({ providers, settings, secrets, state });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(1000);
    try {
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(order).toEqual(["native:tavily", "native:firecrawl"]);
      expect(result).toEqual({
        status: "success",
        text: "Firecrawl 正文",
        source: "native:firecrawl",
        attempts: [
          {
            id: "native:tavily",
            code: "PLAN_DENIED",
            reason: "套餐不支持",
          },
        ],
      });
    } finally {
      deadline.dispose();
    }
  });

  it("显式源失败后继续其它源；显式源 reserve 失败返回 invalid 不出站", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const state = newState();
    const order: string[] = [];
    const providers = [
      makeProvider("native:tavily", async () => {
        order.push("native:tavily");
        return { ok: false, code: "E_TAVILY", message: "拒绝" };
      }),
      makeProvider("native:firecrawl", async () => {
        order.push("native:firecrawl");
        return { ok: true, text: "成功" };
      }),
    ];
    const selection = selectNativeCandidates({
      providers,
      explicitId: "native:tavily",
      settings,
      secrets,
      state,
    });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(1000);
    try {
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: true,
        state,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(order).toEqual(["native:tavily", "native:firecrawl"]);
      expect(result.status).toBe("success");
    } finally {
      deadline.dispose();
    }

    const fetchSpy = vi.fn<NativeFetchProvider["fetch"]>();
    const fakeState: SourceState = {
      order: (_scope, items) => [...items],
      status: () => ({ available: true, used: 0 }),
      reserve: () => undefined,
      close: () => {},
    };
    const fakeProviders = [makeProvider("native:tavily", fetchSpy)];
    const blocked = selectNativeCandidates({
      providers: fakeProviders,
      explicitId: "native:tavily",
      settings,
      secrets,
      state: fakeState,
    });
    expect(blocked.ok).toBe(true);
    if (!blocked.ok) return;
    const deadline2 = startDeadline(1000);
    try {
      const result = await runNativeFetchAttempts({
        candidates: blocked.candidates,
        explicit: true,
        state: fakeState,
        deadline: deadline2,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(result).toEqual({ status: "invalid", reason: "unavailable" });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      deadline2.dispose();
    }
  });

  it("失败反馈 quota_exhausted / rate_limited 会结算到状态库", async () => {
    const now = 1_000_000;
    const settings = makeSettings({
      fetch: {
        distribution: 2,
        tavily: { enabled: true, timeout_ms: 1000 },
        firecrawl: { enabled: true, timeout_ms: 1000 },
      },
    });
    const secrets = makeSecrets();
    const state = newState(() => now);
    const providers = [
      makeProvider("native:tavily", async () => ({
        ok: false,
        code: "QUOTA_EXHAUSTED",
        message: "额度耗尽",
        error: { kind: "api", message: "额度耗尽", quotaExhausted: true, category: "quota_exhausted" },
      })),
      makeProvider("native:firecrawl", async () => ({
        ok: false,
        code: "RATE_LIMITED",
        message: "稍后重试",
        error: {
          kind: "api",
          message: "稍后重试",
          category: "rate_limited",
          retryAfterMs: 500,
        },
      })),
    ];
    const selection = selectNativeCandidates({ providers, settings, secrets, state });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(1000);
    try {
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(result.status).toBe("failed");
      if (result.status !== "failed") return;
      expect(result.attempts.map((item) => item.code)).toEqual([
        "QUOTA_EXHAUSTED",
        "RATE_LIMITED",
      ]);
      const tavily = sourcePolicy(settings, secrets, "fetch", "native:tavily");
      const tavilyStatus = state.status(tavily);
      expect(tavilyStatus.available).toBe(false);
      expect(tavilyStatus.reason).toBe("quota_exhausted");
      expect(tavilyStatus.used).toBeGreaterThanOrEqual(0.2);
      const firecrawl = sourcePolicy(settings, secrets, "fetch", "native:firecrawl");
      const firecrawlStatus = state.status(firecrawl);
      expect(firecrawlStatus.available).toBe(false);
      expect(firecrawlStatus.reason).toBe("rate_limited");
      expect(firecrawlStatus.retryAt).toBe(now + 500);
    } finally {
      deadline.dispose();
    }
  });

  it("自动模式 reserve 失败跳过该源并记录失败，继续下一个源", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const secondFetch = vi.fn<NativeFetchProvider["fetch"]>(async () => ({
      ok: true,
      text: "第二源成功",
    }));
    const fakeState: SourceState = {
      order: (_scope, items) => [...items],
      status: () => ({ available: true, used: 0 }),
      reserve: (policy) => {
        if (policy.account.startsWith("tavily:")) return undefined;
        return () => {};
      },
      close: () => {},
    };
    const providers = [
      makeProvider("native:tavily", vi.fn()),
      makeProvider("native:firecrawl", secondFetch),
    ];
    const selection = selectNativeCandidates({
      providers,
      settings,
      secrets,
      state: fakeState,
    });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(1000);
    try {
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state: fakeState,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(secondFetch).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        status: "success",
        text: "第二源成功",
        source: "native:firecrawl",
        attempts: [
          {
            id: "native:tavily",
            code: "FETCH_SOURCE_INVALID",
            reason: "额度不足或暂不可用",
          },
        ],
      });
    } finally {
      deadline.dispose();
    }
  });

  it("reserve 异常返回 state_fault；成功后结算异常只 warn 并保留正文与失败统计", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const realState = newState();
    const reserveFetch = vi.fn<NativeFetchProvider["fetch"]>(async () => ({
      ok: true,
      text: "成功",
    }));
    const reserveSelection = selectNativeCandidates({
      providers: [makeProvider("native:tavily", reserveFetch)],
      settings,
      secrets,
      state: realState,
    });
    expect(reserveSelection.ok).toBe(true);
    if (!reserveSelection.ok) return;

    const reserveFaultState: SourceState = {
      order: (_scope, items) => [...items],
      status: () => ({ available: true, used: 0 }),
      reserve: () => {
        throw new Error("db locked");
      },
      close: () => {},
    };
    const deadline1 = startDeadline(1000);
    try {
      const result = await runNativeFetchAttempts({
        candidates: reserveSelection.candidates,
        explicit: false,
        state: reserveFaultState,
        deadline: deadline1,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(result).toEqual({ status: "state_fault", stage: "reserve" });
      expect(reserveFetch).not.toHaveBeenCalled();
    } finally {
      deadline1.dispose();
    }

    let reserveCalls = 0;
    const warn = vi.fn();
    const settleFaultState: SourceState = {
      order: (_scope, items) => [...items],
      status: () => ({ available: true, used: 0 }),
      reserve: () => {
        reserveCalls += 1;
        const current = reserveCalls;
        return () => {
          if (current === 2) throw new Error("write failed");
        };
      },
      close: () => {},
    };
    const settleProviders = [
      makeProvider("native:tavily", async () => ({
        ok: false,
        code: "E_FIRST",
        message: "第一源失败",
      })),
      makeProvider("native:firecrawl", async () => ({ ok: true, text: "Firecrawl 正文" })),
    ];
    const settleSelection = selectNativeCandidates({
      providers: settleProviders,
      settings,
      secrets,
      state: realState,
    });
    expect(settleSelection.ok).toBe(true);
    if (!settleSelection.ok) return;
    const deadline2 = startDeadline(1000);
    try {
      const result = await runNativeFetchAttempts({
        candidates: settleSelection.candidates,
        explicit: false,
        state: settleFaultState,
        deadline: deadline2,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
        warnStateFault: warn,
      });
      expect(result).toEqual({
        status: "success",
        text: "Firecrawl 正文",
        source: "native:firecrawl",
        attempts: [{ id: "native:tavily", code: "E_FIRST", reason: "第一源失败" }],
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith("settle");
      expect(reserveCalls).toBe(2);
    } finally {
      deadline2.dispose();
    }
  });

  it("预占后取消未出站：以 used:0 退回预扣且不调用 provider", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const state = newState();
    const controller = new AbortController();
    const originalReserve = state.reserve.bind(state);
    vi.spyOn(state, "reserve").mockImplementation((policy) => {
      const settle = originalReserve(policy);
      controller.abort();
      return settle;
    });
    const fetchSpy = vi.fn<NativeFetchProvider["fetch"]>();
    const providers = [makeProvider("native:tavily", fetchSpy)];
    const selection = selectNativeCandidates({ providers, settings, secrets, state });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(1000, controller.signal);
    try {
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(result).toEqual({ status: "canceled" });
      expect(fetchSpy).not.toHaveBeenCalled();
      const policy = sourcePolicy(settings, secrets, "fetch", "native:tavily");
      expect(state.status(policy)).toMatchObject({ available: true, used: 0 });
    } finally {
      deadline.dispose();
    }
  });

  it("预占后无剩余时间未出站：以 used:0 退回预扣且不调用 provider", async () => {
    vi.useFakeTimers();
    const settings = baseSettings({ fetch: { timeout_ms: 100 } });
    const secrets = makeSecrets();
    const state = newState();
    const originalReserve = state.reserve.bind(state);
    vi.spyOn(state, "reserve").mockImplementation((policy) => {
      const settle = originalReserve(policy);
      vi.advanceTimersByTime(100);
      return settle;
    });
    const fetchSpy = vi.fn<NativeFetchProvider["fetch"]>();
    const providers = [makeProvider("native:tavily", fetchSpy)];
    const selection = selectNativeCandidates({ providers, settings, secrets, state });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(100);
    try {
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state,
        deadline,
        timeoutMs: 100,
        url: new URL("https://example.test/page"),
      });
      expect(result).toEqual({ status: "timedOut" });
      expect(fetchSpy).not.toHaveBeenCalled();
      const policy = sourcePolicy(settings, secrets, "fetch", "native:tavily");
      expect(state.status(policy)).toMatchObject({ available: true, used: 0 });
    } finally {
      deadline.dispose();
    }
  });
});

describe("商业源超时与预算", () => {
  it("预算函数为 Web 保留 25%，且单源不超过 provider.timeoutMs", () => {
    expect(nativeAttemptBudgetMs(5000, 1000, 1000)).toBe(750);
    expect(nativeAttemptBudgetMs(100, 1000, 1000)).toBe(100);
    expect(nativeAttemptBudgetMs(5000, 250, 1000)).toBe(0);
    expect(nativeAttemptBudgetMs(5000, 0, 1000)).toBe(0);
    expect(nativeAttemptBudgetMs(Number.NaN, 1000, 1000)).toBe(750);
  });

  it("单源超时有界：provider 忽略 signal 也会在预算内结束并继续下一源", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const state = newState();
    const never = new Promise<NativeFetchResult>(() => {});
    const secondFetch = vi.fn<NativeFetchProvider["fetch"]>(async () => ({
      ok: true,
      text: "后续源成功",
    }));
    const providers = [
      makeProvider("native:tavily", () => never, { timeoutMs: 20 }),
      makeProvider("native:firecrawl", secondFetch),
    ];
    const selection = selectNativeCandidates({ providers, settings, secrets, state });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(1000);
    try {
      const started = performance.now();
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(500);
      expect(secondFetch).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        status: "success",
        text: "后续源成功",
        source: "native:firecrawl",
        attempts: [
          {
            id: "native:tavily",
            code: "FETCH_TIMEOUT",
            reason: "抓取超时 (>20ms)",
          },
        ],
      });
    } finally {
      deadline.dispose();
    }
  });

  it("总期限已到期时不再发起新请求，返回 timedOut", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const state = newState();
    const firstFetch = vi.fn<NativeFetchProvider["fetch"]>();
    const secondFetch = vi.fn<NativeFetchProvider["fetch"]>();
    const providers = [
      makeProvider("native:tavily", firstFetch, { timeoutMs: 5000 }),
      makeProvider("native:firecrawl", secondFetch),
    ];
    const selection = selectNativeCandidates({ providers, settings, secrets, state });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(1);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(result).toEqual({ status: "timedOut" });
      expect(firstFetch).not.toHaveBeenCalled();
      expect(secondFetch).not.toHaveBeenCalled();
    } finally {
      deadline.dispose();
    }
  });

  it("调用方取消后不再发起新请求，返回 canceled", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const state = newState();
    const controller = new AbortController();
    const secondFetch = vi.fn<NativeFetchProvider["fetch"]>();
    const providers = [
      makeProvider(
        "native:tavily",
        (_url, signal) =>
          new Promise<NativeFetchResult>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
        { timeoutMs: 5000 },
      ),
      makeProvider("native:firecrawl", secondFetch),
    ];
    const selection = selectNativeCandidates({ providers, settings, secrets, state });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(1000, controller.signal);
    try {
      const pending = runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      setTimeout(() => controller.abort(), 10);
      const result = await pending;
      expect(result).toEqual({ status: "canceled" });
      expect(secondFetch).not.toHaveBeenCalled();
    } finally {
      deadline.dispose();
    }
  });

  it("剩余时间不足以保留 Web 预算时停止商业源，不发请求", async () => {
    const settings = baseSettings();
    const secrets = makeSecrets();
    const state = newState();
    const fetchSpy = vi.fn<NativeFetchProvider["fetch"]>();
    const providers = [makeProvider("native:tavily", fetchSpy)];
    const selection = selectNativeCandidates({ providers, settings, secrets, state });
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    const deadline = startDeadline(20);
    try {
      const result = await runNativeFetchAttempts({
        candidates: selection.candidates,
        explicit: false,
        state,
        deadline,
        timeoutMs: 1000,
        url: new URL("https://example.test/page"),
      });
      expect(result).toEqual({ status: "failed", attempts: [] });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      deadline.dispose();
    }
  });
});
