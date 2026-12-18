/** 观测类型（T-02 / T-03 / T-04）：请求级、源级与关键路径。 */

export type SourceMetricStatus =
  | "skipped"
  | "not_triggered"
  | "success"
  | "empty"
  | "failed"
  | "timeout"
  | "cancelled";

export interface SourceErrorMetric {
  kind: string;
  message: string;
  status?: number;
  upstreamCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  quotaExhausted?: boolean;
  source?: string;
}

export interface SourceBillingMetric {
  /** 实际调用次数（含失败/取消；未知计费仍计数）。 */
  calls: number;
  billedCalls?: number;
  estimatedCostUsd?: number;
  billingKnown: boolean;
  quotaExhausted?: boolean;
}

export interface SourceExecutionMetric {
  sourceId: string;
  role: "resident" | "rotating" | "fallback" | "explicit" | "searxng";
  batch?: number;
  planned: boolean;
  called: boolean;
  status: SourceMetricStatus;
  skipReason?: string;
  selectedReason?: string;
  queueMs?: number;
  callMs?: number;
  /** 相对请求开始的起止时间（ms），用于复原并发重叠（T-04）。 */
  startedAtMs?: number;
  endedAtMs?: number;
  /** 交给源适配器的召回目标，不代表远端返回量；自主召回时缺省。 */
  recallLimit?: number;
  rawCount?: number;
  cleanedCount?: number;
  /** 按正式去重规则仅由该源提供的候选数。 */
  independentContribution?: number;
  /** 与其他源共享的候选数（不计入独立贡献）。 */
  sharedCandidates?: number;
  error?: SourceErrorMetric;
  billing?: SourceBillingMetric;
}

export interface CriticalPathMetric {
  wallMs: number;
  /** 并行源的调用耗时之和（累计工作量，不是端到端耗时）。 */
  upstreamWorkMs: number;
  /** 并行调用的时间并集跨度。 */
  upstreamSpanMs: number;
  globalQueueMs: number;
  concurrencyPeak: number;
  blockingStage: string;
  blockingSource?: string;
  /** 顶层阶段耗时；子阶段不重复计入上游等待占比。 */
  stages: Record<string, number>;
  sourceIntervals: Array<{ sourceId: string; startMs: number; endMs: number }>;
}

export interface RoutePlanMetricCandidate {
  sourceId: string;
  role: string;
  batch: number;
  priority: number;
  enabled: boolean;
  available: boolean;
  skipReason?: string;
  reason: string;
}

export interface RoutePlanMetric {
  category: string;
  categories: string[];
  mode: string;
  signature: string;
  resident: string[];
  rotatingBatches: Array<{ index: number; sources: string[] }>;
  fallback: string[];
  candidates: RoutePlanMetricCandidate[];
  issues: Array<{ path: string; reason: string; message: string }>;
}

type TimedSource = SourceExecutionMetric & { startedAtMs: number; endedAtMs: number };

function hasTimeline(source: SourceExecutionMetric): source is TimedSource {
  if (!source.called) return false;
  if (typeof source.startedAtMs !== "number") return false;
  if (typeof source.endedAtMs !== "number") return false;
  return source.endedAtMs >= source.startedAtMs;
}

function buildSourceIntervals(
  sources: readonly SourceExecutionMetric[],
): CriticalPathMetric["sourceIntervals"] {
  return sources.filter(hasTimeline).map((source) => ({
    sourceId: source.sourceId,
    startMs: source.startedAtMs,
    endMs: source.endedAtMs,
  }));
}

function compareIntervalEvents(a: [number, number], b: [number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

function intervalEvents(intervals: CriticalPathMetric["sourceIntervals"]): Array<[number, number]> {
  const events: Array<[number, number]> = [];
  for (const interval of intervals) {
    if (interval.endMs <= interval.startMs) continue;
    events.push([interval.startMs, 1], [interval.endMs, -1]);
  }
  return events;
}

function computeIntervalStats(intervals: CriticalPathMetric["sourceIntervals"]): {
  span: number;
  peak: number;
} {
  const events = intervalEvents(intervals);
  // 同一时刻先处理结束再处理开始，峰值不会把首尾相接误算为重叠。
  events.sort(compareIntervalEvents);
  let active = 0;
  let span = 0;
  let peak = 0;
  let segmentStart: number | undefined;
  for (const [time, delta] of events) {
    if (active === 0 && delta > 0) segmentStart = time;
    active += delta;
    peak = Math.max(peak, active);
    if (active === 0 && segmentStart !== undefined) {
      span += Math.max(0, time - segmentStart);
      segmentStart = undefined;
    }
  }
  const observedPeak = intervals.length > 0 ? Math.max(1, peak) : 0;
  return { span, peak: observedPeak };
}

function resolveBlockingStage(
  routeMs: number,
  globalQueueMs: number,
  stages: Record<string, number>,
): string {
  let blockingStage = "route";
  let blockingValue = routeMs;
  for (const [stage, value] of Object.entries(stages)) {
    if (value > blockingValue) {
      blockingValue = value;
      blockingStage = stage;
    }
  }
  if ((stages.upstream ?? 0) >= blockingValue) return "upstream";
  if (globalQueueMs >= blockingValue) return "global_queue";
  return blockingStage;
}

function findBlockingSource(sources: readonly SourceExecutionMetric[]): string | undefined {
  let blockingSource: string | undefined;
  let latestEnd = -1;
  for (const source of sources) {
    if (!source.called) continue;
    if (!((source.callMs ?? 0) > 0)) continue;
    const endedAtMs = source.endedAtMs ?? -1;
    if (endedAtMs > latestEnd) {
      latestEnd = endedAtMs;
      blockingSource = source.sourceId;
    }
  }
  return blockingSource;
}

/** 计算并行区间并集跨度、累计工作量与并发峰值（T-04）。 */
export function computeCriticalPath(
  wallMs: number,
  globalQueueMs: number,
  sources: readonly SourceExecutionMetric[],
  stages: Record<string, number>,
  routeMs: number,
): CriticalPathMetric {
  const intervals = buildSourceIntervals(sources);
  const { span, peak } = computeIntervalStats(intervals);
  const upstreamWorkMs = sources.reduce(
    (sum, source) => sum + (source.called ? source.callMs ?? 0 : 0),
    0,
  );
  const blockingStage = resolveBlockingStage(routeMs, globalQueueMs, stages);
  const blockingSource = findBlockingSource(sources);

  return {
    wallMs,
    upstreamWorkMs,
    upstreamSpanMs: span,
    globalQueueMs,
    concurrencyPeak: peak,
    blockingStage,
    ...(blockingSource ? { blockingSource } : {}),
    stages,
    sourceIntervals: intervals,
  };
}
