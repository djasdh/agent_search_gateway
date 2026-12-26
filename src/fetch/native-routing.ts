/**
 * 原生商业抓取源（native:*）路由、期限与记账。
 * 显式源置顶后，其余候选仅在确有多个可轮询时用独立游标排序，不推进自动轮询游标；
 * 预占后未出站（取消/无剩余时间）以 used:0 退回预扣；状态库异常返回 state_fault，
 * 由 service 记录脱敏故障并回退 Web；取消/总超时后不再发起新请求。
 */

import type { Secrets, Settings } from "../settings/index.js";
import { sourceFeedback, sourcePolicy } from "../sources/policy.js";
import type { SourceFeedback, SourcePolicy, SourceState } from "../sources/state.js";
import { ErrorCodes } from "../utils/errors.js";
import { raceWithAbort, startDeadline, type DeadlineHandle } from "../utils/timeout.js";
import { truncatedFlag } from "./native/shared.js";
import type { NativeFetchProvider, NativeFetchResult } from "./providers/native.js";

export const NATIVE_FETCH_SCOPE = "fetch:native";
export const NATIVE_EXPLICIT_SCOPE = "fetch:native:explicit";
export const WEB_RESERVE_RATIO = 0.25;

export type NativeSourceInvalidReason = "unknown" | "disabled" | "unavailable";
export type NativeStateStage = "status" | "order" | "reserve" | "settle";
export interface NativeAttemptFailure { id: string; code: string; reason: string }
export interface NativeCandidate { provider: NativeFetchProvider; policy: SourcePolicy }

export type NativeSelection =
  | { ok: true; explicit: boolean; candidates: NativeCandidate[] }
  | { ok: false; reason: NativeSourceInvalidReason }
  | { ok: false; stateFault: NativeStateStage };

export type NativeFetchRunResult =
  | { status: "success"; text: string; source: string; truncated?: boolean; attempts: NativeAttemptFailure[] }
  | { status: "failed"; attempts: NativeAttemptFailure[] }
  | { status: "invalid"; reason: NativeSourceInvalidReason }
  | { status: "state_fault"; stage: NativeStateStage }
  | { status: "canceled" }
  | { status: "timedOut" };

export interface SelectNativeCandidatesOptions {
  providers: readonly NativeFetchProvider[];
  explicitId?: string;
  settings: Settings;
  secrets: Secrets;
  state: SourceState;
}

export interface RunNativeFetchOptions {
  candidates: readonly NativeCandidate[];
  explicit: boolean;
  state: SourceState;
  deadline: DeadlineHandle;
  timeoutMs: number;
  url: URL;
  log?: ((message: string) => void) | undefined;
  warnStateFault?: ((stage: NativeStateStage) => void) | undefined;
}

export function isNativeSourceId(source: string): boolean {
  return source.startsWith("native:");
}

function orderCandidates(settings: Settings, state: SourceState, items: readonly NativeCandidate[], scope: string): NativeCandidate[] | "fault" {
  if (items.length <= 1) return [...items];
  try {
    return state.order(scope, items, settings.fetch.distribution);
  } catch {
    return "fault";
  }
}

function availableStatuses(state: SourceState, items: readonly NativeCandidate[]): Set<string> | "fault" {
  const available = new Set<string>();
  for (const item of items) {
    try {
      if (state.status(item.policy).available) available.add(item.provider.id);
    } catch {
      return "fault";
    }
  }
  return available;
}

function usableProvider(item: NativeCandidate): boolean {
  return item.provider.enabled && item.provider.available;
}

function matchExplicit(all: readonly NativeCandidate[], explicitId: string): NativeCandidate | NativeSourceInvalidReason {
  const matched = all.find((item) => item.provider.id === explicitId);
  if (!matched) return "unknown";
  if (!matched.provider.enabled) return "disabled";
  if (!matched.provider.available) return "unavailable";
  return matched;
}

function orderSelection(settings: Settings, state: SourceState, explicit: boolean, first: NativeCandidate | undefined, rest: readonly NativeCandidate[]): NativeSelection {
  if (explicit && rest.length <= 1) {
    return { ok: true, explicit, candidates: first ? [first, ...rest] : [...rest] };
  }
  const scope = explicit ? NATIVE_EXPLICIT_SCOPE : NATIVE_FETCH_SCOPE;
  const ordered = orderCandidates(settings, state, rest, scope);
  if (ordered === "fault") return { ok: false, stateFault: "order" };
  return { ok: true, explicit, candidates: first ? [first, ...ordered] : ordered };
}

function selectExplicit(all: readonly NativeCandidate[], explicitId: string, settings: Settings, state: SourceState): NativeSelection {
  const matched = matchExplicit(all, explicitId);
  if (typeof matched === "string") return { ok: false, reason: matched };
  const restPool = all.filter(usableProvider).filter((item) => item !== matched);
  const available = availableStatuses(state, [matched, ...restPool]);
  if (available === "fault") return { ok: false, stateFault: "status" };
  if (!available.has(matched.provider.id)) return { ok: false, reason: "unavailable" };
  const rest = restPool.filter((item) => available.has(item.provider.id));
  return orderSelection(settings, state, true, matched, rest);
}

/** 过滤并排序商业源候选；显式无效返回 reason，状态库异常返回 stateFault。 */
export function selectNativeCandidates(options: SelectNativeCandidatesOptions): NativeSelection {
  const { providers, explicitId, settings, secrets, state } = options;
  const all: NativeCandidate[] = providers.map((provider) => ({
    provider,
    policy: sourcePolicy(settings, secrets, "fetch", provider.id),
  }));
  if (explicitId !== undefined) return selectExplicit(all, explicitId, settings, state);
  const enabled = all.filter(usableProvider);
  const available = availableStatuses(state, enabled);
  if (available === "fault") return { ok: false, stateFault: "status" };
  const eligible = enabled.filter((item) => available.has(item.provider.id));
  return orderSelection(settings, state, false, undefined, eligible);
}

/** 单源本次可用预算；返回 0 表示剩余时间不足以保留 Web 预算，应停止商业源。 */
export function nativeAttemptBudgetMs(providerTimeoutMs: number, remainingMs: number, totalTimeoutMs: number): number {
  if (!(remainingMs > 0)) return 0;
  const usable = remainingMs - Math.max(1, Math.floor(totalTimeoutMs * WEB_RESERVE_RATIO));
  if (!(usable > 0)) return 0;
  const providerBudget = providerTimeoutMs > 0 ? providerTimeoutMs : usable;
  return Math.max(1, Math.floor(Math.min(providerBudget, usable)));
}

type AttemptOutcome =
  | { kind: "success"; text: string; source: string; truncated?: boolean }
  | { kind: "failure"; failure: NativeAttemptFailure }
  | { kind: "invalid" }
  | { kind: "state_fault"; stage: NativeStateStage }
  | { kind: "canceled" }
  | { kind: "timedOut" }
  | { kind: "skip" };

type AttemptContext = RunNativeFetchOptions & { candidate: NativeCandidate; explicitPreferred: boolean };

function deadlineKind(deadline: DeadlineHandle): "canceled" | "timedOut" {
  return deadline.canceled() ? "canceled" : "timedOut";
}

function settleOrFault(settle: (feedback: SourceFeedback) => void, feedback: SourceFeedback): AttemptOutcome | undefined {
  try {
    settle(feedback);
    return undefined;
  } catch {
    return { kind: "state_fault", stage: "settle" };
  }
}

function resultOutcome(result: NativeFetchResult, ctx: AttemptContext, policy: SourcePolicy, settle: (feedback: SourceFeedback) => void): AttemptOutcome {
  if (ctx.deadline.expired()) return settleOrFault(settle, {}) ?? { kind: deadlineKind(ctx.deadline) };
  if (result.ok) {
    // 已成功即止：结算故障只脱敏告警，保留正文与前面失败统计，不再回退 Web。
    if (settleOrFault(settle, sourceFeedback(policy, result.billing))) {
      ctx.warnStateFault?.("settle");
    }
    return {
      kind: "success",
      text: result.text,
      source: ctx.candidate.provider.id,
      ...truncatedFlag(result.truncated),
    };
  }
  return settleOrFault(settle, sourceFeedback(policy, result.billing, result.error)) ?? {
    kind: "failure",
    failure: { id: ctx.candidate.provider.id, code: result.code, reason: result.message },
  };
}

function throwOutcome(error: unknown, ctx: AttemptContext, settle: (feedback: SourceFeedback) => void, child: DeadlineHandle, budget: number): AttemptOutcome {
  if (ctx.deadline.expired()) return settleOrFault(settle, {}) ?? { kind: deadlineKind(ctx.deadline) };
  const fault = settleOrFault(settle, {});
  if (fault) return fault;
  const id = ctx.candidate.provider.id;
  if (child.timedOut()) {
    return { kind: "failure", failure: { id, code: ErrorCodes.FETCH_TIMEOUT, reason: `抓取超时 (>${budget}ms)` } };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { kind: "failure", failure: { id, code: ErrorCodes.FETCH_NETWORK, reason: message } };
}

async function dispatchAttempt(ctx: AttemptContext, policy: SourcePolicy, settle: (feedback: SourceFeedback) => void, budget: number): Promise<AttemptOutcome> {
  const remainingBudget = nativeAttemptBudgetMs(ctx.candidate.provider.timeoutMs, ctx.deadline.remainingMs(), ctx.timeoutMs);
  if (ctx.deadline.expired() || remainingBudget <= 0) {
    return settleOrFault(settle, { used: 0 }) ?? (ctx.deadline.expired() ? { kind: deadlineKind(ctx.deadline) } : { kind: "skip" });
  }
  const child = startDeadline(Math.min(budget, remainingBudget), ctx.deadline.signal);
  ctx.log?.(`fetch native attempt: ${ctx.candidate.provider.id} budget=${budget}ms`);
  try {
    const pending = Promise.resolve().then(() => ctx.candidate.provider.fetch(ctx.url, child.signal));
    const result = await raceWithAbort(pending, child.signal, child.timedOut);
    return resultOutcome(result, ctx, policy, settle);
  } catch (error) {
    return throwOutcome(error, ctx, settle, child, budget);
  } finally {
    child.dispose();
  }
}

async function attemptOnce(ctx: AttemptContext): Promise<AttemptOutcome> {
  const { provider, policy } = ctx.candidate;
  const budget = nativeAttemptBudgetMs(provider.timeoutMs, ctx.deadline.remainingMs(), ctx.timeoutMs);
  if (budget <= 0) return { kind: "skip" };
  let settle: ((feedback: SourceFeedback) => void) | undefined;
  try {
    settle = ctx.state.reserve(policy);
  } catch {
    return { kind: "state_fault", stage: "reserve" };
  }
  if (!settle) {
    if (ctx.explicitPreferred) return { kind: "invalid" };
    return { kind: "failure", failure: { id: provider.id, code: ErrorCodes.FETCH_SOURCE_INVALID, reason: "额度不足或暂不可用" } };
  }
  return await dispatchAttempt(ctx, policy, settle, budget);
}

function runResultFor(outcome: Exclude<AttemptOutcome, { kind: "failure" } | { kind: "skip" }>, attempts: NativeAttemptFailure[]): NativeFetchRunResult {
  if (outcome.kind === "success") {
    return {
      status: "success",
      text: outcome.text,
      source: outcome.source,
      ...truncatedFlag(outcome.truncated),
      attempts,
    };
  }
  if (outcome.kind === "invalid") return { status: "invalid", reason: "unavailable" };
  if (outcome.kind === "state_fault") return { status: "state_fault", stage: outcome.stage };
  return { status: outcome.kind };
}

/** 按候选顺序尝试商业源；失败（含业务拒绝）继续下一源，全部失败返回 attempts。 */
export async function runNativeFetchAttempts(options: RunNativeFetchOptions): Promise<NativeFetchRunResult> {
  const attempts: NativeAttemptFailure[] = [];
  for (const [index, candidate] of options.candidates.entries()) {
    const outcome = await attemptOnce({ ...options, candidate, explicitPreferred: options.explicit && index === 0 });
    if (outcome.kind === "skip") break;
    if (outcome.kind === "failure") {
      attempts.push(outcome.failure);
      continue;
    }
    return runResultFor(outcome, attempts);
  }
  if (options.deadline.expired()) return { status: deadlineKind(options.deadline) };
  return { status: "failed", attempts };
}
