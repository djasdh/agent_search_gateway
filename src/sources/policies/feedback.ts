/** 真实搜索/抓取 billing 与错误事实 → SourceFeedback 的纯函数提取。 */
import type { GatewayBillingInfo } from "../../engines/provider.js";
import type { SourceFeedback, SourcePolicy } from "../state.js";

const DEFAULT_RETRY_MS = 86_400_000;

export function usedFromBilling(unit: string, billing?: GatewayBillingInfo): number | undefined {
  if (!billing) return undefined;
  const wanted = unit.trim().toLowerCase();
  const matches = (billing.usage ?? []).filter((item) => item.unit.trim().toLowerCase() === wanted);
  if (matches.length > 0) return matches.reduce((sum, item) => sum + item.amount, 0);
  if (wanted === "requests") return billing.upstreamCalls;
  return billing.cost?.currency.trim().toLowerCase() === wanted ? billing.cost.amount : undefined;
}

function positiveDelay(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isExhausted(error?: { quotaExhausted?: boolean; category?: string }): boolean {
  return error?.quotaExhausted === true || error?.category === "quota_exhausted";
}

function isRateLimited(error?: { category?: string }): boolean {
  return error?.category === "rate_limited";
}

function exhaustedFields(p: SourcePolicy, wait?: number): Partial<SourceFeedback> {
  return { exhausted: true, retryAfterMs: wait ?? positiveDelay(p.retryMs) ?? DEFAULT_RETRY_MS };
}

export function retryFields(
  p: SourcePolicy,
  error?: { quotaExhausted?: boolean; category?: string; retryAfterMs?: number },
): Partial<SourceFeedback> {
  const wait = positiveDelay(error?.retryAfterMs);
  if (isExhausted(error)) return exhaustedFields(p, wait);
  return isRateLimited(error) && wait !== undefined ? { retryAfterMs: wait } : {};
}
