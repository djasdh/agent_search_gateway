/**
 * 单源执行器：正式调度器与 Bench 单源共用同一条执行路径。
 *
 * 只负责单个源的执行边界：状态/限流与计费、源级并发槽、统一预算与取消、超时、
 * SearXNG 范围注入、结果校验与清洗。调度顺序、批次与兜底由 scheduler 决定。
 */

import type {
  EngineRuntime,
  GatewaySearchResult,
  SearchDisplay,
  SourceSearchOptions,
} from "../engines/provider.js";
import type { SourceDescriptor } from "../engines/source-catalog.js";
import type { SearchSettings, SearxngSettings } from "../settings/index.js";
import type { CleanResult } from "./clean.js";
import { abortError, raceWithAbort, refreshDeadline } from "../utils/timeout.js";
import { billingMetric } from "./source-state.js";
import { resolveSourceRecall } from "./recall.js";
import { restrictSearxngRequest } from "../engines/searxng-policy.js";
import { createSearxngRuntime, type SearxngRuntimeInput } from "../engines/providers/searxng.js";
import { validateResult } from "./candidate.js";
import type { SourceExecutionMetric, SourceMetricStatus } from "./metrics.js";
import { Semaphore } from "../utils/semaphore.js";
import type { SchedulerDeps, SchedulerRequest, ScheduledSourceOutcome } from "./scheduler.js";
import type { BudgetChild } from "./budget.js";

type SearxngRestriction = ReturnType<typeof restrictSearxngRequest>;
type SuccessfulSearchResult = Extract<GatewaySearchResult, { ok: true }>;
type FailedSearchResult = Extract<GatewaySearchResult, { ok: false }>;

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
  searxng: { scope: SearxngRestriction; query: string };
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

export function searxngTimeoutForCategory(
  settings: SearchSettings,
  searxng: SearxngSettings,
  categories: string[],
): number {
  for (const category of categories) {
    const configured = ownEntry(settings.category_timeout_ms, category);
    if (configured !== undefined) return configured;
  }
  return searxng.timeout_ms;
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

function applySourceRole(run: SourceRun): void {
  const { source, metric } = run;
  const role = source.isSearxng ? "searxng" : metric.role;
  if (role !== metric.role) metric.role = role;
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

function applyStateSkip(run: SourceRun): boolean {
  const skip = run.deps.state.check(run.source.account, Date.now());
  if (!skip) return false;
  const { metric } = run;
  metric.status = "skipped";
  metric.skipReason = skip.reason;
  const base = { kind: skip.reason, message: skip.message };
  metric.error =
    skip.retryAfterMs === undefined
      ? base
      : {
          ...base,
          retryAfterMs: skip.retryAfterMs,
          retryable: skip.reason === "rate_limited",
        };
  return true;
}

function unavailableReason(source: SourceDescriptor): string | undefined {
  if (source.enabled && source.available && !source.skipReason) return undefined;
  return source.skipReason ?? (source.enabled ? "unavailable" : "disabled");
}

function ineligibleReason(source: SourceDescriptor, req: SchedulerRequest): string | undefined {
  const unavailable = unavailableReason(source);
  if (unavailable !== undefined) return unavailable;
  if (source.isSearxng) {
    return req.disableSearxng ? "image_not_published" : undefined;
  }
  return source.provider?.runtime ? undefined : "no_runtime";
}

function skipBeforeQueue(run: SourceRun): boolean {
  const { source, req, metric } = run;
  if (metric.skipReason && metric.skipReason !== "rate_limited" && metric.skipReason !== "quota_exhausted") {
    return true;
  }
  if (applyStateSkip(run)) return true;
  const reason = ineligibleReason(source, req);
  if (reason !== undefined) {
    markSkipped(run, reason);
    return true;
  }
  if (markBudgetUnavailable(run)) return true;
  return false;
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
  const provider = source.provider;
  if (source.isSearxng || !provider) {
    return searxngTimeoutForCategory(deps.settings, deps.searxng, req.categories);
  }
  return provider.timeoutMs?.(deps.providerCtx) ?? deps.settings.request_timeout_ms;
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
  const category = source.capabilities.find((cap) => cap.category === req.categories[0]);
  // SearXNG 普通/具名/未知类别统一按 page 处理：没有匹配能力的未知类别也不补默认召回量。
  const capability = category?.recall ?? (source.isSearxng ? { mode: "page" as const } : undefined);
  const limit = resolveSourceRecall(capability, req.recallLimit, deps.settings.recall_limit);
  if (limit !== undefined) metric.recallLimit = limit;
  return limit;
}

type SearxngScopeLoad =
  | { ok: true; scope: SearxngRestriction }
  | { ok: false };

async function loadSearxngScope(call: PreparedSourceCall): Promise<SearxngScopeLoad> {
  const { source, req, deps, callChild } = call;
  try {
    // 先确认存在可用的免费引擎范围，再触发本地图公网发布。
    const config = await raceWithAbort(deps.prepareSearxng(), callChild.signal);
    const engineSpec = source.searxngEngine ?? req.searxngEngines?.join(",");
    const categorySpec = source.searxngEngine ? undefined : req.searxngCategories;
    return { ok: true, scope: restrictSearxngRequest(config, engineSpec, categorySpec) };
  } catch {
    return { ok: false };
  }
}

async function resolveSearxngQuery(
  call: PreparedSourceCall,
  scope: SearxngRestriction,
): Promise<{ scope: SearxngRestriction; query: string } | undefined> {
  const { req, callChild } = call;
  if (!req.queryForSearxng) return { scope, query: req.query };
  try {
    const resolved = await raceWithAbort(req.queryForSearxng(), callChild.signal, callChild.timedOut);
    if (resolved === undefined) {
      callChild.dispose();
      markSkipped(call, "image_not_published");
      return undefined;
    }
    return { scope, query: resolved };
  } catch {
    callChild.dispose();
    markTimeoutOrCancel(call, "timeout");
    return undefined;
  }
}

async function prepareSearxngCall(call: PreparedSourceCall): Promise<boolean> {
  if (!call.source.isSearxng) return true;
  const loaded = await loadSearxngScope(call);
  if (!loaded.ok) {
    call.callChild.dispose();
    markTimeoutOrCancel(call, "config_timeout");
    return false;
  }
  if (!loaded.scope) {
    call.callChild.dispose();
    markSkipped(call, "no_free_engine");
    return false;
  }
  const prepared = await resolveSearxngQuery(call, loaded.scope);
  if (!prepared) return false;
  call.searxng = prepared;
  return true;
}

function searxngRuntimeInput(call: PreparedSourceCall): SearxngRuntimeInput {
  const { req } = call;
  const input: SearxngRuntimeInput = {
    url: call.deps.searxng.url,
    timeoutMs: call.callTimeout,
    onEngines: (labels) => {
      call.engineLabels = labels;
    },
  };
  if (req.language !== undefined) input.language = req.language;
  if (req.safeSearch !== undefined) input.safeSearch = req.safeSearch;
  const scope = call.searxng.scope;
  if (scope) {
    if (scope.engines !== undefined) input.engines = scope.engines;
    if (scope.categories !== undefined) input.categories = scope.categories;
  }
  return input;
}

function runtimeForSource(call: PreparedSourceCall): EngineRuntime | undefined {
  if (!call.source.isSearxng) return call.source.provider?.runtime;
  // SearXNG 也走统一 EngineRuntime 协议；范围限制后的 engines/categories 一并注入。
  return createSearxngRuntime(searxngRuntimeInput(call));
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
      },
      latencyMs,
    };
  }
  return {
    ok: false,
    error: { kind: "network", message: errorMessage(err), source: source.id, retryable: true },
    latencyMs,
  };
}

async function invokeSourceOnce(
  call: PreparedSourceCall,
  startedPerf: number,
): Promise<GatewaySearchResult> {
  try {
    const runtime = runtimeForSource(call);
    if (!runtime) throw new Error(`源 ${call.source.id} 缺少执行实现`);
    const query = call.source.isSearxng ? call.searxng.query : call.req.query;
    const pending = Promise.resolve(runtime.search(query, call.options, call.deps.providerCtx));
    const raw = await raceWithAbort(pending, call.callChild.signal, call.callChild.timedOut);
    const result = validateResult(raw, call.source, call.deps.objectPlugins);
    throwIfCallStopped(call);
    return result;
  } catch (err) {
    return buildCallError(call, err, startedPerf);
  } finally {
    call.callChild.dispose();
  }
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
  if (err.kind === "timeout" || call.callChild.timedOut() || budget.timedOut) return "timeout";
  return "failed";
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
  };
}

function logSourceOutcome(call: PreparedSourceCall): void {
  const { source, metric, batch, deps } = call;
  deps.logger.debug(
    `source ${source.id} (${metric.role}${batch ? `#${batch}` : ""}): ${metric.status} raw=${metric.rawCount ?? 0} cleaned=${metric.cleanedCount ?? 0} call=${metric.callMs ?? 0}ms`,
  );
}

async function completeSourceCall(call: PreparedSourceCall): Promise<ScheduledSourceOutcome> {
  const { source, req, deps, metric } = call;
  deps.state.beginCall(source.account, source.id, Date.now());
  metric.called = true;
  metric.status = "failed";
  const startedPerf = performance.now();
  metric.startedAtMs = startedPerf - req.requestStartMs;

  const result = await invokeSourceOnce(call, startedPerf);
  const endedPerf = performance.now();
  metric.endedAtMs = endedPerf - req.requestStartMs;
  metric.callMs = Math.round((endedPerf - startedPerf) * 100) / 100;

  deps.state.endCall(source.account, source.id, result, Date.now());
  const accountState = deps.state.accountState(source.account);
  metric.billing = billingMetric(result);
  if (accountState.quotaExhausted) metric.billing.quotaExhausted = true;

  const finalized = finalizeCallResult(call, result);
  const outcome = buildOutcome(call, finalized);
  logSourceOutcome(call);
  return outcome;
}

function createPreparedCall(run: SourceRun, callTimeout: number): PreparedSourceCall {
  const callChild = run.deps.budget.child(callTimeout);
  const recallLimit = applyRecallLimit(run);
  return {
    ...run,
    callTimeout,
    callChild,
    options: {
      ...(recallLimit !== undefined ? { recallLimit } : {}),
      categories: [...run.req.categories],
      signal: callChild.signal,
    },
    searxng: { scope: undefined, query: run.req.query },
  };
}

async function executeWithSlot(run: SourceRun): Promise<ScheduledSourceOutcome | undefined> {
  if (markBudgetUnavailable(run)) return undefined;
  const callTimeout = resolveCallTimeout(run);
  if (callTimeout === undefined) return undefined;

  const call = createPreparedCall(run, callTimeout);
  if (!(await prepareSearxngCall(call))) return undefined;
  if (callStopped(call)) {
    call.callChild.dispose();
    markTimeoutOrCancel(call, "budget_exhausted");
    return undefined;
  }
  return completeSourceCall(call);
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
  applySourceRole(run);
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
