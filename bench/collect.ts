/**
 * 从正式 SearchService 的 SearchOutcome + SearchMetrics 采集测试记录。
 *
 * 正式 SearchMetrics 已含请求级、源级与关键路径字段；这里直接消费真实生产类型
 * （src/search/service.ts 与 src/search/metrics.ts），只记录当前字段，不推导旧字段或从渲染文本猜测。
 */

import { ErrorCodes } from "../src/utils/errors.js";
import {
  computeCriticalPath,
  type SourceExecutionMetric,
  type SourceMetricStatus,
} from "../src/search/metrics.js";
import type { SearchMetrics, SearchOutcome, SearchParams } from "../src/search/service.js";
import { categoryKey, queryDigest } from "./queries.js";
import { redactString, redactValue, sanitizeMetricsForStorage } from "./redact.js";
import { isSourceQuotaExhausted, isSourceRateLimited } from "./stats.js";
import { roundMs, truncateText } from "./util.js";
import type { RequestRecord, SingleSourceResult } from "./types.js";

function resolveSourceMetrics(metrics: SearchMetrics | undefined): {
  items: SourceExecutionMetric[];
  origin: RequestRecord["sourceMetricsOrigin"];
} {
  if (metrics && Array.isArray(metrics.sourceMetrics)) {
    return { items: metrics.sourceMetrics, origin: "metrics" };
  }
  return { items: [], origin: "none" };
}

function criticalPathMissing(
  metrics: SearchMetrics | undefined,
  sources: readonly SourceExecutionMetric[],
): string[] {
  if (metrics?.criticalPath) {
    const calledWithTimes = sources.filter(
      (source) => source.called && typeof source.startedAtMs === "number" && typeof source.endedAtMs === "number",
    );
    return sources.some((source) => source.called) && calledWithTimes.length === 0
      ? ["sourceMetrics.startedAtMs/endedAtMs"]
      : [];
  }
  return ["criticalPath"];
}

function metricsMissingList(metrics: SearchMetrics | undefined, sourceMetricsOrigin: string): string[] {
  if (!metrics) return ["metrics"];
  const missing: string[] = [];
  const record = metrics as unknown as Record<string, unknown>;
  for (const key of [
    "sourceMetrics",
    "criticalPath",
    "semanticStatus",
    "degraded",
    "semantic",
    "finalCount",
    "resultSources",
  ] as const) {
    if (record[key] === undefined) missing.push(key);
  }
  if (sourceMetricsOrigin !== "metrics" && !missing.includes("sourceMetrics")) {
    missing.push("sourceMetrics");
  }
  return missing;
}

function successOutcomeForKind(ok: boolean, outcomeKind: string | undefined, code: string | undefined): string | undefined {
  if (outcomeKind) return outcomeKind;
  if (!ok) {
    if (code === ErrorCodes.SEARCH_TIMEOUT) return "timeout";
    if (code === ErrorCodes.SEARCH_AUTH_REQUIRED) return "auth_required";
    if (code === ErrorCodes.SEARCH_INVALID) return "invalid";
    if (code === ErrorCodes.SEARCH_UPSTREAM) return "upstream_error";
    return "exception";
  }
  return undefined;
}

export interface CollectRequestInput {
  runId: string;
  requestId: string;
  queryId: string;
  query: string;
  queryKind?: string;
  params: SearchParams;
  submittedAt: string;
  finishedAt: string;
  wallMs: number;
  outcome?: SearchOutcome;
  thrown?: unknown;
  metrics?: SearchMetrics;
  round: number | null;
  slot: number | null;
  submitOrder: number;
  requestedLimit: number;
  effectiveLimit: number;
  semanticEnabled: boolean;
  secretValues?: readonly string[];
}

function thrownDetails(thrown: unknown): { name: string | undefined; message: string | undefined } {
  if (thrown instanceof Error) return { name: thrown.name, message: thrown.message };
  if (thrown !== undefined) return { name: typeof thrown, message: String(thrown) };
  return { name: undefined, message: undefined };
}

function formatErrorMessage(message: string, secretValues: readonly string[]): string {
  return truncateText(redactString(message, secretValues));
}

function collectSourceFields(metrics: SearchMetrics | undefined, secretValues: readonly string[]) {
  const resolved = resolveSourceMetrics(metrics);
  const sourceMetrics = redactValue(resolved.items, { secretValues });
  const criticalPath = metrics?.criticalPath
    ? redactValue(metrics.criticalPath, { secretValues })
    : undefined;
  const criticalPathOrigin: RequestRecord["criticalPathOrigin"] = criticalPath ? "metrics" : "none";
  return {
    sourceMetrics,
    sourceMetricsOrigin: resolved.origin,
    criticalPath,
    criticalPathOrigin,
    criticalPathMissing: criticalPathMissing(metrics, sourceMetrics),
  };
}

const FAILED_SOURCE_STATUSES: ReadonlySet<SourceMetricStatus> = new Set([
  "failed",
  "timeout",
  "cancelled",
]);

const DEGRADING_SKIP_REASONS = new Set([
  "missing_credentials",
  "unavailable",
  "rate_limited",
  "quota_exhausted",
]);

function resolveRealtimeUpstreamHit(
  hasSourceMetrics: boolean,
  upstreamInvoked: boolean,
  calledSources: readonly SourceExecutionMetric[],
): boolean | null {
  if (!hasSourceMetrics) return null;
  if (!upstreamInvoked) return false;
  const cleanedKnown =
    calledSources.length > 0 && calledSources.some((source) => source.cleanedCount !== undefined);
  if (!cleanedKnown) return null;
  return calledSources.some(
    (source) =>
      !FAILED_SOURCE_STATUSES.has(source.status) && (source.cleanedCount ?? 0) > 0,
  );
}

function collectRequestSourceSignals(
  metrics: SearchMetrics | undefined,
  sourceMetrics: readonly SourceExecutionMetric[],
  outcomeCode: string | undefined,
) {
  const hasSourceMetrics = metrics !== undefined && Array.isArray(metrics.sourceMetrics);
  const calledSources = sourceMetrics.filter((source) => source.called);
  const upstreamInvoked = calledSources.length > 0;
  let upstreamInvokedReason = "not_invoked";
  if (upstreamInvoked) upstreamInvokedReason = "invoked";
  else if (outcomeCode === ErrorCodes.SEARCH_INVALID) upstreamInvokedReason = "invalid_request";
  else if (!metrics) upstreamInvokedReason = "no_metrics";
  else if (!hasSourceMetrics) upstreamInvokedReason = "missing_source_metrics";
  return {
    upstreamInvoked,
    upstreamInvokedReason,
    realtimeUpstreamHit: resolveRealtimeUpstreamHit(hasSourceMetrics, upstreamInvoked, calledSources),
    sourceFailure: calledSources.some((source) => FAILED_SOURCE_STATUSES.has(source.status)),
    sourceSkipped: sourceMetrics.some(
      (source) =>
        source.status === "skipped" && DEGRADING_SKIP_REASONS.has(source.skipReason ?? ""),
    ),
  };
}

function resolveOutcomeCode(
  ok: boolean,
  outcome: SearchOutcome | undefined,
  metrics: SearchMetrics | undefined,
): string | undefined {
  if (ok) return undefined;
  return outcome?.code ?? metrics?.errorCode;
}

function resolveSemanticStatus(
  metrics: SearchMetrics | undefined,
  semanticEnabled: boolean,
): RequestRecord["semanticStatus"] {
  return metrics?.semanticStatus ?? (semanticEnabled ? "unknown" : "disabled");
}

function isSemanticFailure(status: RequestRecord["semanticStatus"]): boolean {
  return status === "degraded" || status === "failed";
}

function metricMarkedDegraded(metrics: SearchMetrics | undefined): boolean {
  return Boolean(metrics?.incomplete ?? false) || Boolean(metrics?.degraded ?? false);
}

function resolveDegraded(
  metrics: SearchMetrics | undefined,
  ok: boolean,
  semanticFailure: boolean,
  sourceFailure: boolean,
  sourceSkipped: boolean,
): boolean {
  if (metricMarkedDegraded(metrics)) return true;
  if (semanticFailure) return true;
  return ok && (sourceFailure || sourceSkipped);
}

function resolveIncomplete(metrics: SearchMetrics | undefined, degraded: boolean): boolean {
  return Boolean(metrics?.incomplete ?? degraded);
}

function resolveOutcomeKind(
  metrics: SearchMetrics | undefined,
  ok: boolean,
  outcomeCode: string | undefined,
  finalCount: number | undefined,
): string {
  return (
    metrics?.outcome ??
    successOutcomeForKind(ok, undefined, outcomeCode) ??
    (finalCount === 0 ? "empty" : "success")
  );
}

function resolveTimedOut(
  metrics: SearchMetrics | undefined,
  outcomeCode: string | undefined,
  sourceMetrics: readonly SourceExecutionMetric[],
): boolean {
  if (metrics?.outcome === "timeout") return true;
  if (outcomeCode === ErrorCodes.SEARCH_TIMEOUT) return true;
  return sourceMetrics.some(
    (source) => source.status === "timeout" || source.error?.kind === "timeout",
  );
}

function resolveCancelled(
  metrics: SearchMetrics | undefined,
  sourceMetrics: readonly SourceExecutionMetric[],
  thrownName: string | undefined,
): boolean {
  if (metrics?.outcome === "cancelled") return true;
  if (
    sourceMetrics.some(
      (source) => source.status === "cancelled" || source.error?.kind === "cancelled",
    )
  ) {
    return true;
  }
  return thrownName === "AbortError";
}

function resolveRequestErrorCode(
  ok: boolean,
  outcomeCode: string | undefined,
  thrown: unknown,
): string | undefined {
  if (ok) return undefined;
  return outcomeCode ?? (thrown ? "exception" : undefined);
}

function resolveFullQuota(
  finalCount: number | undefined,
  effectiveLimit: number,
): boolean | undefined {
  return finalCount !== undefined && effectiveLimit > 0
    ? finalCount >= effectiveLimit
    : undefined;
}

function requestParamFields(input: CollectRequestInput) {
  return {
    ...(input.params.language !== undefined ? { language: input.params.language } : {}),
    ...(input.params.categories !== undefined ? { categories: input.params.categories } : {}),
    categoryKey: categoryKey(input.params.categories),
    ...(input.queryKind ? { queryKind: input.queryKind } : {}),
  };
}

function requestErrorFields(
  errorCode: string | undefined,
  thrown: ReturnType<typeof thrownDetails>,
  secretValues: readonly string[],
) {
  return {
    ...(errorCode ? { errorCode: String(errorCode) } : {}),
    ...(thrown.name ? { errorName: thrown.name } : {}),
    ...(thrown.message
      ? { errorMessage: formatErrorMessage(thrown.message, secretValues) }
      : {}),
  };
}

function requestLimitFields(
  input: CollectRequestInput,
  metrics: SearchMetrics | undefined,
  finalCount: number | undefined,
) {
  const fullQuota = resolveFullQuota(finalCount, input.effectiveLimit);
  const rawResultSources = metrics?.resultSources;
  const resultSources = Array.isArray(rawResultSources) ? [...rawResultSources] : undefined;
  return {
    requestedLimit: input.requestedLimit,
    effectiveLimit: input.effectiveLimit,
    ...(finalCount !== undefined ? { finalCount } : {}),
    ...(fullQuota !== undefined ? { fullQuota } : {}),
    ...(resultSources !== undefined ? { resultSources } : {}),
  };
}

function requestStorageFields(
  metrics: SearchMetrics | undefined,
  secretValues: readonly string[],
  source: ReturnType<typeof collectSourceFields>,
  missing: string[],
) {
  const metricsPlain = sanitizeMetricsForStorage(metrics, secretValues);
  return {
    ...(metrics?.requestId ? { serviceRequestId: metrics.requestId } : {}),
    ...(metricsPlain ? { metrics: metricsPlain } : {}),
    metricsMissing: missing,
    sourceMetrics: source.sourceMetrics,
    sourceMetricsOrigin: source.sourceMetricsOrigin,
    ...(source.criticalPath ? { criticalPath: source.criticalPath } : {}),
    criticalPathOrigin: source.criticalPathOrigin,
    criticalPathMissing: source.criticalPathMissing,
    derivation: [],
  };
}

export function collectRequestRecord(input: CollectRequestInput): RequestRecord {
  const secretValues = input.secretValues ?? [];
  const metrics = input.metrics;
  const outcome = input.outcome;
  const source = collectSourceFields(metrics, secretValues);
  const thrown = thrownDetails(input.thrown);
  const ok = Boolean(outcome?.ok);
  const outcomeCode = resolveOutcomeCode(ok, outcome, metrics);
  const sourceSignals = collectRequestSourceSignals(metrics, source.sourceMetrics, outcomeCode);
  const finalCount: number | undefined = metrics?.finalCount;
  const semanticStatus = resolveSemanticStatus(metrics, input.semanticEnabled);
  const semanticFailure = isSemanticFailure(semanticStatus);
  const degraded = resolveDegraded(
    metrics,
    ok,
    semanticFailure,
    sourceSignals.sourceFailure,
    sourceSignals.sourceSkipped,
  );
  const incomplete = resolveIncomplete(metrics, degraded);
  const outcomeKind = resolveOutcomeKind(metrics, ok, outcomeCode, finalCount);
  const timedOut = resolveTimedOut(metrics, outcomeCode, source.sourceMetrics);
  const rateLimited = source.sourceMetrics.some(isSourceRateLimited);
  const quotaExhausted = source.sourceMetrics.some(isSourceQuotaExhausted);
  const cancelled = resolveCancelled(metrics, source.sourceMetrics, thrown.name);
  const errorCode = resolveRequestErrorCode(ok, outcomeCode, input.thrown);
  const missing = [...new Set(metricsMissingList(metrics, source.sourceMetricsOrigin))];
  const query = input.query.trim();
  const record: RequestRecord = {
    schemaVersion: 1,
    kind: "request",
    runId: input.runId,
    requestId: input.requestId,
    queryId: input.queryId,
    queryDigest: queryDigest(query),
    queryChars: query.length,
    round: input.round,
    slot: input.slot,
    submitOrder: input.submitOrder,
    ...requestParamFields(input),
    submittedAt: input.submittedAt,
    finishedAt: input.finishedAt,
    wallMs: roundMs(input.wallMs),
    ok,
    ...requestErrorFields(errorCode, thrown, secretValues),
    ...requestLimitFields(input, metrics, finalCount),
    upstreamInvoked: sourceSignals.upstreamInvoked,
    upstreamInvokedReason: sourceSignals.upstreamInvokedReason,
    realtimeUpstreamHit: sourceSignals.realtimeUpstreamHit,
    degraded,
    incomplete,
    semanticStatus,
    semanticFailure,
    timedOut,
    rateLimited,
    quotaExhausted,
    cancelled,
    outcomeKind,
    ...requestStorageFields(metrics, secretValues, source, missing),
  };
  return redactValue(record, { secretValues });
}

export interface CollectSingleInput {
  runId: string;
  query: string;
  sourceId: string;
  submittedAt: string;
  finishedAt: string;
  wallMs: number;
  result?: SingleSourceResult;
  thrown?: unknown;
  requestedLimit: number;
  effectiveLimit: number;
  language?: string;
  categories?: string;
  secretValues?: readonly string[];
}

function fallbackErrorMessage(
  fallbackCancelled: boolean,
  thrownMessage: string | undefined,
  secretValues: readonly string[],
): string {
  if (fallbackCancelled) return "请求已取消";
  if (thrownMessage) return redactString(thrownMessage, secretValues);
  return "单源调用失败";
}

function resolveFallbackErrorKind(fallbackCancelled: boolean, thrown: unknown): string | undefined {
  if (fallbackCancelled) return "cancelled";
  return thrown !== undefined ? "network" : undefined;
}

function buildFallbackMetric(
  input: CollectSingleInput,
  thrown: ReturnType<typeof thrownDetails>,
  ok: boolean,
  secretValues: readonly string[],
): SourceExecutionMetric {
  const fallbackCancelled = thrown.name === "AbortError";
  const fallbackErrorKind = resolveFallbackErrorKind(fallbackCancelled, input.thrown);
  const metric: SourceExecutionMetric = {
    sourceId: input.sourceId,
    role: "explicit",
    planned: true,
    called: false,
    status: fallbackCancelled ? "cancelled" : "skipped",
    skipReason: fallbackCancelled ? "cancelled" : (fallbackErrorKind ?? "skipped"),
  };
  if (!ok) {
    metric.error = {
      kind: fallbackErrorKind ?? "exception",
      message: fallbackErrorMessage(fallbackCancelled, thrown.message, secretValues),
    };
  }
  return metric;
}

function singleCancelled(
  status: SourceMetricStatus,
  hasFormalMetric: boolean,
  fallbackCancelled: boolean,
): boolean {
  return status === "cancelled" || (!hasFormalMetric && fallbackCancelled);
}

function singleCriticalPath(
  called: boolean,
  wallMs: number,
  sourceMetrics: readonly SourceExecutionMetric[],
): RequestRecord["criticalPath"] {
  const callMs = called ? sourceMetrics[0]?.callMs : undefined;
  const stages: Record<string, number> = typeof callMs === "number" ? { source_call: callMs } : {};
  return computeCriticalPath(
    wallMs,
    0,
    sourceMetrics,
    stages,
    called ? 0 : wallMs,
  );
}

function resolveSingleMetric(
  input: CollectSingleInput,
  thrown: ReturnType<typeof thrownDetails>,
  ok: boolean,
  secretValues: readonly string[],
) {
  const rawMetric = input.result?.metric;
  const fallbackCancelled = thrown.name === "AbortError";
  const fallback = buildFallbackMetric(input, thrown, ok, secretValues);
  const metric = rawMetric ?? fallback;
  const hasFormalMetric = rawMetric !== undefined && rawMetric !== null;
  const status = metric.status;
  const errorKind = metric.error?.kind;
  const skipReason = metric.skipReason;
  const cancelled = singleCancelled(status, hasFormalMetric, fallbackCancelled);
  const called = metric.called === true;
  const sourceMetrics = redactValue([metric], { secretValues });
  const wallMs = roundMs(input.wallMs);
  const criticalPath = singleCriticalPath(called, wallMs, sourceMetrics);
  return {
    metric,
    sourceMetrics,
    criticalPath,
    sourceId: metric.sourceId || input.sourceId,
    wallMs,
    called,
    status,
    errorKind,
    skipReason,
    cancelled,
    hasFormalMetric,
  };
}

type SingleFailureReason = "timeout" | "invalid" | "auth";

const SINGLE_FAILURE_CODES: Record<SingleFailureReason, string> = {
  timeout: ErrorCodes.SEARCH_TIMEOUT,
  invalid: ErrorCodes.SEARCH_INVALID,
  auth: ErrorCodes.SEARCH_AUTH_REQUIRED,
};

function singleFailureReason(
  errorKind: string | undefined,
  skipReason: string | undefined,
  status: SourceMetricStatus,
): SingleFailureReason | undefined {
  if (errorKind === "timeout" || status === "timeout") return "timeout";
  if (errorKind === "invalid" || skipReason === "invalid") return "invalid";
  if (errorKind === "auth" || skipReason === "missing_credentials") return "auth";
  return undefined;
}

function singleFailureCode(
  cancelled: boolean,
  reason: SingleFailureReason | undefined,
  hasFormalMetric: boolean,
): string | undefined {
  if (cancelled) return undefined;
  if (reason) return SINGLE_FAILURE_CODES[reason];
  return hasFormalMetric ? ErrorCodes.SEARCH_UPSTREAM : "exception";
}

function resolveSingleErrorCode(
  input: CollectSingleInput,
  ok: boolean,
  single: ReturnType<typeof resolveSingleMetric>,
  reason: SingleFailureReason | undefined,
): string | undefined {
  if (ok) return undefined;
  return input.result?.code ?? singleFailureCode(single.cancelled, reason, single.hasFormalMetric);
}

function resolveSingleTimedOut(
  single: ReturnType<typeof resolveSingleMetric>,
  thrownName: string | undefined,
): boolean {
  if (single.cancelled) return false;
  if (single.status === "timeout" || single.errorKind === "timeout") return true;
  return !single.hasFormalMetric && thrownName === "TimeoutError";
}

function normalizedCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

function resolveSingleSemanticFields(result: SingleSourceResult | undefined) {
  const semanticStatus: RequestRecord["semanticStatus"] =
    result?.semanticStatus ?? "unknown";
  const semanticFailure = isSemanticFailure(semanticStatus);
  return {
    semanticStatus,
    semanticFailure,
    degraded: result?.degraded ?? semanticFailure,
  };
}

function singleFailureOutcomeKind(
  timedOut: boolean,
  reason: SingleFailureReason | undefined,
  resultCode: string | undefined,
  hasFormalMetric: boolean,
): string {
  if (timedOut) return "timeout";
  if (resultCode) return successOutcomeForKind(false, undefined, resultCode) ?? "upstream_error";
  if (!hasFormalMetric) return "upstream_error";
  if (reason === "invalid") return "invalid";
  if (reason === "auth") return "auth_required";
  return "upstream_error";
}

function resolveSingleOutcomeKind(
  cancelled: boolean,
  ok: boolean,
  cleanedCount: number | undefined,
  rawCount: number,
  failureKind: string,
): string {
  if (cancelled) return "cancelled";
  if (!ok) return failureKind;
  if ((cleanedCount ?? 0) > 0) return "success";
  return rawCount > 0 ? "filtered_empty" : "empty";
}

function singleParamFields(input: CollectSingleInput) {
  return {
    ...(input.language !== undefined ? { language: input.language } : {}),
    ...(input.categories !== undefined ? { categories: input.categories } : {}),
    categoryKey: categoryKey(input.categories),
  };
}

function singleErrorFields(
  errorCode: string | undefined,
  thrown: ReturnType<typeof thrownDetails>,
  metric: SourceExecutionMetric,
  secretValues: readonly string[],
) {
  const errorMessage = metric.error?.message ?? thrown.message;
  return {
    ...(errorCode ? { errorCode } : {}),
    ...(thrown.name ? { errorName: thrown.name } : {}),
    ...(errorMessage ? { errorMessage: formatErrorMessage(errorMessage, secretValues) } : {}),
  };
}

function singleLimitFields(input: CollectSingleInput, finalCount: number | undefined) {
  return {
    requestedLimit: input.requestedLimit,
    effectiveLimit: input.effectiveLimit,
    ...(finalCount !== undefined ? { finalCount } : {}),
    ...(finalCount !== undefined
      ? { fullQuota: resolveFullQuota(finalCount, input.effectiveLimit) }
      : {}),
  };
}

function resolveSingleUpstreamReason(single: ReturnType<typeof resolveSingleMetric>): string {
  if (single.called) return "single-source";
  return single.skipReason ?? (single.cancelled ? "cancelled" : (single.errorKind ?? "not_called"));
}

function resolveSingleRealtimeHit(
  single: ReturnType<typeof resolveSingleMetric>,
  ok: boolean,
  cleanedCount: number | undefined,
): boolean {
  return single.called && ok ? (cleanedCount ?? 0) > 0 : false;
}

function resolveSingleIncomplete(ok: boolean, cancelled: boolean, timedOut: boolean): boolean {
  return !ok && !cancelled && !timedOut;
}

export function collectSingleSourceRecord(input: CollectSingleInput): RequestRecord {
  const secretValues = input.secretValues ?? [];
  const result = input.result;
  const ok = Boolean(result?.ok);
  const thrown = thrownDetails(input.thrown);
  const single = resolveSingleMetric(input, thrown, ok, secretValues);
  const reason = singleFailureReason(single.errorKind, single.skipReason, single.status);
  const errorCode = resolveSingleErrorCode(input, ok, single, reason);
  const timedOut = resolveSingleTimedOut(single, thrown.name);
  const cleanedCount = normalizedCount(single.metric.cleanedCount);
  const finalCount = normalizedCount(result?.finalCount);
  const semantic = resolveSingleSemanticFields(result);
  const rawCount = single.metric.rawCount ?? 0;
  const rateLimited = isSourceRateLimited(single.metric);
  const quotaExhausted = isSourceQuotaExhausted(single.metric);
  const query = input.query.trim();
  const failureKind = singleFailureOutcomeKind(
    timedOut,
    reason,
    result?.code,
    single.hasFormalMetric,
  );
  const outcomeKind = resolveSingleOutcomeKind(
    single.cancelled,
    ok,
    cleanedCount,
    rawCount,
    failureKind,
  );
  const record: RequestRecord = {
    schemaVersion: 1,
    kind: "single-source",
    runId: input.runId,
    requestId: `single:${input.sourceId}`,
    queryId: "single",
    queryDigest: queryDigest(query),
    queryChars: query.length,
    round: null,
    slot: null,
    submitOrder: 0,
    ...singleParamFields(input),
    sourceId: single.sourceId,
    submittedAt: input.submittedAt,
    finishedAt: input.finishedAt,
    wallMs: single.wallMs,
    ok,
    ...singleErrorFields(errorCode, thrown, single.metric, secretValues),
    ...singleLimitFields(input, finalCount),
    upstreamInvoked: single.called,
    upstreamInvokedReason: resolveSingleUpstreamReason(single),
    realtimeUpstreamHit: resolveSingleRealtimeHit(single, ok, cleanedCount),
    degraded: semantic.degraded,
    incomplete: resolveSingleIncomplete(ok, single.cancelled, timedOut),
    semanticStatus: semantic.semanticStatus,
    semanticFailure: semantic.semanticFailure,
    timedOut,
    rateLimited,
    quotaExhausted,
    cancelled: single.cancelled,
    outcomeKind,
    metricsMissing: ["metrics"],
    sourceMetrics: single.sourceMetrics,
    sourceMetricsOrigin: "single-source",
    criticalPath: single.criticalPath,
    criticalPathOrigin: "single-source",
    criticalPathMissing: [],
    derivation: ["boundary=single-source", "sourceMetrics=single-source"],
  };
  return redactValue(record, { secretValues });
}
