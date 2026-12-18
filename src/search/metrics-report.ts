import { aggregateBilling, type BillingObservation } from "./billing.js";
import { computeCriticalPath, type SourceExecutionMetric, type SourceMetricStatus } from "./metrics.js";
import { parseCategories, normalizeCategory } from "./categories.js";
import { outcomeForCode } from "./service-helpers.js";
import type {
  RequestScope,
  SearchMetrics,
  SearchOutcome,
} from "./service-types.js";

function resolveCategoryFields(
  scope: RequestScope,
  extra: Partial<SearchMetrics>,
): { category: string; categories: string[] } {
  const normalized = parseCategories(scope.metrics.params.categories, []).normalized;
  const fallback = normalized[0] ? normalizeCategory(normalized[0]) : "general";
  const category = extra.category ?? fallback;
  const categories = extra.categories ?? (normalized.length > 0 ? normalized : [category]);
  return { category, categories };
}

function buildMetricsBase(
  scope: RequestScope,
  outcome: SearchOutcome,
  totalMs: number,
): SearchMetrics {
  const { metrics: ctx } = scope;
  const { search } = scope.runtime.deps;
  const extra = ctx.extra;
  const { category, categories } = resolveCategoryFields(scope, extra);
  return {
    query: ctx.params.query,
    totalMs,
    preMs: totalMs,
    upstreamMs: 0,
    upstreamBatches: 0,
    upstreamRaw: 0,
    engineCounts: {},
    localMs: 0,
    mergeMs: 0,
    renderMs: 0,
    residualMs: 0,
    semantic: null,
    degraded: false,
    outcome: outcome.ok ? "success" : outcomeForCode(outcome.code),
    ...(outcome.code ? { errorCode: outcome.code } : {}),
    finalCount: 0,
    resultSources: [],
    ...extra,
    requestId: ctx.requestId,
    category,
    categories,
    resultLimit: extra.resultLimit ?? ctx.params.numResults ?? search.max_results,
    totalBudgetMs: extra.totalBudgetMs ?? ctx.params.timeoutMs ?? search.request_timeout_ms,
  };
}

function stagedMs(metrics: SearchMetrics): number {
  return (
    metrics.preMs +
    metrics.upstreamMs +
    metrics.localMs +
    metrics.mergeMs +
    metrics.renderMs
  );
}

function criticalStages(
  upstreamMs: number,
  renderMs: number,
  extra: Partial<SearchMetrics>,
): Record<string, number> {
  return {
    route: extra.routeMs ?? 0,
    global_queue: extra.queueMs ?? 0,
    upstream: upstreamMs,
    filter: extra.filterMs ?? 0,
    fusion: extra.fusionMs ?? 0,
    semantic: extra.semanticMs ?? 0,
    render: renderMs,
  };
}

function attachCriticalPath(metrics: SearchMetrics, extra: Partial<SearchMetrics>): void {
  const sources = metrics.sourceMetrics;
  if (!sources?.length) return;
  const queueMs = extra.queueMs ?? 0;
  const routeMs = extra.routeMs ?? 0;
  const stages = criticalStages(metrics.upstreamMs, metrics.renderMs, extra);
  metrics.criticalPath = computeCriticalPath(
    metrics.totalMs,
    queueMs,
    sources,
    stages,
    routeMs,
  );
}

const TERMINAL_SOURCE_STATUSES: ReadonlySet<SourceMetricStatus> = new Set([
  "success",
  "empty",
  "failed",
  "timeout",
  "cancelled",
]);

function billingOutcomeOf(status: SourceMetricStatus): string {
  if (status === "failed" || status === "timeout") return "failed";
  if (status === "cancelled") return "cancelled";
  return "success";
}

function toBillingObservation(
  source: SourceExecutionMetric,
  callId?: string,
): BillingObservation {
  const hasBillingData = source.billing !== undefined || source.billingDiagnostics !== undefined;
  return {
    sourceId: source.sourceId,
    ...(callId !== undefined ? { callId } : {}),
    called: source.called,
    terminal: TERMINAL_SOURCE_STATUSES.has(source.status),
    outcome: billingOutcomeOf(source.status),
    billing: source.billing,
    ...(hasBillingData ? { billingDiagnostics: source.billingDiagnostics ?? [] } : {}),
  };
}

function attachBillingSummary(metrics: SearchMetrics): void {
  const occurrences = new Map<string, number>();
  const observations = (metrics.sourceMetrics ?? []).map((source) => {
    const index = occurrences.get(source.sourceId) ?? 0;
    occurrences.set(source.sourceId, index + 1);
    return toBillingObservation(source, index === 0 ? undefined : String(index));
  });
  metrics.billing = aggregateBilling(observations);
}

function logMetricsSafely(scope: RequestScope, metrics: SearchMetrics): void {
  try {
    const { query, ...logged } = metrics;
    const payload = { ...logged, queryLength: query.length };
    scope.runtime.logger.debug(`METRICS ${JSON.stringify(payload)}`);
  } catch {
    /* 打点失败不影响搜索 */
  }
}

function notifyMetricsSink(scope: RequestScope, metrics: SearchMetrics): void {
  const sink = scope.runtime.metricsSink;
  if (!sink) return;
  try {
    sink(metrics);
  } catch {
    try {
      scope.runtime.logger.debug("metricsSink failed");
    } catch {
      /* ignore */
    }
  }
}

export function emitMetricsSafe(scope: RequestScope, outcome: SearchOutcome): void {
  const totalMs = performance.now() - scope.metrics.tStart;
  const base = buildMetricsBase(scope, outcome, totalMs);
  base.residualMs = Math.max(0, base.totalMs - stagedMs(base));
  attachCriticalPath(base, scope.metrics.extra);
  attachBillingSummary(base);
  logMetricsSafely(scope, base);
  notifyMetricsSink(scope, base);
}
