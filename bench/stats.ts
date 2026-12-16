/** T-09 统计汇总：总体/类别/源/批次分组、分位数（R-7）、比率与关键路径汇总。 */

import type { CriticalPathMetric, SourceExecutionMetric } from "../src/search/metrics.js";
import type { RequestRecord, RunManifest } from "./types.js";

export const QUANTILE_ALGORITHM = "linear interpolation (R-7 / type 7)";

export interface NumericStats {
  count: number;
  missingCount: number;
  avg: number | null;
  median: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export interface RateStat {
  numerator: number;
  denominator: number;
  rate: number | null;
}

export interface ThroughputStat {
  completed: number;
  wallSpanMs: number | null;
  requestsPerSecond: number | null;
  unfinishedCount: number;
}

export interface RequestGroupStats {
  group: string;
  sampleCount: number;
  missingCount: number;
  throughput: ThroughputStat;
  successRate: RateStat;
  realtimeUpstreamResultRate: RateStat;
  noUpstreamCount: number;
  noUpstreamReasons: Record<string, number>;
  finalNonEmptyRate: RateStat;
  fullQuotaRate: RateStat;
  cacheHitRate: RateStat;
  localOnlyCount: number;
  cacheHitCount: number;
  timeoutRate: RateStat;
  rateLimitRate: RateStat;
  degradedRate: RateStat;
  cancelRate: RateStat;
  incompleteRate: RateStat;
  latency: Record<string, NumericStats>;
  errorCodes: Record<string, number>;
  outcomeKinds: Record<string, number>;
  semanticStatusCounts: Record<string, number>;
  missingMetrics: string[];
}

export interface SourceStats {
  group: string;
  sampleCount: number;
  requestCount: number;
  sourceIds: string[];
  plannedCount: number;
  calledCount: number;
  statusCounts: Record<string, number>;
  failedCount: number;
  timeoutCount: number;
  cancelledCount: number;
  emptyCount: number;
  successCount: number;
  skippedCount: number;
  notTriggeredCount: number;
  rateLimitedCount: number;
  quotaExhaustedCount: number;
  callMs: NumericStats;
  queueMs: NumericStats;
  rawCount: NumericStats;
  cleanedCount: NumericStats;
  errorKinds: Record<string, number>;
  contribution: {
    known: boolean;
    independentTotal: number;
    sharedTotal: number;
    observationsWithContribution: number;
    missingCount: number;
  };
  missingMetrics: string[];
}

export interface CriticalPathSummary {
  metricsOriginCount: number;
  legacyOriginCount: number;
  singleOriginCount: number;
  upstreamWorkMs: NumericStats;
  upstreamSpanMs: NumericStats;
  globalQueueMs: NumericStats;
  concurrencyPeak: NumericStats;
  wallMs: NumericStats;
  blockingStageCounts: Record<string, number>;
  blockingSourceCounts: Record<string, number>;
  overlapDetectedCount: number;
  stageStats: Record<string, NumericStats>;
  sourceIntervalCount: number;
  batchTimeline: {
    recordsWithBatches: number;
    multiBatchRecords: number;
    sequentialBatchRecords: number;
    overlappingBatchRecords: number;
    unknownBatchOrderRecords: number;
  };
  missingMetrics: string[];
}

export interface RunSummary {
  schemaVersion: 1;
  runId: string;
  generatedAt: string;
  status: RunManifest["status"];
  measurementBoundary: RunManifest["measurementBoundary"];
  dataset: RunManifest["dataset"];
  parameters: RunManifest["parameters"];
  quantileAlgorithm: string;
  sampleCounts: {
    planned: number;
    completed: number;
    missing: number;
    unfinished: number;
    missingRequestIds: string[];
  };
  overall: RequestGroupStats;
  byCategory: Record<string, RequestGroupStats>;
  bySource: Record<string, SourceStats>;
  byBatch: Record<string, SourceStats>;
  criticalPathSummary: CriticalPathSummary;
  missingMetrics: string[];
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function quantileSorted(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  if (q <= 0) return sorted[0]!;
  if (q >= 1) return sorted[sorted.length - 1]!;
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower]!;
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower);
}

export function numericStats(values: ReadonlyArray<number | undefined | null>): NumericStats {
  const present = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const missingCount = values.length - present.length;
  if (present.length === 0) {
    return { count: 0, missingCount, avg: null, median: null, p90: null, p95: null, p99: null, max: null };
  }
  const sorted = [...present].sort((a, b) => a - b);
  return {
    count: present.length,
    missingCount,
    avg: present.reduce((sum, v) => sum + v, 0) / present.length,
    median: quantileSorted(sorted, 0.5),
    p90: quantileSorted(sorted, 0.9),
    p95: quantileSorted(sorted, 0.95),
    p99: quantileSorted(sorted, 0.99),
    max: sorted[sorted.length - 1]!,
  };
}

export function rateStat(numerator: number, denominator: number): RateStat {
  return { numerator, denominator, rate: denominator > 0 ? numerator / denominator : null };
}

function counterIncrement(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function metricNumber(record: RequestRecord, key: string): number | undefined {
  const metrics = record.metrics;
  if (!metrics) return undefined;
  return finite(metrics[key]);
}

function latencyValues(records: readonly RequestRecord[], key: string): Array<number | undefined> {
  if (key === "wallMs") return records.map((r) => finite(r.wallMs));
  if (key === "upstreamWorkMs") return records.map((r) => finite(r.criticalPath.upstreamWorkMs));
  if (key === "upstreamSpanMs") return records.map((r) => finite(r.criticalPath.upstreamSpanMs));
  if (key === "criticalPathWallMs") return records.map((r) => finite(r.criticalPath.wallMs));
  if (key === "concurrencyPeak") return records.map((r) => finite(r.criticalPath.concurrencyPeak));
  return records.map((r) => metricNumber(r, key));
}

function computeThroughput(records: readonly RequestRecord[], plannedCount: number): ThroughputStat {
  const submitted = records
    .map((r) => Date.parse(r.submittedAt))
    .filter((n) => Number.isFinite(n));
  const finished = records
    .map((r) => Date.parse(r.finishedAt))
    .filter((n) => Number.isFinite(n));
  if (submitted.length === 0 || finished.length === 0) {
    return {
      completed: records.length,
      wallSpanMs: null,
      requestsPerSecond: null,
      unfinishedCount: Math.max(0, plannedCount - records.length),
    };
  }
  const first = Math.min(...submitted);
  const last = Math.max(...finished);
  const span = Math.max(0, last - first);
  return {
    completed: records.length,
    wallSpanMs: span,
    requestsPerSecond: span > 0 ? records.length / (span / 1000) : null,
    unfinishedCount: Math.max(0, plannedCount - records.length),
  };
}

export const LATENCY_KEYS = [
  "wallMs",
  "totalMs",
  "preMs",
  "queueMs",
  "upstreamMs",
  "generalWaitMs",
  "localMs",
  "mergeMs",
  "renderMs",
  "residualMs",
  "routeMs",
  "filterMs",
  "fusionMs",
  "semanticMs",
  "upstreamWorkMs",
  "upstreamSpanMs",
  "criticalPathWallMs",
] as const;

export function computeRequestGroupStats(
  group: string,
  records: readonly RequestRecord[],
  plannedCount = records.length,
): RequestGroupStats {
  const errors: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  const semantic: Record<string, number> = {};
  const noUpstreamReasons: Record<string, number> = {};
  const missing = new Set<string>();
  for (const record of records) {
    if (record.errorCode) counterIncrement(errors, record.errorCode);
    if (record.outcomeKind) counterIncrement(outcomes, record.outcomeKind);
    counterIncrement(semantic, record.semanticStatus);
    if (!record.upstreamInvoked) counterIncrement(noUpstreamReasons, record.upstreamInvokedReason);
    for (const item of record.metricsMissing) missing.add(item);
    for (const item of record.criticalPathMissing) {
      missing.add(item === "criticalPath" || item.startsWith("criticalPath.") ? item : `criticalPath.${item}`);
    }
  }
  const latency: Record<string, NumericStats> = {};
  for (const key of LATENCY_KEYS) {
    latency[key] = numericStats(latencyValues(records, key));
  }
  const upstreamQueried = records.filter((r) => r.upstreamInvoked);
  const noUpstreamCount = records.length - upstreamQueried.length;
  const finalCountKnown = records.filter((r) => r.finalCount !== undefined);
  return {
    group,
    sampleCount: records.length,
    missingCount: Math.max(0, plannedCount - records.length),
    throughput: computeThroughput(records, plannedCount),
    successRate: rateStat(records.filter((r) => r.ok).length, records.length),
    realtimeUpstreamResultRate: rateStat(
      upstreamQueried.filter((r) => r.realtimeUpstreamHit === true).length,
      upstreamQueried.length,
    ),
    noUpstreamCount,
    noUpstreamReasons,
    finalNonEmptyRate: rateStat(
      finalCountKnown.filter((r) => (r.finalCount ?? 0) > 0).length,
      records.length,
    ),
    fullQuotaRate: rateStat(records.filter((r) => r.fullQuota === true).length, records.length),
    cacheHitRate: rateStat(records.filter((r) => r.cacheHit).length, records.length),
    localOnlyCount: records.filter((r) => r.localOnly).length,
    cacheHitCount: records.filter((r) => r.cacheHit).length,
    timeoutRate: rateStat(records.filter((r) => r.timedOut).length, records.length),
    rateLimitRate: rateStat(records.filter((r) => r.rateLimited).length, records.length),
    degradedRate: rateStat(records.filter((r) => r.degraded).length, records.length),
    cancelRate: rateStat(records.filter((r) => r.cancelled).length, records.length),
    incompleteRate: rateStat(records.filter((r) => r.incomplete).length, records.length),
    latency,
    errorCodes: errors,
    outcomeKinds: outcomes,
    semanticStatusCounts: semantic,
    missingMetrics: [...missing].sort(),
  };
}

function isSourceRateLimited(source: SourceExecutionMetric): boolean {
  const error = source.error;
  if (!error) return false;
  return (
    error.status === 429 ||
    error.retryAfterMs !== undefined ||
    /RATE_LIMIT|TOO_MANY_REQUESTS/i.test(error.upstreamCode ?? "") ||
    /(?:HTTP\s*429|\b429\b|rate.?limit|too many requests|限流)/i.test(error.message)
  );
}

function isSourceQuotaExhausted(source: SourceExecutionMetric): boolean {
  return source.error?.quotaExhausted === true || source.billing?.quotaExhausted === true || source.error?.status === 402;
}

export function computeSourceStats(
  group: string,
  entries: ReadonlyArray<{ requestId: string; source: SourceExecutionMetric }>,
): SourceStats {
  const requestIds = new Set<string>();
  const sourceIds = new Set<string>();
  const statusCounts: Record<string, number> = {};
  const errorKinds: Record<string, number> = {};
  const missing = new Set<string>();
  let independentTotal = 0;
  let sharedTotal = 0;
  let withContribution = 0;
  for (const { requestId, source } of entries) {
    requestIds.add(requestId);
    sourceIds.add(source.sourceId);
    counterIncrement(statusCounts, source.status);
    if (source.error) counterIncrement(errorKinds, source.error.kind);
    if (
      source.called &&
      (source.independentContribution !== undefined || source.sharedCandidates !== undefined)
    ) {
      withContribution += 1;
      independentTotal += source.independentContribution ?? 0;
      sharedTotal += source.sharedCandidates ?? 0;
    }
    if (source.called && source.callMs === undefined) missing.add("callMs");
    if (source.called && source.cleanedCount === undefined) missing.add("cleanedCount");
    if (source.called && (source.startedAtMs === undefined || source.endedAtMs === undefined)) {
      missing.add("startedAtMs/endedAtMs");
    }
    if (source.called && source.queueMs === undefined) missing.add("queueMs");
  }
  const sources = entries.map((entry) => entry.source);
  const calledSources = sources.filter((source) => source.called);
  if (calledSources.length > 0 && withContribution < calledSources.length) {
    missing.add("independentContribution");
  }
  const missingCount = calledSources.length - withContribution;
  return {
    group,
    sampleCount: sources.length,
    requestCount: requestIds.size,
    sourceIds: [...sourceIds].sort(),
    plannedCount: sources.filter((s) => s.planned).length,
    calledCount: sources.filter((s) => s.called).length,
    statusCounts,
    failedCount: statusCounts.failed ?? 0,
    timeoutCount: statusCounts.timeout ?? 0,
    cancelledCount: statusCounts.cancelled ?? 0,
    emptyCount: statusCounts.empty ?? 0,
    successCount: statusCounts.success ?? 0,
    skippedCount: statusCounts.skipped ?? 0,
    notTriggeredCount: statusCounts.not_triggered ?? 0,
    rateLimitedCount: sources.filter(isSourceRateLimited).length,
    quotaExhaustedCount: sources.filter(isSourceQuotaExhausted).length,
    callMs: numericStats(sources.map((s) => s.callMs)),
    queueMs: numericStats(sources.map((s) => s.queueMs)),
    rawCount: numericStats(sources.map((s) => s.rawCount)),
    cleanedCount: numericStats(sources.map((s) => s.cleanedCount)),
    errorKinds,
    contribution: {
      known: calledSources.length > 0 && withContribution === calledSources.length,
      independentTotal,
      sharedTotal,
      observationsWithContribution: withContribution,
      missingCount,
    },
    missingMetrics: [...missing].sort(),
  };
}

function batchDependencyStats(records: readonly RequestRecord[]): CriticalPathSummary["batchTimeline"] {
  let recordsWithBatches = 0;
  let multiBatchRecords = 0;
  let sequentialBatchRecords = 0;
  let overlappingBatchRecords = 0;
  let unknownBatchOrderRecords = 0;
  for (const record of records) {
    const called = record.sourceMetrics.filter((s) => s.called && s.batch !== undefined);
    if (called.length === 0) continue;
    recordsWithBatches += 1;
    const batches = new Map<number, { starts: number[]; ends: number[] }>();
    for (const source of called) {
      const batch = source.batch!;
      const entry = batches.get(batch) ?? { starts: [], ends: [] };
      if (source.startedAtMs !== undefined) entry.starts.push(source.startedAtMs);
      if (source.endedAtMs !== undefined) entry.ends.push(source.endedAtMs);
      batches.set(batch, entry);
    }
    if (batches.size <= 1) continue;
    multiBatchRecords += 1;
    const ordered = [...batches.entries()].sort((a, b) => a[0] - b[0]);
    if (ordered.some(([, value]) => value.starts.length === 0 || value.ends.length === 0)) {
      unknownBatchOrderRecords += 1;
      continue;
    }
    let sequential = true;
    let overlapping = false;
    let previousEnd = Math.max(...ordered[0]![1].ends);
    for (let i = 1; i < ordered.length; i++) {
      const start = Math.min(...ordered[i]![1].starts);
      const end = Math.max(...ordered[i]![1].ends);
      if (start < previousEnd - 0.5) overlapping = true;
      if (start < previousEnd - 0.5) sequential = false;
      previousEnd = Math.max(previousEnd, end);
    }
    if (overlapping) overlappingBatchRecords += 1;
    else if (sequential) sequentialBatchRecords += 1;
    else unknownBatchOrderRecords += 1;
  }
  return {
    recordsWithBatches,
    multiBatchRecords,
    sequentialBatchRecords,
    overlappingBatchRecords,
    unknownBatchOrderRecords,
  };
}

export function computeCriticalPathSummary(records: readonly RequestRecord[]): CriticalPathSummary {
  const blockingStageCounts: Record<string, number> = {};
  const blockingSourceCounts: Record<string, number> = {};
  const stageValues = new Map<string, Array<number | undefined>>();
  const missing = new Set<string>();
  let metricsOriginCount = 0;
  let legacyOriginCount = 0;
  let singleOriginCount = 0;
  let overlapDetectedCount = 0;
  let sourceIntervalCount = 0;
  for (const record of records) {
    const cp: CriticalPathMetric = record.criticalPath;
    if (record.criticalPathOrigin === "metrics") metricsOriginCount += 1;
    else if (record.criticalPathOrigin === "single-source") singleOriginCount += 1;
    else legacyOriginCount += 1;
    for (const item of record.criticalPathMissing) missing.add(item);
    counterIncrement(blockingStageCounts, cp.blockingStage);
    if (cp.blockingSource) counterIncrement(blockingSourceCounts, cp.blockingSource);
    if (cp.sourceIntervals.length > 0) sourceIntervalCount += cp.sourceIntervals.length;
    if (cp.upstreamSpanMs > 0 && cp.upstreamWorkMs > cp.upstreamSpanMs + 0.01) overlapDetectedCount += 1;
    for (const [stage, value] of Object.entries(cp.stages)) {
      const list = stageValues.get(stage) ?? [];
      list.push(finite(value));
      stageValues.set(stage, list);
    }
  }
  const stageStats: Record<string, NumericStats> = {};
  for (const key of [...stageValues.keys()].sort()) {
    stageStats[key] = numericStats(stageValues.get(key)!);
  }
  return {
    metricsOriginCount,
    legacyOriginCount,
    singleOriginCount,
    upstreamWorkMs: numericStats(records.map((r) => r.criticalPath.upstreamWorkMs)),
    upstreamSpanMs: numericStats(records.map((r) => r.criticalPath.upstreamSpanMs)),
    globalQueueMs: numericStats(records.map((r) => r.criticalPath.globalQueueMs)),
    concurrencyPeak: numericStats(records.map((r) => r.criticalPath.concurrencyPeak)),
    wallMs: numericStats(records.map((r) => r.criticalPath.wallMs)),
    blockingStageCounts,
    blockingSourceCounts,
    overlapDetectedCount,
    stageStats,
    sourceIntervalCount,
    batchTimeline: batchDependencyStats(records),
    missingMetrics: [...missing].sort(),
  };
}

export function computeSummary(
  manifest: RunManifest,
  records: readonly RequestRecord[],
  options: { missingRequestIds?: readonly string[] } = {},
): RunSummary {
  const missingIds = options.missingRequestIds ?? manifest.missingRequestIds ?? [];
  const planned = manifest.progress.plannedCount || manifest.dataset.totalQueries;
  const byCategory: Record<string, RequestGroupStats> = {};
  const bySourceEntries = new Map<string, Array<{ requestId: string; source: SourceExecutionMetric }>>();
  const byBatchEntries = new Map<string, Array<{ requestId: string; source: SourceExecutionMetric }>>();
  const categoryGroups = new Map<string, RequestRecord[]>();
  for (const record of records) {
    const list = categoryGroups.get(record.categoryKey) ?? [];
    list.push(record);
    categoryGroups.set(record.categoryKey, list);
    for (const source of record.sourceMetrics) {
      const sourceList = bySourceEntries.get(source.sourceId) ?? [];
      sourceList.push({ requestId: record.requestId, source });
      bySourceEntries.set(source.sourceId, sourceList);
      const batchKey = source.batch !== undefined ? `batch-${source.batch}` : "unbatched";
      const batchList = byBatchEntries.get(batchKey) ?? [];
      batchList.push({ requestId: record.requestId, source });
      byBatchEntries.set(batchKey, batchList);
    }
  }
  for (const [key, list] of categoryGroups) {
    byCategory[key] = computeRequestGroupStats(key, list);
  }
  const bySource: Record<string, SourceStats> = {};
  for (const key of [...bySourceEntries.keys()].sort()) {
    bySource[key] = computeSourceStats(key, bySourceEntries.get(key)!);
  }
  const byBatch: Record<string, SourceStats> = {};
  for (const key of [...byBatchEntries.keys()].sort()) {
    byBatch[key] = computeSourceStats(key, byBatchEntries.get(key)!);
  }
  const overall = computeRequestGroupStats("overall", records, planned);
  const criticalPathSummary = computeCriticalPathSummary(records);
  const missing = new Set<string>([
    ...overall.missingMetrics,
    ...criticalPathSummary.missingMetrics,
  ]);
  return {
    schemaVersion: 1,
    runId: manifest.runId,
    generatedAt: new Date().toISOString(),
    status: manifest.status,
    measurementBoundary: manifest.measurementBoundary,
    dataset: manifest.dataset,
    parameters: manifest.parameters,
    quantileAlgorithm: QUANTILE_ALGORITHM,
    sampleCounts: {
      planned,
      completed: records.length,
      missing: missingIds.length,
      unfinished: Math.max(0, planned - records.length),
      missingRequestIds: [...missingIds],
    },
    overall,
    byCategory,
    bySource,
    byBatch,
    criticalPathSummary,
    missingMetrics: [...missing].sort(),
  };
}
