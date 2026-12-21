/**
 * 单源执行器：正式调度器与 Bench 单源共用同一条执行路径。
 *
 * 只负责单个源的执行边界：源级并发槽、统一预算与取消、超时、公网图片按需准备、
 * 结果校验与清洗、当次错误分类与用量归一化。调度顺序、批次与兜底由 scheduler 决定。
 */

import type {
  EngineProvider,
  EngineRuntime,
  GatewaySearchError,
  GatewaySearchResult,
  SearchDisplay,
  SearchPreparation,
  SourceSearchOptions,
} from "../engines/provider.js";
import type { SourceDescriptor } from "../engines/source-catalog.js";
import { engineLabelsFor } from "../engines/trusted-labels.js";
import type { SearchSettings } from "../settings/index.js";
import type { CleanResult } from "./clean.js";
import { normalizeCategory } from "./categories.js";
import { abortError, raceWithAbort, refreshDeadline } from "../utils/timeout.js";
import { normalizeSourceError } from "./source-error.js";
import { normalizeResultBilling } from "./billing.js";
import { resolveSourceRecall } from "./recall.js";
import { validateResult } from "./candidate.js";
import type { SourceExecutionMetric, SourceMetricStatus } from "./metrics.js";
import { Semaphore } from "../utils/semaphore.js";
import type { SchedulerDeps, SchedulerRequest, ScheduledSourceOutcome } from "./scheduler.js";
import type { BudgetChild } from "./budget.js";
import {
  reserveSearchSource,
  searchSourcePolicy,
  settleSourceQuota,
  sourceUnavailableReason,
  type SourceReservation,
} from "./source-quota.js";
import type { SourcePolicy } from "../sources/state.js";

type SuccessfulSearchResult = Extract<GatewaySearchResult, { ok: true }>;
type FailedSearchResult = Extract<GatewaySearchResult, { ok: false }>;
type PrepareSearch = NonNullable<EngineProvider["prepareSearch"]>;

type PrepareDecision =
  | { kind: "continue" }
  | { kind: "stop"; skipReason: string }
  | { kind: "invalid"; message: string };

/** 单源请求级上下文，贯穿准备、排队与调用阶段。 */
interface SourceRun {
  source: SourceDescriptor;
  req: SchedulerRequest;
  deps: SchedulerDeps;
  metric: SourceExecutionMetric;
  batch: number;
}

/** 已取得槽位、进入超时/调用阶段的状态。 */
interface PreparedSourceCall extends SourceRun {
  callTimeout: number;
  callChild: BudgetChild;
  options: SourceSearchOptions;
  query: string;
  runtime?: EngineRuntime;
  note?: string;
  engineLabels?: string[][];
}

interface FinalizedCallResult {
  result: GatewaySearchResult;
  cleaned: CleanResult;
  display?: SearchDisplay;
}

/** 只读取显式自有配置项，避免 constructor/__proto__ 等继承属性被当成配置值。 */
function ownEntry<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  if (!record || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}

function firstCategoryTimeout(
  settings: SearchSettings,
  categories: readonly string[],
): number | undefined {
  for (const category of categories) {
    const configured =
      ownEntry(settings.category_timeout_ms, category) ??
      ownEntry(settings.category_timeout_ms, normalizeCategory(category));
    if (configured !== undefined) return configured;
  }
  return undefined;
}

/** 响应级展示元数据：逐条 items 已由 page.results + display.items 表达，不重复回传。 */
function responseDisplayOf(display: SearchDisplay | undefined): SearchDisplay | undefined {
  if (!display) return undefined;
  const { items: _items, ...metadata } = display;
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function markSkipped(run: SourceRun, reason: string): void {
  run.metric.status = "skipped";
  run.metric.skipReason = reason;
}

/** 取消优先；否则标记为超时，并写入对应的阶段原因。 */
function markTimeoutOrCancel(run: SourceRun, reason: string): void {
  const budget = run.deps.budget;
  if (budget.canceled) {
    run.metric.status = "cancelled";
    run.metric.skipReason = "cancelled";
    return;
  }
  run.metric.status = "timeout";
  run.metric.skipReason = reason;
}

function markBudgetUnavailable(run: SourceRun): boolean {
  const { metric } = run;
  const budget = run.deps.budget;
  if (budget.canceled) {
    metric.status = "cancelled";
    metric.skipReason = "cancelled";
    return true;
  }
  if (budget.exhausted) {
    metric.status = "not_triggered";
    metric.skipReason = "budget_exhausted";
    return true;
  }
  return false;
}

function unavailableReason(source: SourceDescriptor): string | undefined {
  if (source.enabled && source.available && !source.skipReason) return undefined;
  return source.skipReason ?? (source.enabled ? "unavailable" : "disabled");
}

function ineligibleReason(source: SourceDescriptor, req: SchedulerRequest): string | undefined {
  const unavailable = unavailableReason(source);
  if (unavailable !== undefined) return unavailable;
  if (!source.provider?.runtime) return "no_runtime";
  if (source.requiresPublicImage && req.imageNeedsPublish && !req.publicImageUrl) {
    return "image_not_published";
  }
  return undefined;
}

function skipBeforeQueue(run: SourceRun): boolean {
  const { source, req, metric } = run;
  if (metric.skipReason) return true;
  const reason = ineligibleReason(source, req);
  if (reason !== undefined) {
    markSkipped(run, reason);
    return true;
  }
  return markBudgetUnavailable(run);
}

/** 解析源级并发槽限额与键，优先按源 id，其次共享账户，再其次源名。 */
function sourceSemaphore(run: SourceRun): Semaphore {
  const { source, deps } = run;
  const concurrency = deps.settings.source_concurrency;
  let limit = deps.settings.source_max_concurrent ?? 2;
  let key = `source:${source.id}`;
  const byId = ownEntry(concurrency, source.id);
  const byAccount = ownEntry(concurrency, source.account);
  const byName = ownEntry(concurrency, source.name);
  if (byId !== undefined) {
    limit = byId;
  } else if (byAccount !== undefined) {
    limit = byAccount;
    key = `account:${source.account}`;
  } else if (byName !== undefined) {
    limit = byName;
    key = `name:${source.name}`;
  }
  const existing = deps.sourceSemaphores.get(key);
  if (existing) return existing;
  const created = new Semaphore(limit);
  deps.sourceSemaphores.set(key, created);
  return created;
}

async function acquireSourceSlot(
  run: SourceRun,
  semaphore: Semaphore,
): Promise<(() => void) | undefined> {
  const budget = run.deps.budget;
  const { metric } = run;
  const tQueue = performance.now();
  const queueChild = budget.child(budget.remainingMs());
  try {
    if (budget.canceled) throw abortError(false);
    if (budget.exhausted) throw abortError(true);
    const release = await semaphore.acquire(queueChild.signal);
    queueChild.dispose();
    metric.queueMs = performance.now() - tQueue;
    return release;
  } catch {
    queueChild.dispose();
    metric.queueMs = performance.now() - tQueue;
    if (!budget.canceled && (budget.exhausted || queueChild.timedOut())) {
      metric.status = "not_triggered";
      metric.skipReason = "budget_exhausted";
      return undefined;
    }
    metric.status = "cancelled";
    metric.skipReason = "cancelled";
    return undefined;
  }
}

function readConfiguredTimeout(run: SourceRun): number {
  const { source, req, deps } = run;
  const providerTimeout =
    source.timeoutMs ?? source.provider?.timeoutMs?.(deps.providerCtx);
  return (
    firstCategoryTimeout(deps.settings, req.categories) ??
    providerTimeout ??
    deps.settings.request_timeout_ms
  );
}

function resolveCallTimeout(run: SourceRun): number | undefined {
  let configuredTimeout: number;
  try {
    configuredTimeout = readConfiguredTimeout(run);
    if (!Number.isFinite(configuredTimeout) || configuredTimeout <= 0) throw new Error("超时配置无效");
  } catch {
    const { source, metric } = run;
    metric.status = "skipped";
    metric.skipReason = "unavailable";
    metric.error = { kind: "invalid", source: source.id, message: `源 ${source.id} 的超时配置无效` };
    return undefined;
  }
  return Math.max(1, Math.min(configuredTimeout, run.deps.budget.remainingMs()));
}

function applyRecallLimit(run: SourceRun): number | undefined {
  const { source, req, deps, metric } = run;
  const wanted = normalizeCategory(req.categories[0] ?? "");
  const category = source.capabilities.find((cap) => cap.category === wanted);
  const limit = resolveSourceRecall(category?.recall, req.recallLimit, deps.settings.recall_limit);
  if (limit !== undefined) metric.recallLimit = limit;
  return limit;
}

function recordPrepareNote(call: PreparedSourceCall, note: string | undefined): void {
  if (typeof note === "string" && note.length > 0) call.note = note;
}

function applyPrepareOutcome(
  call: PreparedSourceCall,
  outcome: SearchPreparation,
): PrepareDecision {
  recordPrepareNote(call, outcome.note);
  if (typeof outcome.skipReason === "string" && outcome.skipReason.length > 0) {
    return { kind: "stop", skipReason: outcome.skipReason };
  }
  if (typeof outcome.invalid === "string" && outcome.invalid.length > 0) {
    return { kind: "invalid", message: outcome.invalid };
  }
  if (outcome.runtime) call.runtime = outcome.runtime;
  return { kind: "continue" };
}

async function loadPreparedOutcome(
  call: PreparedSourceCall,
  prepareSearch: PrepareSearch,
): Promise<SearchPreparation | undefined> {
  try {
    const raw = await raceWithAbort(
      Promise.resolve(prepareSearch(call.options, call.deps.providerCtx)),
      call.callChild.signal,
      call.callChild.timedOut,
    );
    if (callStopped(call)) {
      call.callChild.dispose();
      markTimeoutOrCancel(call, "budget_exhausted");
      return undefined;
    }
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    call.callChild.dispose();
    markTimeoutOrCancel(call, "timeout");
    return undefined;
  }
}

async function prepareSourceRuntime(call: PreparedSourceCall): Promise<PrepareDecision> {
  const prepareSearch = call.source.provider?.prepareSearch;
  if (!prepareSearch) return { kind: "continue" };
  const outcome = await loadPreparedOutcome(call, prepareSearch);
  if (!outcome) return { kind: "stop", skipReason: call.metric.skipReason ?? "timeout" };
  const decision = applyPrepareOutcome(call, outcome);
  if (decision.kind === "stop") {
    call.callChild.dispose();
    markSkipped(call, decision.skipReason);
  } else if (decision.kind === "invalid") {
    call.callChild.dispose();
  }
  return decision;
}

async function resolvePublicImageQuery(call: PreparedSourceCall): Promise<boolean> {
  const { source, req, callChild } = call;
  if (!source.requiresPublicImage || !req.imageNeedsPublish) return true;
  if (!req.publicImageUrl) {
    markSkipped(call, "image_not_published");
    return false;
  }
  try {
    const resolved = await raceWithAbort(
      req.publicImageUrl(),
      callChild.signal,
      callChild.timedOut,
    );
    if (resolved === undefined) {
      callChild.dispose();
      markSkipped(call, "image_not_published");
      return false;
    }
    call.query = resolved;
    return true;
  } catch {
    callChild.dispose();
    markTimeoutOrCancel(call, "timeout");
    return false;
  }
}

/** 同步刷新子信号期限并判断调用是否已因超时/取消终止。 */
function callStopped(call: PreparedSourceCall): boolean {
  refreshDeadline(call.callChild.signal);
  return (
    call.deps.budget.canceled ||
    call.callChild.timedOut() ||
    call.callChild.signal.aborted
  );
}

function throwIfCallStopped(call: PreparedSourceCall): void {
  refreshDeadline(call.callChild.signal);
  if (call.deps.budget.canceled) throw abortError(false);
  if (call.callChild.timedOut() || call.callChild.signal.aborted) throw abortError(true);
}

function callOutcomeWasAborted(call: PreparedSourceCall, err: unknown): boolean {
  if (call.callChild.timedOut()) return true;
  if (call.deps.budget.timedOut) return true;
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

function buildCallError(
  call: PreparedSourceCall,
  err: unknown,
  startedPerf: number,
): GatewaySearchResult {
  const { source, callTimeout } = call;
  const budget = call.deps.budget;
  const canceled = budget.canceled && !budget.timedOut;
  const aborted = callOutcomeWasAborted(call, err);
  const latencyMs = Math.max(0, Math.round(performance.now() - startedPerf));
  if (canceled || aborted) {
    return {
      ok: false,
      error: {
        kind: "timeout",
        message: canceled
          ? `${source.displayName} 请求已取消`
          : `${source.displayName} 请求超时（>${callTimeout}ms）`,
        source: source.id,
        retryable: !canceled,
        ...(canceled ? { category: "cancelled" as const } : {}),
      },
      latencyMs,
    };
  }
  return {
    ok: false,
    error: { kind: "api", message: errorMessage(err), source: source.id },
    latencyMs,
  };
}

function runtimeForCall(call: PreparedSourceCall): EngineRuntime | undefined {
  if (call.runtime) return call.runtime;
  return call.source.provider?.runtime;
}

async function invokeSourceOnce(
  call: PreparedSourceCall,
  startedPerf: number,
  outbound: { started: boolean },
): Promise<GatewaySearchResult> {
  try {
    const runtime = runtimeForCall(call);
    if (!runtime) throw new Error(`源 ${call.source.id} 缺少执行实现`);
    const pending = Promise.resolve(runtime.search(call.query, call.options, call.deps.providerCtx));
    outbound.started = true;
    const raw = await raceWithAbort(pending, call.callChild.signal, call.callChild.timedOut);
    call.engineLabels = engineLabelsFor(raw);
    const result = validateResult(raw, call.source, call.deps.objectPlugins);
    throwIfCallStopped(call);
    return result;
  } catch (err) {
    return buildCallError(call, err, startedPerf);
  } finally {
    call.callChild.dispose();
  }
}

function normalizeCallResult(
  call: PreparedSourceCall,
  rawResult: GatewaySearchResult,
): GatewaySearchResult {
  let result = rawResult;
  if (!result.ok) {
    result = { ...result, error: normalizeSourceError(result.error, call.source.id) };
  }
  const normalized = normalizeResultBilling(result, call.source.id);
  if (normalized.result.billing !== undefined) {
    call.metric.billing = normalized.result.billing;
  }
  call.metric.billingDiagnostics = normalized.diagnostics;
  return normalized.result;
}

function cleanSuccessfulResult(
  call: PreparedSourceCall,
  result: SuccessfulSearchResult,
): { cleaned: CleanResult; display: SearchDisplay | undefined } {
  const { source, deps, metric } = call;
  metric.rawCount = result.results.length;
  const display = responseDisplayOf(result.display);
  let cleaned: CleanResult = { results: [], blockedCount: 0 };
  try {
    cleaned = deps.clean(source.id, result, call.engineLabels);
  } catch (err) {
    deps.logger.warn(`源 ${source.id} 结果清洗失败：${errorMessage(err)}`);
    cleaned = { results: [], blockedCount: 0 };
  }
  metric.cleanedCount = cleaned.results.length;
  metric.status = cleaned.results.length > 0 ? "success" : "empty";
  return { cleaned, display };
}

function failureStatus(call: PreparedSourceCall, err: FailedSearchResult["error"]): SourceMetricStatus {
  const budget = call.deps.budget;
  if (budget.canceled && !budget.timedOut) return "cancelled";
  const timedOut =
    err.kind === "timeout" ||
    err.category === "timeout" ||
    call.callChild.timedOut() ||
    budget.timedOut;
  return timedOut ? "timeout" : "failed";
}

function finalizeCallResult(
  call: PreparedSourceCall,
  result: GatewaySearchResult,
): FinalizedCallResult {
  if (!result.ok) {
    const { metric } = call;
    metric.rawCount = 0;
    metric.cleanedCount = 0;
    metric.error = result.error;
    metric.status = failureStatus(call, result.error);
    return { result, cleaned: { results: [], blockedCount: 0 } };
  }
  const cleaned = cleanSuccessfulResult(call, result);
  return { result, cleaned: cleaned.cleaned, display: cleaned.display };
}

function buildOutcome(
  call: PreparedSourceCall,
  finalized: FinalizedCallResult,
): ScheduledSourceOutcome {
  const { result, cleaned, display } = finalized;
  const { source, metric, batch } = call;
  return {
    sourceId: source.id,
    displayName: source.displayName,
    role: metric.role,
    batch,
    ok: result.ok,
    cleaned,
    rawCount: metric.rawCount ?? 0,
    latencyMs: result.latencyMs,
    ...(result.ok ? {} : { error: result.error }),
    metric,
    ...(display ? { display } : {}),
    ...(call.note ? { note: call.note } : {}),
  };
}

function logSourceOutcome(call: PreparedSourceCall): void {
  const { source, metric, batch, deps } = call;
  deps.logger.debug(
    `source ${source.id} (${metric.role}${batch ? `#${batch}` : ""}): ${metric.status} raw=${metric.rawCount ?? 0} cleaned=${metric.cleanedCount ?? 0} call=${metric.callMs ?? 0}ms`,
  );
}

async function completeSourceCall(
  call: PreparedSourceCall,
  reservation: SourceReservation,
  outbound: { started: boolean },
): Promise<ScheduledSourceOutcome> {
  const { req, metric } = call;
  metric.called = true;
  metric.status = "failed";
  const startedPerf = performance.now();
  metric.startedAtMs = startedPerf - req.requestStartMs;

  const rawResult = await invokeSourceOnce(call, startedPerf, outbound);
  const endedPerf = performance.now();
  metric.endedAtMs = endedPerf - req.requestStartMs;
  metric.callMs = Math.round((endedPerf - startedPerf) * 100) / 100;

  const result = normalizeCallResult(call, rawResult);
  const finalized = finalizeCallResult(call, result);
  if (outbound.started) settleSourceQuota(reservation, result);
  else reservation.settle({ used: 0 });
  const outcome = buildOutcome(call, finalized);
  logSourceOutcome(call);
  return outcome;
}

async function runReservedCall(
  call: PreparedSourceCall,
  reservation: SourceReservation,
): Promise<ScheduledSourceOutcome> {
  const outbound = { started: false };
  try {
    return await completeSourceCall(call, reservation, outbound);
  } catch (err) {
    // 未真正出站的异常退回本次预扣；已出站异常保留预扣，由状态层按需结算。
    if (!outbound.started) reservation.settle({ used: 0 });
    throw err;
  }
}

function scopeOption(
  scope: SourceSearchOptions["scope"],
): Pick<SourceSearchOptions, "scope"> {
  return scope === undefined ? {} : { scope };
}

function createPreparedCall(run: SourceRun, callTimeout: number): PreparedSourceCall {
  const callChild = run.deps.budget.child(callTimeout);
  const recallLimit = applyRecallLimit(run);
  const options: SourceSearchOptions = {
    ...(recallLimit !== undefined ? { recallLimit } : {}),
    categories: [...run.req.categories],
    signal: callChild.signal,
    ...scopeOption(run.req.scope),
    ...(run.req.language !== undefined ? { language: run.req.language } : {}),
    ...(run.req.safeSearch !== undefined ? { safesearch: run.req.safeSearch } : {}),
  };
  return {
    ...run,
    callTimeout,
    callChild,
    options,
    query: run.req.query,
  };
}

function invalidPreparedOutcome(
  call: PreparedSourceCall,
  message: string,
): ScheduledSourceOutcome {
  const error: GatewaySearchError = {
    kind: "invalid",
    message,
    source: call.source.id,
    category: "invalid_request",
    retryable: false,
  };
  const { metric } = call;
  metric.status = "failed";
  metric.rawCount = 0;
  metric.cleanedCount = 0;
  metric.error = error;
  logSourceOutcome(call);
  return {
    sourceId: call.source.id,
    displayName: call.source.displayName,
    role: metric.role,
    batch: call.batch,
    ok: false,
    cleaned: { results: [], blockedCount: 0 },
    rawCount: 0,
    latencyMs: 0,
    error,
    metric,
    ...(call.note ? { note: call.note } : {}),
  };
}

function reserveAfterPrepare(
  run: SourceRun,
  call: PreparedSourceCall,
  policy: SourcePolicy,
): SourceReservation | undefined {
  const reserved = reserveSearchSource(run.deps.sourceState, policy);
  if (!reserved.ok) {
    call.callChild.dispose();
    markSkipped(run, reserved.skipReason);
    return undefined;
  }
  return reserved.reservation;
}

interface StartedCall {
  call: PreparedSourceCall;
  policy: SourcePolicy;
}

function startSourceCall(run: SourceRun): StartedCall | undefined {
  if (markBudgetUnavailable(run)) return undefined;
  const callTimeout = resolveCallTimeout(run);
  if (callTimeout === undefined) return undefined;

  const call = createPreparedCall(run, callTimeout);
  const policy = searchSourcePolicy(run.deps.settingsDeps, run.source.id, call.options.recallLimit);
  // 已知耗尽/冷却时不再发起包括配置探测在内的任何上游请求。
  const earlyReason = sourceUnavailableReason(run.deps.sourceState, policy);
  if (earlyReason !== undefined) {
    call.callChild.dispose();
    markSkipped(run, earlyReason);
    return undefined;
  }
  return { call, policy };
}

function handlePrepareDecision(
  call: PreparedSourceCall,
  prepared: PrepareDecision,
): ScheduledSourceOutcome | undefined {
  if (prepared.kind === "invalid") return invalidPreparedOutcome(call, prepared.message);
  return undefined;
}

function stopAfterPrepare(call: PreparedSourceCall): undefined {
  call.callChild.dispose();
  markTimeoutOrCancel(call, "budget_exhausted");
  return undefined;
}

async function reserveAndExecute(
  run: SourceRun,
  started: StartedCall,
): Promise<ScheduledSourceOutcome | undefined> {
  const reservation = reserveAfterPrepare(run, started.call, started.policy);
  if (reservation === undefined) return undefined;
  // 预占后再次确认取消/预算：一旦已停止则不发起出站并退回本次预扣。
  if (callStopped(started.call)) {
    started.call.callChild.dispose();
    reservation.settle({ used: 0 });
    markTimeoutOrCancel(started.call, "budget_exhausted");
    return undefined;
  }
  return runReservedCall(started.call, reservation);
}

async function executeWithSlot(run: SourceRun): Promise<ScheduledSourceOutcome | undefined> {
  const started = startSourceCall(run);
  if (started === undefined) return undefined;
  const prepared = await prepareSourceRuntime(started.call);
  if (prepared.kind !== "continue") return handlePrepareDecision(started.call, prepared);
  if (!(await resolvePublicImageQuery(started.call))) return undefined;
  if (callStopped(started.call)) return stopAfterPrepare(started.call);
  return reserveAndExecute(run, started);
}

/**
 * 执行单个源一次，并把过程观测写回 metric。
 * 未实际调用（跳过/预算耗尽/取消）时返回 undefined；调用过则返回结果/失败 outcome。
 * 请求时间线统一按 req.requestStartMs 记录。
 */
export async function executeSingleSource(
  source: SourceDescriptor,
  req: SchedulerRequest,
  deps: SchedulerDeps,
  metric: SourceExecutionMetric,
): Promise<ScheduledSourceOutcome | undefined> {
  const run: SourceRun = { source, req, deps, metric, batch: metric.batch ?? 0 };
  if (skipBeforeQueue(run)) return undefined;

  const semaphore = sourceSemaphore(run);
  const release = await acquireSourceSlot(run, semaphore);
  if (!release) return undefined;
  try {
    return await executeWithSlot(run);
  } finally {
    release();
  }
}
