/**
 * 从正式 SearchService 的 SearchOutcome + SearchMetrics 采集测试记录。
 *
 * 主线 SearchMetrics 已含 T-02/T-03/T-04 的请求级、源级与关键路径字段；基线 2dd6c12
 * 只有原始打点（queueMs/batchTimings/generalWaitMs 等）。这里优先直接消费增量字段，
 * 缺失时用原有打点做结构兼容回退，并在 metricsMissing / criticalPathMissing 中如实标注。
 */

import { ErrorCodes } from "../src/utils/errors.js";
import { categoryKey, queryDigest } from "./queries.js";
import { redactString, redactValue, sanitizeMetricsForStorage } from "./redact.js";
import { roundMs, truncateText } from "./util.js";
import type {
  BenchMetrics,
  BenchOutcome,
  BenchSearchParams,
  CriticalPathMetric,
  RequestRecord,
  SingleSourceResult,
  SourceExecutionMetric,
  SourceMetricStatus,
} from "./types.js";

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

function metricNumber(metrics: BenchMetrics | undefined, key: string): number | undefined {
  if (!metrics) return undefined;
  return finiteNumber((metrics as unknown as Record<string, unknown>)[key]);
}

function errorStatusOf(error: SourceExecutionMetric["error"]): number | undefined {
  return finiteNumber(error?.status);
}

function legacySourceMetrics(metrics: BenchMetrics | undefined): SourceExecutionMetric[] {
  if (!metrics) return [];
  const out: SourceExecutionMetric[] = [];
  if (Array.isArray(metrics.batchTimings)) {
    metrics.batchTimings.forEach((batch, index) => {
      const errorKind = batch.error;
      const status: SourceMetricStatus = errorKind
        ? errorKind === "timeout"
          ? "timeout"
          : "failed"
        : batch.results > 0
          ? "success"
          : "empty";
      out.push({
        sourceId: batch.engines ? `searxng:${batch.engines}` : "searxng",
        role: "searxng",
        batch: index + 1,
        planned: true,
        called: true,
        status,
        callMs: batch.ms,
        rawCount: batch.results,
        ...(errorKind
          ? { error: { kind: errorKind, message: `searxng batch ${errorKind}` } }
          : {}),
      });
    });
  }
  if (Array.isArray(metrics.generalUpstreams)) {
    for (const upstream of metrics.generalUpstreams) {
      const status: SourceMetricStatus = !upstream.ok
        ? upstream.error === "timeout"
          ? "timeout"
          : "failed"
        : upstream.results > 0
          ? "success"
          : "empty";
      out.push({
        sourceId: upstream.id,
        role: "resident",
        planned: true,
        called: true,
        status,
        callMs: upstream.ms,
        rawCount: upstream.results,
        ...(!upstream.ok
          ? {
              error: {
                kind: upstream.error ?? "network",
                message: `${upstream.id} ${upstream.error ?? "failed"}`,
              },
            }
          : {}),
      });
    }
  }
  if (Array.isArray(metrics.reverseImage?.sources)) {
    for (const source of metrics.reverseImage.sources) {
      const status: SourceMetricStatus = !source.ok
        ? source.error === "timeout"
          ? "timeout"
          : "failed"
        : source.results > 0
          ? "success"
          : "empty";
      out.push({
        sourceId: source.name,
        role: "reverse_image",
        planned: true,
        called: true,
        status,
        callMs: source.ms,
        rawCount: source.results,
        ...(!source.ok
          ? { error: { kind: source.error ?? "network", message: `${source.name} ${source.error ?? "failed"}` } }
          : {}),
      });
    }
  }
  if (out.length === 0 && metrics && ((metrics.upstreamBatches ?? 0) > 0 || (metrics.upstreamMs ?? 0) > 0)) {
    out.push({
      sourceId: "searxng",
      role: "searxng",
      batch: 1,
      planned: true,
      called: true,
      status: (metrics.upstreamRaw ?? 0) > 0 ? "success" : "empty",
      callMs: metrics.upstreamMs,
      rawCount: metrics.upstreamRaw,
    });
  }
  return out;
}

function resolveSourceMetrics(metrics: BenchMetrics | undefined): {
  items: SourceExecutionMetric[];
  origin: RequestRecord["sourceMetricsOrigin"];
} {
  if (metrics && Array.isArray(metrics.sourceMetrics)) {
    return { items: metrics.sourceMetrics, origin: "metrics" };
  }
  const legacy = legacySourceMetrics(metrics);
  if (legacy.length > 0) return { items: legacy, origin: "legacy" };
  return { items: [], origin: metrics ? "metrics" : "none" };
}

export function deriveLegacyCriticalPath(
  metrics: BenchMetrics | undefined,
  wallMs: number,
  sources: readonly SourceExecutionMetric[],
): CriticalPathMetric {
  if (metrics?.criticalPath) return metrics.criticalPath;
  const totalMs = metricNumber(metrics, "totalMs") ?? wallMs;
  const preMs = metricNumber(metrics, "preMs") ?? 0;
  const queueMs = metricNumber(metrics, "queueMs");
  const upstreamMs = metricNumber(metrics, "upstreamMs") ?? 0;
  const generalWaitMs = metricNumber(metrics, "generalWaitMs");
  const localMs = metricNumber(metrics, "localMs") ?? 0;
  const mergeMs = metricNumber(metrics, "mergeMs") ?? 0;
  const renderMs = metricNumber(metrics, "renderMs") ?? 0;
  const residualMs = metricNumber(metrics, "residualMs") ?? 0;

  const stages: Record<string, number> = {};
  const routeMs = metricNumber(metrics, "routeMs");
  if (routeMs !== undefined) stages.route = routeMs;
  if (queueMs !== undefined) {
    stages.global_queue = queueMs;
    stages.pre_other = Math.max(0, preMs - queueMs);
  } else {
    stages.pre = preMs;
  }
  stages.upstream = upstreamMs;
  if (generalWaitMs !== undefined) stages.general_wait = generalWaitMs;
  const filterMs = metricNumber(metrics, "filterMs");
  stages[filterMs !== undefined ? "filter" : "local"] = filterMs ?? localMs;
  const fusionMs = metricNumber(metrics, "fusionMs");
  stages[fusionMs !== undefined ? "fusion" : "merge"] = fusionMs ?? mergeMs;
  const semanticMs = metricNumber(metrics, "semanticMs");
  if (semanticMs !== undefined) stages.semantic = semanticMs;
  stages.render = renderMs;
  const residualOther = Math.max(0, residualMs - (generalWaitMs ?? 0));
  if (residualOther > 0) stages.residual = residualOther;

  const workMs = sources.reduce((sum, source) => sum + (source.called ? source.callMs ?? 0 : 0), 0);
  let blockingStage = "unknown";
  let blockingValue = -1;
  for (const [name, value] of Object.entries(stages)) {
    if (value > blockingValue) {
      blockingValue = value;
      blockingStage = name;
    }
  }
  let blockingSource: string | undefined;
  let latestCall = -1;
  for (const source of sources) {
    if (!source.called) continue;
    const duration = source.callMs ?? 0;
    if (duration > latestCall) {
      latestCall = duration;
      blockingSource = source.sourceId;
    }
  }
  return {
    wallMs: totalMs,
    upstreamWorkMs: workMs,
    upstreamSpanMs: 0,
    globalQueueMs: queueMs ?? 0,
    concurrencyPeak: 0,
    blockingStage,
    ...(blockingSource ? { blockingSource } : {}),
    stages,
    sourceIntervals: [],
  };
}

function criticalPathMissing(
  metrics: BenchMetrics | undefined,
  sources: readonly SourceExecutionMetric[],
): string[] {
  if (metrics?.criticalPath) {
    const missing: string[] = [];
    const calledWithTimes = sources.filter(
      (source) => source.called && typeof source.startedAtMs === "number" && typeof source.endedAtMs === "number",
    );
    if (sources.some((s) => s.called) && calledWithTimes.length === 0) {
      missing.push("sourceMetrics.startedAtMs/endedAtMs");
    }
    return missing;
  }
  const missing: string[] = ["criticalPath"];
  if (!metrics) return [...missing, "metrics"];
  if (metrics.queueMs === undefined) missing.push("queueMs");
  if (metrics.generalWaitMs === undefined) missing.push("generalWaitMs");
  missing.push("upstreamSpanMs", "concurrencyPeak", "sourceIntervals");
  return missing;
}

function metricsMissingList(metrics: BenchMetrics | undefined, sourcesOrigin: string): string[] {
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
    if ((metrics as unknown as Record<string, unknown>)[key] === undefined) missing.push(key);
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
  params: BenchSearchParams;
  submittedAt: string;
  finishedAt: string;
  wallMs: number;
  outcome?: BenchOutcome;
  thrown?: unknown;
  metrics?: BenchMetrics;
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
    realtimeUpstreamHit = calledSources.some((source) => (source.cleanedCount ?? 0) > 0);
  } else if (finalCount !== undefined) {
    realtimeUpstreamHit = finalCount - parsed.localRecallCount > 0;
    derived.push("realtimeUpstreamHit=finalCount-vs-localRecall");
  }

  const fullQuota =
    finalCount !== undefined && input.effectiveLimit > 0 ? finalCount >= input.effectiveLimit : undefined;

  const sourceFailure = calledSources.some(
    (source) => source.status === "failed" || source.status === "timeout" || source.status === "cancelled",
  );
  const sourceSkipped = sourceMetrics.some((source) => source.status === "skipped");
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
    outcome?.cancelled === true ||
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
  const finalCount = result?.resultsCount;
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
