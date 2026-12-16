/**
 * 运行状态（M-05 / S-06 / P-06）：共享额度账本、限流冷却、并发占用与健康状态。
 *
 * 临时故障只写入运行状态，不改写能力声明、用户偏好或角色。
 * 计费记录区分实际调用次数、供应商确认的计费量与估算成本；未知不写成 0。
 */

import type { GatewayBillingInfo, GatewaySearchError, GatewaySearchResult } from "../engines/provider.js";

export type SourceHealth = "ok" | "degraded" | "rate_limited" | "quota_exhausted";

export interface AccountState {
  account: string;
  /** 实际发起的调用次数（包含失败/取消；供应商计费未知仍计数）。 */
  calls: number;
  /** 供应商确认/返回的计费量（未知时 undefined）。 */
  billedCalls?: number;
  /** 估算成本（仅在有依据时填写）。 */
  estimatedCostUsd?: number;
  billingKnown: boolean;
  quotaExhausted: boolean;
  quotaReason?: string;
  cooldownUntil?: number;
  cooldownReason?: string;
  inFlight: number;
  consecutiveFailures: number;
  health: SourceHealth;
  lastError?: { kind: string; message: string; status?: number; upstreamCode?: string };
  updatedAt?: number;
}

export interface SourceSkip {
  reason: "quota_exhausted" | "rate_limited";
  retryAfterMs?: number;
  message: string;
}

function initialAccount(account: string): AccountState {
  return {
    account,
    calls: 0,
    billingKnown: false,
    quotaExhausted: false,
    inFlight: 0,
    consecutiveFailures: 0,
    health: "ok",
  };
}

export class SourceRuntimeState {
  private readonly accounts = new Map<string, AccountState>();
  private readonly sourceInFlight = new Map<string, number>();
  private readonly ledgerExhaustedAccounts = new Set<string>();

  accountState(account: string): AccountState {
    let state = this.accounts.get(account);
    if (!state) {
      state = initialAccount(account);
      this.accounts.set(account, state);
    }
    return state;
  }

  /** 检查账户/源当前是否可调度（不修改状态）。 */
  check(account: string, now = Date.now()): SourceSkip | undefined {
    const state = this.accountState(account);
    if (state.quotaExhausted) {
      return {
        reason: "quota_exhausted",
        message: state.quotaReason ?? `账户 ${account} 额度已耗尽`,
      };
    }
    if (state.cooldownUntil !== undefined && state.cooldownUntil > now) {
      return {
        reason: "rate_limited",
        retryAfterMs: Math.max(0, state.cooldownUntil - now),
        message: state.cooldownReason ?? `账户 ${account} 处于限流冷却`,
      };
    }
    return undefined;
  }

  /** 记录一次实际调用开始（即使随后取消/超时也计入实际调用）。 */
  beginCall(account: string, sourceId: string, now = Date.now()): void {
    const state = this.accountState(account);
    state.calls += 1;
    state.inFlight += 1;
    state.updatedAt = now;
    this.sourceInFlight.set(sourceId, (this.sourceInFlight.get(sourceId) ?? 0) + 1);
  }

  /** 记录一次调用结束与结果。 */
  endCall(
    account: string,
    sourceId: string,
    result: GatewaySearchResult | { ok: false; error: GatewaySearchError; billing?: GatewayBillingInfo },
    now = Date.now(),
  ): void {
    const state = this.accountState(account);
    state.inFlight = Math.max(0, state.inFlight - 1);
    this.sourceInFlight.set(sourceId, Math.max(0, (this.sourceInFlight.get(sourceId) ?? 1) - 1));
    state.updatedAt = now;
    this.applyBilling(state, result.billing);
    if (result.ok) {
      state.consecutiveFailures = 0;
      state.health = state.quotaExhausted ? "quota_exhausted" : "ok";
      if (state.cooldownUntil !== undefined && state.cooldownUntil <= now) {
        state.cooldownUntil = undefined;
        state.cooldownReason = undefined;
      }
      return;
    }
    const err = result.error;
    state.consecutiveFailures += 1;
    state.lastError = {
      kind: err.kind,
      message: err.message,
      ...(err.status !== undefined ? { status: err.status } : {}),
      ...(err.upstreamCode ? { upstreamCode: err.upstreamCode } : {}),
    };
    // 不得仅凭 HTTP 429 推断月度额度耗尽；额度耗尽需要上游明确标记（或支付必需）。
    if (err.quotaExhausted === true || err.status === 402) {
      this.ledgerExhaustedAccounts.delete(account);
      state.quotaExhausted = true;
      state.quotaReason = err.message || "上游额度/支付耗尽";
      state.health = "quota_exhausted";
      return;
    }
    if (isRateLimited(err)) {
      const wait = err.retryAfterMs !== undefined && err.retryAfterMs >= 0 ? err.retryAfterMs : 60_000;
      state.cooldownUntil = now + wait;
      state.cooldownReason = err.message || "上游限流";
      state.health = "rate_limited";
      return;
    }
    state.health = "degraded";
  }

  /** 手动标记账户额度耗尽/冷却（测试与外部账本对接使用）。 */
  markQuotaExhausted(account: string, reason = "额度已耗尽"): void {
    const state = this.accountState(account);
    this.ledgerExhaustedAccounts.delete(account);
    state.quotaExhausted = true;
    state.quotaReason = reason;
    state.health = "quota_exhausted";
  }

  /**
   * 按旧 SearXNG 配额台账同步额度耗尽状态（P-06 / A-08）。
   * 台账恢复（窗口滚动/清零）时只清除由台账设置的标记，不影响上游明确返回的额度耗尽。
   */
  syncLedgerQuotaExhausted(account: string, exhausted: boolean, reason = "配额台账显示额度已耗尽"): void {
    const state = this.accountState(account);
    if (exhausted) {
      if (!state.quotaExhausted) {
        state.quotaExhausted = true;
        state.quotaReason = reason;
        state.health = "quota_exhausted";
        this.ledgerExhaustedAccounts.add(account);
      }
      return;
    }
    if (!this.ledgerExhaustedAccounts.has(account)) return;
    this.ledgerExhaustedAccounts.delete(account);
    state.quotaExhausted = false;
    state.quotaReason = undefined;
    if (state.health === "quota_exhausted") state.health = "ok";
  }

  markCooldown(account: string, untilMs: number, reason = "限流冷却"): void {
    const state = this.accountState(account);
    state.cooldownUntil = untilMs;
    state.cooldownReason = reason;
    state.health = "rate_limited";
  }

  inFlightFor(sourceId: string): number {
    return this.sourceInFlight.get(sourceId) ?? 0;
  }

  snapshot(): AccountState[] {
    return [...this.accounts.values()].map((state) => ({ ...state }));
  }

  private applyBilling(state: AccountState, billing?: GatewayBillingInfo): void {
    if (!billing) return;
    if (typeof billing.billedCalls === "number" && Number.isFinite(billing.billedCalls)) {
      state.billedCalls = (state.billedCalls ?? 0) + billing.billedCalls;
      state.billingKnown = true;
    }
    if (typeof billing.estimatedCostUsd === "number" && Number.isFinite(billing.estimatedCostUsd)) {
      state.estimatedCostUsd = (state.estimatedCostUsd ?? 0) + billing.estimatedCostUsd;
    }
    if (billing.billingKnown === true) state.billingKnown = true;
  }
}

export function isRateLimited(err: GatewaySearchError): boolean {
  if (err.status === 429) return true;
  if (typeof err.retryAfterMs === "number" && err.retryAfterMs >= 0) return true;
  const code = (err.upstreamCode ?? "").toUpperCase();
  return code.includes("RATE_LIMIT") || code.includes("TOO_MANY_REQUESTS");
}

/** 从结果提取计费度量（供 SearchMetrics 源级记录）。 */
export function billingMetric(
  state: AccountState | undefined,
  result: GatewaySearchResult | undefined,
): {
  calls: number;
  billedCalls?: number;
  estimatedCostUsd?: number;
  billingKnown: boolean;
  quotaExhausted?: boolean;
} {
  const billing = result?.billing;
  const billed = billing?.billedCalls;
  const cost = billing?.estimatedCostUsd;
  const known =
    billing?.billingKnown === true ||
    (typeof billed === "number" && Number.isFinite(billed)) ||
    (typeof cost === "number" && Number.isFinite(cost));
  return {
    calls: state?.calls ?? 1,
    ...(typeof state?.billedCalls === "number" ? { billedCalls: state.billedCalls } : typeof billed === "number" ? { billedCalls: billed } : {}),
    ...(typeof state?.estimatedCostUsd === "number"
      ? { estimatedCostUsd: state.estimatedCostUsd }
      : typeof cost === "number"
        ? { estimatedCostUsd: cost }
        : {}),
    billingKnown: state?.billingKnown ?? known,
    ...(state?.quotaExhausted ? { quotaExhausted: true } : {}),
  };
}
