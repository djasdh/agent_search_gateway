/** T-09 统计汇总：总体/类别/源/批次分组、分位数（R-7）、比率与关键路径汇总。 */

import type { SourceExecutionMetric } from "../src/search/metrics.js";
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
  singleOriginCount: number;
  missingOriginCount: number;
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
  if (key === "upstreamWorkMs") return records.map((r) => finite(r.criticalPath?.upstreamWorkMs));
  if (key === "upstreamSpanMs") return records.map((r) => finite(r.criticalPath?.upstreamSpanMs));
  if (key === "criticalPathWallMs") return records.map((r) => finite(r.criticalPath?.wallMs));
  if (key === "concurrencyPeak") return records.map((r) => finite(r.criticalPath?.concurrencyPeak));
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

interface GroupCounters {
  errors: Record<string, number>;
  outcomes: Record<string, number>;
  semantic: Record<string, number>;
  noUpstreamReasons: Record<string, number>;
  missing: Set<string>;
}

function criticalPathMissingKey(item: string): string {
  return item === "criticalPath" || item.startsWith("criticalPath.") ? item : `criticalPath.${item}`;
}

function accumulateGroupRecord(record: RequestRecord, counters: GroupCounters): void {
  if (record.errorCode) counterIncrement(counters.errors, record.errorCode);
  if (record.outcomeKind) counterIncrement(counters.outcomes, record.outcomeKind);
  counterIncrement(counters.semantic, record.semanticStatus);
  if (!record.upstreamInvoked) counterIncrement(counters.noUpstreamReasons, record.upstreamInvokedReason);
  for (const item of record.metricsMissing) counters.missing.add(item);
  for (const item of record.criticalPathMissing) counters.missing.add(criticalPathMissingKey(item));
}

function computeGroupLatency(records: readonly RequestRecord[]): Record<string, NumericStats> {
  const latency: Record<string, NumericStats> = {};
  for (const key of LATENCY_KEYS) {
    latency[key] = numericStats(latencyValues(records, key));
  }
  return latency;
}

export function computeRequestGroupStats(
  group: string,
  records: readonly RequestRecord[],
  plannedCount = records.length,
): RequestGroupStats {
  const counters: GroupCounters = {
    errors: {},
    outcomes: {},
    semantic: {},
    noUpstreamReasons: {},
    missing: new Set<string>(),
  };
  for (const record of records) accumulateGroupRecord(record, counters);
  const upstreamQueried = records.filter((r) => r.upstreamInvoked);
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
    noUpstreamCount: records.length - upstreamQueried.length,
    noUpstreamReasons: counters.noUpstreamReasons,
    finalNonEmptyRate: rateStat(
      finalCountKnown.filter((r) => (r.finalCount ?? 0) > 0).length,
      records.length,
    ),
    fullQuotaRate: rateStat(records.filter((r) => r.fullQuota === true).length, records.length),
    timeoutRate: rateStat(records.filter((r) => r.timedOut).length, records.length),
    rateLimitRate: rateStat(records.filter((r) => r.rateLimited).length, records.length),
    degradedRate: rateStat(records.filter((r) => r.degraded).length, records.length),
    cancelRate: rateStat(records.filter((r) => r.cancelled).length, records.length),
    incompleteRate: rateStat(records.filter((r) => r.incomplete).length, records.length),
    latency: computeGroupLatency(records),
    errorCodes: counters.errors,
    outcomeKinds: counters.outcomes,
    semanticStatusCounts: counters.semantic,
    missingMetrics: [...counters.missing].sort(),
  };
}

function isRateLimitError(error: NonNullable<SourceExecutionMetric["error"]>): boolean {
  if (error.kind === "rate_limited" || error.status === 429) return true;
  if (error.retryAfterMs !== undefined) return true;
  return /RATE_LIMIT|TOO_MANY_REQUESTS/i.test(error.upstreamCode ?? "");
}

export function isSourceRateLimited(source: SourceExecutionMetric): boolean {
  if (source.skipReason === "rate_limited") return true;
  return source.error ? isRateLimitError(source.error) : false;
}

function isQuotaExhaustedError(error: NonNullable<SourceExecutionMetric["error"]>): boolean {
  if (error.kind === "quota_exhausted" || error.quotaExhausted === true) return true;
  return error.status === 402;
}

export function isSourceQuotaExhausted(source: SourceExecutionMetric): boolean {
  if (source.skipReason === "quota_exhausted") return true;
  if (source.error && isQuotaExhaustedError(source.error)) return true;
  return source.billing?.quotaExhausted === true;
}

interface SourceEntry {
  requestId: string;
  source: SourceExecutionMetric;
}

interface SourceAccumulator {
  requestIds: Set<string>;
  sourceIds: Set<string>;
  statusCounts: Record<string, number>;
  errorKinds: Record<string, number>;
  missing: Set<string>;
  independentTotal: number;
  sharedTotal: number;
  withContribution: number;
}

function createSourceAccumulator(): SourceAccumulator {
  return {
    requestIds: new Set<string>(),
    sourceIds: new Set<string>(),
    statusCounts: {},
    errorKinds: {},
    missing: new Set<string>(),
    independentTotal: 0,
    sharedTotal: 0,
    withContribution: 0,
  };
}

function hasSourceContribution(source: SourceExecutionMetric): boolean {
  return (
    source.called &&
    (source.independentContribution !== undefined || source.sharedCandidates !== undefined)
  );
}

function recordSourceMissing(source: SourceExecutionMetric, missing: Set<string>): void {
  if (!source.called) return;
  if (source.callMs === undefined) missing.add("callMs");
  if (source.cleanedCount === undefined) missing.add("cleanedCount");
  if (source.startedAtMs === undefined || source.endedAtMs === undefined) {
    missing.add("startedAtMs/endedAtMs");
  }
  if (source.queueMs === undefined) missing.add("queueMs");
}

function accumulateSourceEntry(entry: SourceEntry, acc: SourceAccumulator): void {
  acc.requestIds.add(entry.requestId);
  acc.sourceIds.add(entry.source.sourceId);
  counterIncrement(acc.statusCounts, entry.source.status);
  if (entry.source.error) counterIncrement(acc.errorKinds, entry.source.error.kind);
  if (hasSourceContribution(entry.source)) {
    acc.withContribution += 1;
    acc.independentTotal += entry.source.independentContribution ?? 0;
    acc.sharedTotal += entry.source.sharedCandidates ?? 0;
  }
  recordSourceMissing(entry.source, acc.missing);
}

function addContributionMissing(calledCount: number, acc: SourceAccumulator): void {
  if (calledCount > 0 && acc.withContribution < calledCount) {
    acc.missing.add("independentContribution");
  }
}

function countStatus(statusCounts: Record<string, number>, status: string): number {
  return statusCounts[status] ?? 0;
}

function buildSourceStats(
  group: string,
  sources: SourceExecutionMetric[],
  calledSources: SourceExecutionMetric[],
  acc: SourceAccumulator,
): SourceStats {
  return {
    group,
    sampleCount: sources.length,
    requestCount: acc.requestIds.size,
    sourceIds: [...acc.sourceIds].sort(),
    plannedCount: sources.filter((s) => s.planned).length,
    calledCount: sources.filter((s) => s.called).length,
    statusCounts: acc.statusCounts,
    failedCount: countStatus(acc.statusCounts, "failed"),
    timeoutCount: countStatus(acc.statusCounts, "timeout"),
    cancelledCount: countStatus(acc.statusCounts, "cancelled"),
    emptyCount: countStatus(acc.statusCounts, "empty"),
    successCount: countStatus(acc.statusCounts, "success"),
    skippedCount: countStatus(acc.statusCounts, "skipped"),
    notTriggeredCount: countStatus(acc.statusCounts, "not_triggered"),
    rateLimitedCount: sources.filter(isSourceRateLimited).length,
    quotaExhaustedCount: sources.filter(isSourceQuotaExhausted).length,
    callMs: numericStats(sources.map((s) => s.callMs)),
    queueMs: numericStats(sources.map((s) => s.queueMs)),
    rawCount: numericStats(sources.map((s) => s.rawCount)),
    cleanedCount: numericStats(sources.map((s) => s.cleanedCount)),
    errorKinds: acc.errorKinds,
    contribution: {
      known: calledSources.length > 0 && acc.withContribution === calledSources.length,
      independentTotal: acc.independentTotal,
      sharedTotal: acc.sharedTotal,
      observationsWithContribution: acc.withContribution,
      missingCount: calledSources.length - acc.withContribution,
    },
    missingMetrics: [...acc.missing].sort(),
  };
}

export function computeSourceStats(
  group: string,
  entries: ReadonlyArray<{ requestId: string; source: SourceExecutionMetric }>,
): SourceStats {
  const acc = createSourceAccumulator();
  for (const entry of entries) accumulateSourceEntry(entry, acc);
  const sources = entries.map((entry) => entry.source);
  const calledSources = sources.filter((source) => source.called);
  addContributionMissing(calledSources.length, acc);
  return buildSourceStats(group, sources, calledSources, acc);
}

interface BatchTimingGroup {
  starts: number[];
  ends: number[];
}

type BatchOrder = "sequential" | "overlapping" | "unknown";

function collectBatchTimings(sources: readonly SourceExecutionMetric[]): Map<number, BatchTimingGroup> {
  const batches = new Map<number, BatchTimingGroup>();
  for (const source of sources) {
    const batch = source.batch!;
    const entry = batches.get(batch) ?? { starts: [], ends: [] };
    if (source.startedAtMs !== undefined) entry.starts.push(source.startedAtMs);
    if (source.endedAtMs !== undefined) entry.ends.push(source.endedAtMs);
    batches.set(batch, entry);
  }
  return batches;
}

function hasIncompleteBatchTiming(ordered: Array<[number, BatchTimingGroup]>): boolean {
  return ordered.some(([, value]) => value.starts.length === 0 || value.ends.length === 0);
}

function hasBatchOverlap(ordered: Array<[number, BatchTimingGroup]>): boolean {
  let previousEnd = Math.max(...ordered[0]![1].ends);
  let overlapping = false;
  for (let i = 1; i < ordered.length; i++) {
    const group = ordered[i]![1];
    const start = Math.min(...group.starts);
    if (start < previousEnd - 0.5) overlapping = true;
    previousEnd = Math.max(previousEnd, Math.max(...group.ends));
  }
  return overlapping;
}

function classifyBatchOrder(batches: Map<number, BatchTimingGroup>): BatchOrder {
  const ordered = [...batches.entries()].sort((a, b) => a[0] - b[0]);
  if (hasIncompleteBatchTiming(ordered)) return "unknown";
  return hasBatchOverlap(ordered) ? "overlapping" : "sequential";
}

function accumulateBatchRecord(
  record: RequestRecord,
  counts: CriticalPathSummary["batchTimeline"],
): void {
  const called = record.sourceMetrics.filter((s) => s.called && s.batch !== undefined);
  if (called.length === 0) return;
  counts.recordsWithBatches += 1;
  const batches = collectBatchTimings(called);
  if (batches.size <= 1) return;
  counts.multiBatchRecords += 1;
  const order = classifyBatchOrder(batches);
  if (order === "overlapping") counts.overlappingBatchRecords += 1;
  else if (order === "sequential") counts.sequentialBatchRecords += 1;
  else counts.unknownBatchOrderRecords += 1;
}

function batchDependencyStats(records: readonly RequestRecord[]): CriticalPathSummary["batchTimeline"] {
  const counts: CriticalPathSummary["batchTimeline"] = {
    recordsWithBatches: 0,
    multiBatchRecords: 0,
    sequentialBatchRecords: 0,
    overlappingBatchRecords: 0,
    unknownBatchOrderRecords: 0,
  };
  for (const record of records) accumulateBatchRecord(record, counts);
  return counts;
}

interface CriticalPathAccumulator {
  blockingStageCounts: Record<string, number>;
  blockingSourceCounts: Record<string, number>;
  stageValues: Map<string, Array<number | undefined>>;
  missing: Set<string>;
  metricsOriginCount: number;
  singleOriginCount: number;
  missingOriginCount: number;
  overlapDetectedCount: number;
  sourceIntervalCount: number;
}

function createCriticalPathAccumulator(): CriticalPathAccumulator {
  return {
    blockingStageCounts: {},
    blockingSourceCounts: {},
    stageValues: new Map<string, Array<number | undefined>>(),
    missing: new Set<string>(),
    metricsOriginCount: 0,
    singleOriginCount: 0,
    missingOriginCount: 0,
    overlapDetectedCount: 0,
    sourceIntervalCount: 0,
  };
}

function addCriticalPathOrigin(
  origin: RequestRecord["criticalPathOrigin"],
  acc: CriticalPathAccumulator,
): void {
  if (origin === "metrics") acc.metricsOriginCount += 1;
  else if (origin === "single-source") acc.singleOriginCount += 1;
  else acc.missingOriginCount += 1;
}

function addStageValues(
  stageValues: Map<string, Array<number | undefined>>,
  stages: Record<string, number>,
): void {
  for (const [stage, value] of Object.entries(stages)) {
    const list = stageValues.get(stage) ?? [];
    list.push(finite(value));
    stageValues.set(stage, list);
  }
}

function accumulateCriticalPathRecord(record: RequestRecord, acc: CriticalPathAccumulator): void {
  for (const item of record.criticalPathMissing) acc.missing.add(item);
  const cp = record.criticalPath;
  if (!cp) {
    acc.missingOriginCount += 1;
    return;
  }
  addCriticalPathOrigin(record.criticalPathOrigin, acc);
  counterIncrement(acc.blockingStageCounts, cp.blockingStage);
  if (cp.blockingSource) counterIncrement(acc.blockingSourceCounts, cp.blockingSource);
  if (cp.sourceIntervals.length > 0) acc.sourceIntervalCount += cp.sourceIntervals.length;
  if (cp.upstreamSpanMs > 0 && cp.upstreamWorkMs > cp.upstreamSpanMs + 0.01) {
    acc.overlapDetectedCount += 1;
  }
  addStageValues(acc.stageValues, cp.stages);
}

function buildStageStats(stageValues: Map<string, Array<number | undefined>>): Record<string, NumericStats> {
  const stageStats: Record<string, NumericStats> = {};
  for (const key of [...stageValues.keys()].sort()) {
    stageStats[key] = numericStats(stageValues.get(key)!);
  }
  return stageStats;
}

export function computeCriticalPathSummary(records: readonly RequestRecord[]): CriticalPathSummary {
  const acc = createCriticalPathAccumulator();
  for (const record of records) accumulateCriticalPathRecord(record, acc);
  return {
    metricsOriginCount: acc.metricsOriginCount,
    singleOriginCount: acc.singleOriginCount,
    missingOriginCount: acc.missingOriginCount,
    upstreamWorkMs: numericStats(records.map((r) => r.criticalPath?.upstreamWorkMs)),
    upstreamSpanMs: numericStats(records.map((r) => r.criticalPath?.upstreamSpanMs)),
    globalQueueMs: numericStats(records.map((r) => r.criticalPath?.globalQueueMs)),
    concurrencyPeak: numericStats(records.map((r) => r.criticalPath?.concurrencyPeak)),
    wallMs: numericStats(records.map((r) => r.criticalPath?.wallMs)),
    blockingStageCounts: acc.blockingStageCounts,
    blockingSourceCounts: acc.blockingSourceCounts,
    overlapDetectedCount: acc.overlapDetectedCount,
    stageStats: buildStageStats(acc.stageValues),
    sourceIntervalCount: acc.sourceIntervalCount,
    batchTimeline: batchDependencyStats(records),
    missingMetrics: [...acc.missing].sort(),
  };
}

interface SummaryGroupings {
  categoryGroups: Map<string, RequestRecord[]>;
  bySourceEntries: Map<string, SourceEntry[]>;
  byBatchEntries: Map<string, SourceEntry[]>;
}

function createSummaryGroupings(): SummaryGroupings {
  return {
    categoryGroups: new Map<string, RequestRecord[]>(),
    bySourceEntries: new Map<string, SourceEntry[]>(),
    byBatchEntries: new Map<string, SourceEntry[]>(),
  };
}

function pushGroupItem<T>(map: Map<string, T[]>, key: string, item: T): void {
  const list = map.get(key) ?? [];
  list.push(item);
  map.set(key, list);
}

function batchKeyOf(source: SourceExecutionMetric): string {
  return source.batch !== undefined ? `batch-${source.batch}` : "unbatched";
}

function addRecordGroupings(record: RequestRecord, groups: SummaryGroupings): void {
  pushGroupItem(groups.categoryGroups, record.categoryKey, record);
  for (const source of record.sourceMetrics) {
    const entry: SourceEntry = { requestId: record.requestId, source };
    pushGroupItem(groups.bySourceEntries, source.sourceId, entry);
    pushGroupItem(groups.byBatchEntries, batchKeyOf(source), entry);
  }
}

function groupCategoryStats(groups: Map<string, RequestRecord[]>): Record<string, RequestGroupStats> {
  const byCategory: Record<string, RequestGroupStats> = {};
  for (const [key, list] of groups) {
    byCategory[key] = computeRequestGroupStats(key, list);
  }
  return byCategory;
}

function groupSourceStats(entries: Map<string, SourceEntry[]>): Record<string, SourceStats> {
  const result: Record<string, SourceStats> = {};
  for (const key of [...entries.keys()].sort()) {
    result[key] = computeSourceStats(key, entries.get(key)!);
  }
  return result;
}

export function computeSummary(
  manifest: RunManifest,
  records: readonly RequestRecord[],
  options: { missingRequestIds?: readonly string[] } = {},
): RunSummary {
  const missingIds = options.missingRequestIds ?? manifest.missingRequestIds ?? [];
  const planned = manifest.progress.plannedCount || manifest.dataset.totalQueries;
  const groups = createSummaryGroupings();
  for (const record of records) addRecordGroupings(record, groups);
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
    byCategory: groupCategoryStats(groups.categoryGroups),
    bySource: groupSourceStats(groups.bySourceEntries),
    byBatch: groupSourceStats(groups.byBatchEntries),
    criticalPathSummary,
    missingMetrics: [...missing].sort(),
  };
}
