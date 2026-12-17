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

export function collectRequestRecord(input: CollectRequestInput): RequestRecord {
  const secretValues = input.secretValues ?? [];
  const metrics = input.metrics;
  const outcome = input.outcome;
  const derived: string[] = [];

  const sourceResolved = resolveSourceMetrics(metrics);
  const sourceMetrics = redactValue(sourceResolved.items, { secretValues });
  const sourceMetricsOrigin = sourceResolved.origin;
  const criticalPath = metrics?.criticalPath
    ? redactValue(metrics.criticalPath, { secretValues })
    : undefined;
  const cpMissing = criticalPathMissing(metrics, sourceMetrics);
  const criticalPathOrigin: RequestRecord["criticalPathOrigin"] = criticalPath ? "metrics" : "none";

  const thrown = input.thrown;
  const thrownName =
    thrown instanceof Error ? thrown.name : thrown !== undefined ? typeof thrown : undefined;
  const thrownMessage =
    thrown instanceof Error ? thrown.message : thrown !== undefined ? String(thrown) : undefined;

  const ok = Boolean(outcome?.ok);
  const thrownCancelled = thrownName === "AbortError";
  const finalCount: number | undefined = metrics?.finalCount;

  const hasSourceMetrics = metrics !== undefined && Array.isArray(metrics.sourceMetrics);
  const upstreamInvoked = sourceMetrics.some((source) => source.called);
  const outcomeCode = !ok ? (outcome?.code ?? metrics?.errorCode) : undefined;
  let upstreamInvokedReason: string;
  if (upstreamInvoked) upstreamInvokedReason = "invoked";
  else if (outcomeCode === ErrorCodes.SEARCH_INVALID) upstreamInvokedReason = "invalid_request";
  else if (!metrics) upstreamInvokedReason = "no_metrics";
  else if (!hasSourceMetrics) upstreamInvokedReason = "missing_source_metrics";
  else upstreamInvokedReason = "not_invoked";

  const calledSources = sourceMetrics.filter((source) => source.called);
  const cleanedKnown = calledSources.length > 0 && calledSources.some((source) => source.cleanedCount !== undefined);
  let realtimeUpstreamHit: boolean | null = null;
  if (!hasSourceMetrics) {
    realtimeUpstreamHit = null;
  } else if (!upstreamInvoked) {
    realtimeUpstreamHit = false;
  } else if (cleanedKnown) {
    realtimeUpstreamHit = calledSources.some(
      (source) =>
        source.status !== "failed" &&
        source.status !== "timeout" &&
        source.status !== "cancelled" &&
        (source.cleanedCount ?? 0) > 0,
    );
  }

  const fullQuota =
    finalCount !== undefined && input.effectiveLimit > 0 ? finalCount >= input.effectiveLimit : undefined;

  const sourceFailure = calledSources.some(
    (source) => source.status === "failed" || source.status === "timeout" || source.status === "cancelled",
  );
  const degradingSkipReasons = new Set([
    "missing_credentials",
    "unavailable",
    "rate_limited",
    "quota_exhausted",
  ]);
  const sourceSkipped = sourceMetrics.some(
    (source) =>
      source.status === "skipped" && degradingSkipReasons.has(source.skipReason ?? ""),
  );
  const semanticStatus: RequestRecord["semanticStatus"] =
    metrics?.semanticStatus ?? (!input.semanticEnabled ? "disabled" : "unknown");
  const semanticFailure = semanticStatus === "degraded" || semanticStatus === "failed";
  const degraded =
    Boolean(metrics?.incomplete ?? false) ||
    Boolean(metrics?.degraded ?? false) ||
    semanticFailure ||
    (ok && (sourceFailure || sourceSkipped));
  const incomplete = Boolean(metrics?.incomplete ?? degraded);

  const outcomeKind =
    metrics?.outcome ??
    successOutcomeForKind(ok, undefined, outcomeCode) ??
    (finalCount === 0 ? "empty" : "success");

  const timedOut =
    metrics?.outcome === "timeout" ||
    outcomeCode === ErrorCodes.SEARCH_TIMEOUT ||
    sourceMetrics.some((source) => source.status === "timeout" || source.error?.kind === "timeout");
  const rateLimited = sourceMetrics.some(isSourceRateLimited);
  const quotaExhausted = sourceMetrics.some(isSourceQuotaExhausted);
  const cancelled =
    metrics?.outcome === "cancelled" ||
    sourceMetrics.some((source) => source.status === "cancelled" || source.error?.kind === "cancelled") ||
    thrownCancelled ||
    (thrownName === "AbortError" && !ok);
  const errorCode = !ok ? (outcomeCode ?? (thrown ? "exception" : undefined)) : undefined;

  const metricsPlain = sanitizeMetricsForStorage(metrics, secretValues);
  const uniqueMissing = [...new Set(metricsMissingList(metrics, sourceMetricsOrigin))];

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
    ...(input.params.language !== undefined ? { language: input.params.language } : {}),
    ...(input.params.categories !== undefined ? { categories: input.params.categories } : {}),
    categoryKey: categoryKey(input.params.categories),
    ...(input.queryKind ? { queryKind: input.queryKind } : {}),
    submittedAt: input.submittedAt,
    finishedAt: input.finishedAt,
    wallMs: roundMs(input.wallMs),
    ok,
    ...(errorCode ? { errorCode: String(errorCode) } : {}),
    ...(thrownName ? { errorName: thrownName } : {}),
    ...(thrownMessage ? { errorMessage: truncateText(redactString(thrownMessage, secretValues)) } : {}),
    requestedLimit: input.requestedLimit,
    effectiveLimit: input.effectiveLimit,
    ...(finalCount !== undefined ? { finalCount } : {}),
    ...(fullQuota !== undefined ? { fullQuota } : {}),
    ...(Array.isArray(metrics?.resultSources) ? { resultSources: [...metrics.resultSources] } : {}),
    upstreamInvoked,
    upstreamInvokedReason,
    realtimeUpstreamHit,
    degraded,
    incomplete,
    semanticStatus,
    semanticFailure,
    timedOut,
    rateLimited,
    quotaExhausted,
    cancelled,
    outcomeKind,
    ...(metrics?.requestId ? { serviceRequestId: metrics.requestId } : {}),
    ...(metricsPlain ? { metrics: metricsPlain } : {}),
    metricsMissing: uniqueMissing,
    sourceMetrics,
    sourceMetricsOrigin,
    ...(criticalPath ? { criticalPath } : {}),
    criticalPathOrigin,
    criticalPathMissing: cpMissing,
    derivation: derived,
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

export function collectSingleSourceRecord(input: CollectSingleInput): RequestRecord {
  const secretValues = input.secretValues ?? [];
  const result = input.result;
  const rawMetric = result?.metric;
  const thrown = input.thrown;
  const thrownName = thrown instanceof Error ? thrown.name : thrown !== undefined ? typeof thrown : undefined;
  const thrownMessage = thrown instanceof Error ? thrown.message : thrown !== undefined ? String(thrown) : undefined;
  const ok = Boolean(result?.ok);
  const fallbackCancelled = thrownName === "AbortError";
  const fallbackErrorKind = fallbackCancelled ? "cancelled" : thrown !== undefined ? "network" : undefined;
  const fallbackMetric: SourceExecutionMetric = {
    sourceId: input.sourceId,
    role: "explicit",
    planned: true,
    called: false,
    status: fallbackCancelled ? "cancelled" : "skipped",
    skipReason: fallbackCancelled ? "cancelled" : fallbackErrorKind ?? "skipped",
    ...(!ok
      ? {
          error: {
            kind: fallbackErrorKind ?? "exception",
            message:
              fallbackCancelled
                ? "请求已取消"
                : thrownMessage
                  ? redactString(thrownMessage, secretValues)
                  : "单源调用失败",
          },
        }
      : {}),
  };
  const metric = rawMetric ?? fallbackMetric;
  const hasFormalMetric = rawMetric !== undefined && rawMetric !== null;
  const sourceId = metric.sourceId || input.sourceId;
  const called = metric.called === true;
  const errorKind = metric.error?.kind;
  const skipReason = metric.skipReason;
  const cancelled = metric.status === "cancelled" || (!hasFormalMetric && fallbackCancelled);
  const status = metric.status;

  const wallMs = roundMs(input.wallMs);
  const sourceMetrics = redactValue([metric], { secretValues });
  const criticalPath = computeCriticalPath(
    wallMs,
    0,
    sourceMetrics,
    called ? { source_call: wallMs } : {},
    called ? 0 : wallMs,
  );

  const errorCode = !ok
    ? result?.code ??
      (cancelled
        ? undefined
        : errorKind === "timeout" || status === "timeout"
          ? ErrorCodes.SEARCH_TIMEOUT
          : errorKind === "invalid" || skipReason === "invalid"
            ? ErrorCodes.SEARCH_INVALID
            : errorKind === "auth" || skipReason === "missing_credentials"
              ? ErrorCodes.SEARCH_AUTH_REQUIRED
              : hasFormalMetric
                ? ErrorCodes.SEARCH_UPSTREAM
                : "exception")
    : undefined;
  const timedOut =
    !cancelled &&
    (status === "timeout" ||
      errorKind === "timeout" ||
      (!hasFormalMetric && thrownName === "TimeoutError"));
  const cleanedCount =
    typeof metric.cleanedCount === "number" && Number.isFinite(metric.cleanedCount)
      ? Math.max(0, Math.floor(metric.cleanedCount))
      : undefined;
  const finalCount =
    typeof result?.finalCount === "number" && Number.isFinite(result.finalCount)
      ? Math.max(0, Math.floor(result.finalCount))
      : undefined;
  const semanticStatus: RequestRecord["semanticStatus"] = result?.semanticStatus ?? "unknown";
  const semanticFailure = semanticStatus === "degraded" || semanticStatus === "failed";
  const degraded = result?.degraded ?? semanticFailure;
  const rawCount = metric.rawCount ?? 0;
  const rateLimited = isSourceRateLimited(metric);
  const quotaExhausted = isSourceQuotaExhausted(metric);
  const query = input.query.trim();
  const outcomeKind = cancelled
    ? "cancelled"
    : ok
      ? (cleanedCount ?? 0) > 0
        ? "success"
        : rawCount > 0
          ? "filtered_empty"
          : "empty"
      : timedOut
        ? "timeout"
        : errorKind === "invalid" || skipReason === "invalid" || errorCode === ErrorCodes.SEARCH_INVALID
          ? "invalid"
          : errorKind === "auth" ||
              skipReason === "missing_credentials" ||
              errorCode === ErrorCodes.SEARCH_AUTH_REQUIRED
            ? "auth_required"
            : "upstream_error";
  const errorMessage = metric.error?.message ?? thrownMessage;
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
    ...(input.language !== undefined ? { language: input.language } : {}),
    ...(input.categories !== undefined ? { categories: input.categories } : {}),
    categoryKey: categoryKey(input.categories),
    sourceId,
    submittedAt: input.submittedAt,
    finishedAt: input.finishedAt,
    wallMs,
    ok,
    ...(errorCode ? { errorCode } : {}),
    ...(thrownName ? { errorName: thrownName } : {}),
    ...(errorMessage
      ? { errorMessage: truncateText(redactString(errorMessage, secretValues)) }
      : {}),
    requestedLimit: input.requestedLimit,
    effectiveLimit: input.effectiveLimit,
    ...(finalCount !== undefined ? { finalCount } : {}),
    ...(finalCount !== undefined
      ? { fullQuota: input.effectiveLimit > 0 ? finalCount >= input.effectiveLimit : undefined }
      : {}),
    upstreamInvoked: called,
    upstreamInvokedReason: called
      ? "single-source"
      : skipReason ?? (cancelled ? "cancelled" : errorKind ?? "not_called"),
    realtimeUpstreamHit: called && ok ? (cleanedCount ?? 0) > 0 : false,
    degraded,
    incomplete: !ok && !cancelled && !timedOut,
    semanticStatus,
    semanticFailure,
    timedOut,
    rateLimited,
    quotaExhausted,
    cancelled,
    outcomeKind,
    metricsMissing: ["metrics"],
    sourceMetrics,
    sourceMetricsOrigin: "single-source",
    criticalPath,
    criticalPathOrigin: "single-source",
    criticalPathMissing: [],
    derivation: ["boundary=single-source", "sourceMetrics=single-source"],
  };
  return redactValue(record, { secretValues });
}
