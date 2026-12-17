/**
 * 从正式 SearchService 的 SearchOutcome + SearchMetrics 采集测试记录。
 *
 * 正式 SearchMetrics 已含 T-02/T-03/T-04 的请求级、源级与关键路径字段；这里直接消费真实
 * 生产类型（src/search/service.ts 与 src/search/metrics.ts）。对历史旧打点记录（缺少新增
 * 字段的 SearchMetrics 输入）按正式 legacy 转换口径回退，并如实标注 metricsMissing。
 */

import { ErrorCodes } from "../src/utils/errors.js";
import { computeCriticalPath } from "../src/search/metrics.js";
import type { CriticalPathMetric, SourceExecutionMetric, SourceMetricStatus } from "../src/search/metrics.js";
import type { SearchMetrics, SearchOutcome, SearchParams } from "../src/search/service.js";
import { categoryKey, queryDigest } from "./queries.js";
import { redactString, redactValue, sanitizeMetricsForStorage } from "./redact.js";
import { roundMs, truncateText } from "./util.js";
import type { RequestRecord, SingleSourceResult } from "./types.js";

export interface RenderedSummary {
  finalCount?: number;
  localRecallCount: number;
  localOnly: boolean;
}

/** 从正式渲染文本提取条数与本召回（仅内存使用，原文不落盘）。 */
export function parseRenderedOutcome(text: string | undefined): RenderedSummary {
  if (!text) return { localRecallCount: 0, localOnly: false };
  const marker = text.match(/^## 结果(?:（本地语料）)?\s*$/m);
  if (!marker || marker.index === undefined) {
    return { finalCount: 0, localRecallCount: 0, localOnly: false };
  }
  const body = text.slice(marker.index + marker[0].length);
  const resultLines = body.split("\n").filter((line) => /^\d+\.\s/.test(line));
  if (resultLines.length === 0) return { finalCount: 0, localRecallCount: 0, localOnly: false };
  const localCount = resultLines.filter((line) => line.includes("本地缓存")).length;
  return {
    finalCount: resultLines.length,
    localRecallCount: localCount,
    localOnly: localCount === resultLines.length && localCount > 0,
  };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function errorStatusOf(error: SourceExecutionMetric["error"]): number | undefined {
  return typeof error?.status === "number" && Number.isFinite(error.status) ? error.status : undefined;
}

/** 旧版 SearchMetrics 打点回退：与正式 emitMetricsSafe 的 legacy 转换口径一致。 */
function legacySourceMetrics(metrics: SearchMetrics): SourceExecutionMetric[] {
  const out: SourceExecutionMetric[] = [];
  const legacyStart = metrics.preMs ?? 0;
  const legacyUpstream = metrics.upstreamMs ?? 0;
  const legacyGeneralWait = metrics.generalWaitMs ?? 0;
  if (metrics.batchTimings && metrics.batchTimings.length > 0) {
    const lastError = metrics.batchTimings.find((batch) => batch.error)?.error;
    const anyResults = metrics.batchTimings.some((batch) => batch.results > 0);
    out.push({
      sourceId: "searxng",
      role: "searxng",
      batch: metrics.upstreamBatches,
      planned: true,
      called: (metrics.upstreamBatches ?? 0) > 0,
      status: lastError && !anyResults ? (lastError === "timeout" ? "timeout" : "failed") : anyResults ? "success" : "empty",
      queueMs: 0,
      callMs: Math.round(legacyUpstream * 100) / 100,
      startedAtMs: legacyStart,
      endedAtMs: legacyStart + legacyUpstream,
      rawCount: metrics.upstreamRaw ?? 0,
      billing: {
        calls: Math.max(1, metrics.upstreamBatches ?? 1),
        billingKnown: false,
      },
      ...(lastError ? { error: { kind: lastError, message: `searxng ${lastError}` } } : {}),
    });
  }
  if (metrics.generalUpstreams) {
    for (const item of metrics.generalUpstreams) {
      out.push({
        sourceId: item.id,
        role: "explicit",
        planned: true,
        called: true,
        status: item.ok ? (item.results > 0 ? "success" : "empty") : "failed",
        queueMs: 0,
        callMs: Math.round(item.ms * 100) / 100,
        startedAtMs: legacyStart,
        endedAtMs: legacyStart + legacyUpstream + Math.max(0, legacyGeneralWait),
        rawCount: item.results,
        billing: { calls: 1, billingKnown: false },
        ...(item.error ? { error: { kind: item.error, message: item.error } } : {}),
      });
    }
  }
  if (metrics.reverseImage?.sources) {
    const reverseMs = metrics.reverseImage.ms ?? 0;
    for (const item of metrics.reverseImage.sources) {
      out.push({
        sourceId: item.name,
        role: "reverse_image",
        planned: true,
        called: true,
        status: item.ok ? (item.results > 0 ? "success" : "empty") : "failed",
        queueMs: 0,
        callMs: Math.round(item.ms * 100) / 100,
        startedAtMs: legacyStart,
        endedAtMs: legacyStart + reverseMs,
        rawCount: item.results,
        ...(item.error ? { error: { kind: item.error, message: item.error } } : {}),
      });
    }
  }
  return out;
}

function resolveSourceMetrics(metrics: SearchMetrics | undefined): {
  items: SourceExecutionMetric[];
  origin: RequestRecord["sourceMetricsOrigin"];
} {
  if (metrics && Array.isArray(metrics.sourceMetrics)) {
    return { items: metrics.sourceMetrics, origin: "metrics" };
  }
  if (!metrics) return { items: [], origin: "none" };
  const legacy = legacySourceMetrics(metrics);
  if (legacy.length > 0) return { items: legacy, origin: "legacy" };
  return { items: [], origin: "none" };
}

/** 缺失 criticalPath 时复用正式 computeCriticalPath，按正式顶层阶段口径补齐。 */
export function deriveLegacyCriticalPath(
  metrics: SearchMetrics | undefined,
  wallMs: number,
  sources: readonly SourceExecutionMetric[],
): CriticalPathMetric {
  if (metrics?.criticalPath) return metrics.criticalPath;
  const stages: Record<string, number> = {
    route: metrics?.routeMs ?? 0,
    global_queue: metrics?.queueMs ?? 0,
    upstream: metrics?.upstreamMs ?? 0,
    filter: metrics?.filterMs ?? 0,
    fusion: metrics?.fusionMs ?? 0,
    semantic: metrics?.semanticMs ?? metrics?.mergeMs ?? 0,
    render: metrics?.renderMs ?? 0,
  };
  return computeCriticalPath(
    metrics?.totalMs ?? wallMs,
    metrics?.queueMs ?? 0,
    sources,
    stages,
    metrics?.routeMs ?? 0,
  );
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
  if (!metrics) return ["criticalPath", "metrics"];
  const missing: string[] = ["criticalPath"];
  if (metrics.queueMs === undefined) missing.push("queueMs");
  if (metrics.generalWaitMs === undefined) missing.push("generalWaitMs");
  missing.push("upstreamSpanMs", "concurrencyPeak", "sourceIntervals");
  return missing;
}

function metricsMissingList(metrics: SearchMetrics | undefined, sourcesOrigin: string): string[] {
  if (!metrics) return ["metrics"];
  const missing: string[] = [];
  for (const key of [
    "queueMs",
    "batchTimings",
    "generalWaitMs",
    "criticalPath",
    "routeMs",
    "filterMs",
    "fusionMs",
    "semanticStatus",
    "cacheStatus",
  ] as const) {
    if (key === "generalWaitMs" && metrics.routePlan !== undefined) continue;
    if (metrics[key] === undefined) missing.push(key);
  }
  if (sourcesOrigin !== "metrics") missing.push("sourceMetrics");
  if (metrics.finalCount === undefined) missing.push("finalCount");
  if (metrics.resultSources === undefined) missing.push("resultSources");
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

function classifyRateLimit(
  sources: readonly SourceExecutionMetric[],
  tailText: string,
): boolean {
  for (const source of sources) {
    const error = source.error;
    if (!error) continue;
    const status = errorStatusOf(error);
    if (
      status === 429 ||
      error.retryAfterMs !== undefined ||
      /RATE_LIMIT|TOO_MANY_REQUESTS/i.test(error.upstreamCode ?? "") ||
      /(?:HTTP\s*429|\b429\b|rate.?limit|too many requests|限流)/i.test(error.message)
    ) {
      return true;
    }
  }
  return /(?:HTTP\s*429|\b429\b|rate.?limit|too many requests|限流)/i.test(tailText);
}

function classifyQuotaExhausted(sources: readonly SourceExecutionMetric[], tailText: string): boolean {
  if (
    sources.some(
      (source) => source.error?.quotaExhausted === true || source.billing?.quotaExhausted === true || source.error?.status === 402,
    )
  ) {
    return true;
  }
  return /额度已耗尽|quota exhausted|余额不足/i.test(tailText);
}

function hasDegradationNote(tailText: string): boolean {
  return /上游不可用|已启用但不可用|已跳过|以下结果不含|以下仅来自|未返回结果，以下|本地语料/.test(tailText);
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
  const rawText = outcome && typeof outcome.text === "string" ? outcome.text : undefined;
  const parsed = parseRenderedOutcome(rawText);
  const resultMarkerIndex = rawText?.indexOf("## 结果") ?? -1;
  const tailText = rawText && resultMarkerIndex >= 0 ? rawText.slice(resultMarkerIndex) : (rawText ?? "");
  const derived: string[] = [];

  const sourceResolved = resolveSourceMetrics(metrics);
  const sourceMetrics = redactValue(sourceResolved.items, { secretValues });
  const sourceMetricsOrigin = sourceResolved.origin;
  const criticalPath = redactValue(deriveLegacyCriticalPath(metrics, input.wallMs, sourceMetrics), { secretValues });
  const cpMissing = criticalPathMissing(metrics, sourceMetrics);
  const criticalPathOrigin: RequestRecord["criticalPathOrigin"] =
    cpMissing.includes("criticalPath") ? "legacy" : "metrics";

  const thrown = input.thrown;
  const thrownName =
    thrown instanceof Error ? thrown.name : thrown !== undefined ? typeof thrown : undefined;
  const thrownMessage =
    thrown instanceof Error ? thrown.message : thrown !== undefined ? String(thrown) : undefined;

  const ok = Boolean(outcome?.ok);
  const thrownCancelled = thrownName === "AbortError";
  const cacheHit = Boolean(outcome?.cacheHit ?? metrics?.cacheHit ?? metrics?.cacheStatus === "hit");
  let finalCount: number | undefined = metrics?.finalCount;
  if (finalCount === undefined && parsed.finalCount !== undefined) {
    finalCount = parsed.finalCount;
    derived.push("finalCount=rendered-text");
  }
  const localOnly = Boolean(metrics?.localOnly ?? parsed.localOnly);
  if (metrics?.localOnly === undefined && parsed.finalCount !== undefined) derived.push("localOnly=rendered-text");

  const upstreamInvoked =
    !cacheHit &&
    Boolean(
      (metrics?.upstreamBatches ?? 0) > 0 ||
        (metrics?.generalUpstreams?.length ?? 0) > 0 ||
        (metrics?.reverseImage?.sources?.length ?? 0) > 0 ||
        (metrics?.upstreamRaw ?? 0) > 0 ||
        sourceMetrics.some((source) => source.called),
    );
  const outcomeCode = !ok ? (outcome?.code ?? metrics?.errorCode) : undefined;
  let upstreamInvokedReason: string;
  if (cacheHit) upstreamInvokedReason = "cache_hit";
  else if (upstreamInvoked) upstreamInvokedReason = "invoked";
  else if (!metrics && !outcome) upstreamInvokedReason = "no_metrics";
  else if (outcomeCode === ErrorCodes.SEARCH_INVALID) upstreamInvokedReason = "invalid_request";
  else if (!metrics) upstreamInvokedReason = "no_metrics";
  else upstreamInvokedReason = "not_invoked";

  const calledSources = sourceMetrics.filter((source) => source.called);
  const cleanedKnown = calledSources.length > 0 && calledSources.some((source) => source.cleanedCount !== undefined);
  let realtimeUpstreamHit: boolean | null = null;
  if (!upstreamInvoked) {
    realtimeUpstreamHit = false;
  } else if (cleanedKnown) {
    realtimeUpstreamHit = calledSources.some(
      (source) =>
        source.status !== "failed" &&
        source.status !== "timeout" &&
        source.status !== "cancelled" &&
        (source.cleanedCount ?? 0) > 0,
    );
  } else if (finalCount !== undefined) {
    realtimeUpstreamHit = finalCount - parsed.localRecallCount > 0;
    derived.push("realtimeUpstreamHit=finalCount-vs-localRecall");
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
    metrics?.semanticStatus ??
    (!input.semanticEnabled ? "disabled" : metrics ? (metrics.degraded ? "degraded" : "ok") : "unknown");
  const semanticFailure = semanticStatus === "degraded" || semanticStatus === "failed";
  const metricSemanticDegraded =
    metrics?.semanticStatus !== undefined
      ? metrics.semanticStatus === "degraded" || metrics.semanticStatus === "failed"
      : input.semanticEnabled && metrics?.degraded === true;
  const degraded = Boolean(metrics?.incomplete ?? false) ||
    metricSemanticDegraded ||
    semanticFailure ||
    (ok && (sourceFailure || sourceSkipped)) ||
    (ok && hasDegradationNote(tailText));
  const incomplete = Boolean(metrics?.incomplete ?? degraded);

  const outcomeKind =
    metrics?.outcome ??
    (cacheHit
      ? "cache_hit"
      : localOnly
        ? "local_only"
        : successOutcomeForKind(ok, undefined, outcomeCode) ??
          (finalCount === 0 ? "empty" : "success"));

  const timedOut =
    metrics?.outcome === "timeout" ||
    outcomeCode === ErrorCodes.SEARCH_TIMEOUT ||
    sourceMetrics.some((source) => source.status === "timeout" || source.error?.kind === "timeout");
  const rateLimited = classifyRateLimit(sourceMetrics, tailText);
  const quotaExhausted = classifyQuotaExhausted(sourceMetrics, tailText);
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
    cacheHit,
    requestedLimit: input.requestedLimit,
    effectiveLimit: input.effectiveLimit,
    ...(finalCount !== undefined ? { finalCount } : {}),
    ...(fullQuota !== undefined ? { fullQuota } : {}),
    localOnly,
    ...(parsed.finalCount !== undefined ? { localRecallCount: parsed.localRecallCount } : {}),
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
    criticalPath,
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
  const thrown = input.thrown;
  const thrownName = thrown instanceof Error ? thrown.name : thrown !== undefined ? typeof thrown : undefined;
  const thrownMessage = thrown instanceof Error ? thrown.message : thrown !== undefined ? String(thrown) : undefined;
  const ok = Boolean(result?.ok);
  const cancelled = Boolean(result?.cancelled) || thrownName === "AbortError";
  const errorKind = result?.errorKind ?? (cancelled ? "cancelled" : thrown ? "network" : undefined);
  const status: SourceMetricStatus = cancelled
    ? "cancelled"
    : ok
      ? (result?.resultsCount ?? 0) > 0
        ? "success"
        : "empty"
      : errorKind === "timeout"
        ? "timeout"
        : "failed";
  const role: SourceExecutionMetric["role"] = input.sourceId.startsWith("searxng:") || !input.sourceId.startsWith("gateway.")
    ? "searxng"
    : "explicit";
  const source: SourceExecutionMetric = {
    sourceId: input.sourceId,
    role,
    planned: true,
    called: true,
    status,
    callMs: roundMs(result?.latencyMs ?? input.wallMs),
    recallLimit: result?.recallLimit,
    rawCount: result?.rawCount ?? result?.resultsCount ?? 0,
    cleanedCount: result?.resultsCount ?? 0,
    ...(result?.resultsCount !== undefined ? { independentContribution: result.resultsCount } : {}),
    ...(!ok
      ? {
          error: {
            kind: errorKind ?? "exception",
            message:
              result?.errorMessage ??
              (cancelled ? "请求已取消" : thrownMessage ? redactString(thrownMessage, secretValues) : "单源调用失败"),
            ...(result?.errorStatus !== undefined ? { status: result.errorStatus } : {}),
          },
        }
      : {}),
  };
  const sourceMetrics = redactValue([source], { secretValues });
  const wallMs = roundMs(input.wallMs);
  const criticalPath: CriticalPathMetric = {
    wallMs,
    upstreamWorkMs: roundMs(result?.latencyMs ?? wallMs),
    upstreamSpanMs: wallMs,
    globalQueueMs: 0,
    concurrencyPeak: wallMs > 0 ? 1 : 0,
    blockingStage: "source_call",
    blockingSource: input.sourceId,
    stages: { source_call: wallMs },
    sourceIntervals: [{ sourceId: input.sourceId, startMs: 0, endMs: wallMs }],
  };
  const errorCode = !ok ? (result?.code ?? (cancelled ? undefined : "exception")) : undefined;
  const tail = result?.errorMessage ?? "";
  const rateLimited =
    result?.errorStatus === 429 || /(?:HTTP\s*429|\b429\b|rate.?limit|too many requests|限流)/i.test(tail);
  const timedOut = errorKind === "timeout" || errorCode === ErrorCodes.SEARCH_TIMEOUT;
  const finalCount = result ? Math.min(result.resultsCount, input.effectiveLimit) : undefined;
  const query = input.query.trim();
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
    sourceId: input.sourceId,
    submittedAt: input.submittedAt,
    finishedAt: input.finishedAt,
    wallMs,
    ok,
    ...(errorCode ? { errorCode } : {}),
    ...(thrownName ? { errorName: thrownName } : {}),
    ...(result?.errorMessage || thrownMessage
      ? { errorMessage: truncateText(redactString(result?.errorMessage ?? thrownMessage ?? "", secretValues)) }
      : {}),
    cacheHit: false,
    requestedLimit: input.requestedLimit,
    effectiveLimit: input.effectiveLimit,
    ...(finalCount !== undefined ? { finalCount } : {}),
    ...(finalCount !== undefined
      ? { fullQuota: input.effectiveLimit > 0 ? finalCount >= input.effectiveLimit : undefined }
      : {}),
    localOnly: false,
    upstreamInvoked: true,
    upstreamInvokedReason: "single-source",
    realtimeUpstreamHit: ok ? (finalCount ?? 0) > 0 : false,
    degraded: false,
    incomplete: !ok && !cancelled && !timedOut,
    semanticStatus: "unknown",
    semanticFailure: false,
    timedOut,
    rateLimited,
    quotaExhausted: /额度已耗尽|quota exhausted|余额不足/i.test(tail),
    cancelled,
    outcomeKind: cancelled ? "cancelled" : ok ? ((finalCount ?? 0) > 0 ? "success" : "empty") : timedOut ? "timeout" : "upstream_error",
    metricsMissing: ["metrics"],
    sourceMetrics,
    sourceMetricsOrigin: "single-source",
    criticalPath,
    criticalPathOrigin: "single-source",
    criticalPathMissing: ["metrics"],
    derivation: ["boundary=single-source", "sourceMetrics=single-source"],
  };
  return redactValue(record, { secretValues });
}
