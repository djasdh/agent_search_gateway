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
  private finishInFlight(state: AccountState, sourceId: string, now: number): void {
    state.inFlight = Math.max(0, state.inFlight - 1);
    this.sourceInFlight.set(sourceId, Math.max(0, (this.sourceInFlight.get(sourceId) ?? 1) - 1));
    state.updatedAt = now;
  }

  private applySuccess(state: AccountState, now: number): void {
    state.consecutiveFailures = 0;
    state.health = state.quotaExhausted ? "quota_exhausted" : "ok";
    if (state.cooldownUntil !== undefined && state.cooldownUntil <= now) {
      state.cooldownUntil = undefined;
      state.cooldownReason = undefined;
    }
  }

  private applyFailure(state: AccountState, err: GatewaySearchError, now: number): void {
    state.consecutiveFailures += 1;
    state.lastError = errorRecord(err);
    if (isQuotaError(err)) {
      applyQuotaExhausted(state, err.message);
      return;
    }
    if (isRateLimited(err)) {
      applyRateLimited(state, err, now);
      return;
    }
    state.health = "degraded";
  }

  endCall(
    account: string,
    sourceId: string,
    result: GatewaySearchResult,
    now = Date.now(),
  ): void {
    const state = this.accountState(account);
    this.finishInFlight(state, sourceId, now);
    this.applyBilling(state, result.billing);
    if (result.ok) this.applySuccess(state, now);
    else this.applyFailure(state, result.error, now);
  }

  inFlightFor(sourceId: string): number {
    return this.sourceInFlight.get(sourceId) ?? 0;
  }

  snapshot(): AccountState[] {
    return [...this.accounts.values()].map((state) => ({ ...state }));
  }

  private applyBilling(state: AccountState, billing?: GatewayBillingInfo): void {
    if (!billing) return;
    applyBilledCalls(state, billing.billedCalls);
    applyEstimatedCost(state, billing.estimatedCostUsd);
    if (billing.billingKnown === true) state.billingKnown = true;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function errorRecord(err: GatewaySearchError): NonNullable<AccountState["lastError"]> {
  return {
    kind: err.kind,
    message: err.message,
    ...(err.status !== undefined ? { status: err.status } : {}),
    ...(err.upstreamCode ? { upstreamCode: err.upstreamCode } : {}),
  };
}

function isQuotaError(err: GatewaySearchError): boolean {
  // 不得仅凭 HTTP 429 推断月度额度耗尽；额度耗尽需要上游明确标记（或支付必需）。
  return err.quotaExhausted === true || err.status === 402;
}

function applyQuotaExhausted(state: AccountState, message: string): void {
  state.quotaExhausted = true;
  state.quotaReason = message || "上游额度/支付耗尽";
  state.health = "quota_exhausted";
}

function applyRateLimited(state: AccountState, err: GatewaySearchError, now: number): void {
  const wait = err.retryAfterMs !== undefined && err.retryAfterMs >= 0 ? err.retryAfterMs : 60_000;
  state.cooldownUntil = now + wait;
  state.cooldownReason = err.message || "上游限流";
  state.health = "rate_limited";
}

function applyBilledCalls(state: AccountState, billedCalls: number | undefined): void {
  if (!isFiniteNumber(billedCalls)) return;
  state.billedCalls = (state.billedCalls ?? 0) + billedCalls;
  state.billingKnown = true;
}

function applyEstimatedCost(state: AccountState, estimatedCostUsd: number | undefined): void {
  if (!isFiniteNumber(estimatedCostUsd)) return;
  state.estimatedCostUsd = (state.estimatedCostUsd ?? 0) + estimatedCostUsd;
}

export function isRateLimited(err: GatewaySearchError): boolean {
  if (err.status === 429) return true;
  if (typeof err.retryAfterMs === "number" && err.retryAfterMs >= 0) return true;
  const code = (err.upstreamCode ?? "").toUpperCase();
  return code.includes("RATE_LIMIT") || code.includes("TOO_MANY_REQUESTS");
}

function billingKnownFor(
  billing: GatewayBillingInfo | undefined,
  billed: number | undefined,
  cost: number | undefined,
): boolean {
  return billing?.billingKnown === true || isFiniteNumber(billed) || isFiniteNumber(cost);
}

function billingAmounts(
  billed: number | undefined,
  cost: number | undefined,
): { billedCalls?: number; estimatedCostUsd?: number } {
  return {
    ...(isFiniteNumber(billed) ? { billedCalls: billed } : {}),
    ...(isFiniteNumber(cost) ? { estimatedCostUsd: cost } : {}),
  };
}

/** 从结果提取计费度量（供 SearchMetrics 源级记录）。 */
export function billingMetric(result: GatewaySearchResult): {
  calls: number;
  billedCalls?: number;
  estimatedCostUsd?: number;
  billingKnown: boolean;
  quotaExhausted?: boolean;
} {
  const billing = result.billing;
  const billed = billing?.billedCalls;
  const cost = billing?.estimatedCostUsd;
  return {
    calls: 1,
    ...billingAmounts(billed, cost),
    billingKnown: billingKnownFor(billing, billed, cost),
  };
}
