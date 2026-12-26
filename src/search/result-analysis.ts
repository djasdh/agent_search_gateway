import type { SearchDisplay } from "../engines/provider.js";
import type { SourceCatalog } from "../engines/source-catalog.js";
import type { RerankSettings } from "../settings/index.js";
import { raceWithAbort } from "../utils/timeout.js";
import type { CleanedResult } from "./clean.js";
import { mergeAndRank, type SemanticResult } from "./embedding/semantic.js";
import type { ScheduledExecution } from "./execution.js";
import {
  mergeCleanedResults,
  rankNormalize,
  resultEngines,
  sortByWeightedScore,
} from "./fusion.js";
import type { SourceExecutionMetric } from "./metrics.js";
import type { PreparedSearch } from "./request-plan.js";
import type { ScheduledSourceOutcome, ScheduleResult } from "./scheduler.js";
import {
  canceledOutcome,
  isSearchFailure,
  selectImageResults,
  selectImageResultsWithAll,
} from "./service-helpers.js";
import type {
  RequestScope,
  SearchFailure,
  SearchMetrics,
} from "./service-types.js";
import {
  filterBySiteConstraint,
  parseSiteConstraint,
  type SiteConstraint,
} from "./site-constraint.js";

export interface SiteFilterSummary extends SiteConstraint {
  /** 通过 site: 主机名校验的候选数（位于分数过滤之前）。 */
  keptCount: number;
  /** 被 site: 主机名约束排除的候选数。 */
  filteredCount: number;
}

function filterByDisplayedScore(
  results: readonly CleanedResult[],
  minScore: number | undefined,
): CleanedResult[] {
  if (minScore === undefined) return [...results];
  return results.filter((item) => {
    const score = item.fusionScore ?? item.score;
    // 缺失展示分不伪造为 0 或 1；与既有最低分语义一致，默认保留。
    return score === undefined || score >= minScore;
  });
}

export function isReverseOutcome(
  catalog: SourceCatalog,
  outcome: ScheduledSourceOutcome,
): boolean {
  return catalog.byId.get(outcome.sourceId)?.group === "gateway.reverse_image";
}

export function isUpstreamOutcome(
  catalog: SourceCatalog,
  outcome: ScheduledSourceOutcome,
): boolean {
  return catalog.byId.get(outcome.sourceId)?.group === "gateway.upstream";
}

// ---- 调度结果分类与上游时间观测 ----

const RELEVANT_SKIP_REASONS = new Set([
  "missing_credentials",
  "unavailable",
  "rate_limited",
  "quota_exhausted",
  "no_free_engine",
]);

function isRelevantSkip(catalog: SourceCatalog, metric: SourceExecutionMetric): boolean {
  if (metric.called || metric.status !== "skipped") return false;
  if (!RELEVANT_SKIP_REASONS.has(metric.skipReason ?? "")) return false;
  return catalog.byId.get(metric.sourceId)?.group !== "gateway.reverse_image";
}

function isTimedOutUncalled(metric: SourceExecutionMetric): boolean {
  if (metric.called || metric.skipReason === "not_triggered") return false;
  if (metric.status === "timeout") return true;
  return metric.status === "not_triggered" && metric.skipReason === "budget_exhausted";
}

function distinctBatchCount(calledMetrics: readonly SourceExecutionMetric[]): number {
  const batches = calledMetrics.map((metric) =>
    metric.batch && metric.batch > 0 ? metric.batch : 1,
  );
  return new Set(batches).size;
}

function upstreamSpanMs(calledMetrics: readonly SourceExecutionMetric[]): number {
  if (calledMetrics.length === 0) return 0;
  const ended = Math.max(...calledMetrics.map((metric) => metric.endedAtMs ?? 0));
  const started = Math.min(...calledMetrics.map((metric) => metric.startedAtMs ?? 0));
  return Math.max(0, ended - started);
}

export interface ScheduledView {
  calledMetrics: SourceExecutionMetric[];
  successful: ScheduledSourceOutcome[];
  failed: ScheduledSourceOutcome[];
  skippedRelevant: SourceExecutionMetric[];
  timedOutUncalled: SourceExecutionMetric[];
  usable: boolean;
  reverseOutcomes: ScheduledSourceOutcome[];
  upstreamBatches: number;
  upstreamRaw: number;
  upstreamMs: number;
}

export function analyzeScheduled(
  catalog: SourceCatalog,
  scheduled: ScheduleResult,
): ScheduledView {
  const sourceMetrics = scheduled.sourceMetrics;
  const outcomes = scheduled.outcomes;
  const calledMetrics = sourceMetrics.filter((metric) => metric.called);
  return {
    calledMetrics,
    successful: outcomes.filter((outcome) => outcome.ok),
    failed: outcomes.filter((outcome) => !outcome.ok),
    skippedRelevant: sourceMetrics.filter((metric) => isRelevantSkip(catalog, metric)),
    timedOutUncalled: sourceMetrics.filter(isTimedOutUncalled),
    usable: scheduled.usable,
    reverseOutcomes: outcomes.filter((outcome) => isReverseOutcome(catalog, outcome)),
    upstreamBatches: distinctBatchCount(calledMetrics),
    upstreamRaw: outcomes.reduce((sum, outcome) => sum + outcome.rawCount, 0),
    upstreamMs: upstreamSpanMs(calledMetrics),
  };
}

// ---- 融合、贡献统计与展示元数据 ----

function sortIfRerankEnabled(
  results: CleanedResult[],
  rerank: RerankSettings,
): CleanedResult[] {
  return rerank.enabled ? sortByWeightedScore(results, rerank.engine_boost) : results;
}

function fuseResults(
  nonEmptySuccessful: readonly ScheduledSourceOutcome[],
  rerank: RerankSettings,
): CleanedResult[] {
  if (nonEmptySuccessful.length === 0) return [];
  if (nonEmptySuccessful.length === 1) {
    return sortIfRerankEnabled(nonEmptySuccessful[0]!.cleaned.results.slice(), rerank);
  }
  const lists = nonEmptySuccessful.map((outcome) => rankNormalize(outcome.cleaned.results));
  const boost = rerank.enabled ? rerank.engine_boost : {};
  return sortByWeightedScore(mergeCleanedResults(lists), boost);
}

function countContributions(
  cleaned: readonly CleanedResult[],
  calledMetrics: readonly SourceExecutionMetric[],
): Record<string, number> {
  const contribution = new Map(
    calledMetrics.map((metric) => {
      metric.independentContribution = 0;
      metric.sharedCandidates = 0;
      return [metric.sourceId, metric] as const;
    }),
  );
  const engineCounts: Record<string, number> = Object.create(null);
  for (const result of cleaned) {
    const sources = result.origins.map((origin) => origin.sourceId);
    for (const sourceId of sources) {
      const metric = contribution.get(sourceId);
      if (!metric) continue;
      if (sources.length === 1) metric.independentContribution!++;
      else metric.sharedCandidates!++;
    }
    for (const engine of resultEngines(result)) {
      engineCounts[engine] = (engineCounts[engine] ?? 0) + 1;
    }
  }
  return engineCounts;
}

function collectDisplay(successful: readonly ScheduledSourceOutcome[]): SearchDisplay {
  return {
    answers: successful.flatMap((outcome) => outcome.display?.answers ?? []),
    corrections: successful.flatMap((outcome) => outcome.display?.corrections ?? []),
    suggestions: successful.flatMap((outcome) => outcome.display?.suggestions ?? []),
    infoboxes: successful.flatMap((outcome) => outcome.display?.infoboxes ?? []),
  };
}

// ---- 语义重排阶段 ----

interface RankedCandidates {
  ranked: CleanedResult[];
  candidateCount: number;
  allRanked?: CleanedResult[];
}

function applySemanticMetrics(
  scope: RequestScope,
  mergeMs: number,
  semantic: NonNullable<SearchMetrics["semantic"]> | null,
  degraded: boolean,
  semanticStatus: NonNullable<SearchMetrics["semanticStatus"]>,
): void {
  const extra = scope.metrics.extra;
  extra.mergeMs = mergeMs;
  extra.semanticMs = mergeMs;
  extra.semantic = semantic;
  extra.semanticStatus = semanticStatus;
  extra.degraded = degraded;
}

function finishDisabledRank(
  scope: RequestScope,
  prepared: PreparedSearch,
  cleaned: CleanedResult[],
  tMerge: number,
  includeAll: boolean,
): RankedCandidates {
  const limit = prepared.limit;
  if (prepared.shape.imageQuery) {
    if (includeAll) {
      const { ranked, allRanked } = selectImageResultsWithAll(
        cleaned,
        limit,
        scope.runtime.diversity,
      );
      applySemanticMetrics(scope, performance.now() - tMerge, null, false, "disabled");
      return { ranked, allRanked, candidateCount: allRanked.length };
    }
    const ranked = selectImageResults(cleaned, limit, scope.runtime.diversity);
    applySemanticMetrics(scope, performance.now() - tMerge, null, false, "disabled");
    return { ranked, candidateCount: cleaned.length };
  }
  if (includeAll) {
    const allRanked = cleaned.slice();
    const ranked = allRanked.slice(0, limit);
    applySemanticMetrics(scope, performance.now() - tMerge, null, false, "disabled");
    return { ranked, allRanked, candidateCount: allRanked.length };
  }
  const ranked = cleaned.slice(0, limit);
  applySemanticMetrics(scope, performance.now() - tMerge, null, false, "disabled");
  return { ranked, candidateCount: cleaned.length };
}

function finishMergedRank(
  scope: RequestScope,
  merged: SemanticResult,
  tMerge: number,
): RankedCandidates {
  applySemanticMetrics(
    scope,
    performance.now() - tMerge,
    merged.timings ?? null,
    merged.degraded,
    merged.degraded ? "degraded" : "ok",
  );
  if (merged.allRanked !== undefined) {
    return {
      ranked: merged.results,
      allRanked: merged.allRanked,
      candidateCount: merged.allRanked.length,
    };
  }
  return { ranked: merged.results, candidateCount: merged.total };
}

function finishFailedRank(
  scope: RequestScope,
  prepared: PreparedSearch,
  cleaned: CleanedResult[],
  tMerge: number,
  err: unknown,
  includeAll: boolean,
): RankedCandidates {
  scope.runtime.logger.warn(`语义重排失败，保留本次融合顺序: ${String(err)}`);
  applySemanticMetrics(scope, performance.now() - tMerge, null, true, "failed");
  if (includeAll) {
    const allRanked = cleaned.slice();
    return {
      ranked: allRanked.slice(0, prepared.limit),
      allRanked,
      candidateCount: allRanked.length,
    };
  }
  return {
    ranked: cleaned.slice(0, prepared.limit),
    candidateCount: cleaned.length,
  };
}

async function rankSemantic(
  scope: RequestScope,
  prepared: PreparedSearch,
  execution: ScheduledExecution,
  cleaned: CleanedResult[],
  includeAll: boolean,
): Promise<RankedCandidates | SearchFailure> {
  const { runtime, metrics, budget } = scope;
  const tMerge = performance.now();
  if (execution.skipSemantic || cleaned.length === 0 || budget.exhausted) {
    return finishDisabledRank(scope, prepared, cleaned, tMerge, includeAll);
  }
  try {
    const merged = await raceWithAbort(
      mergeAndRank(prepared.query, cleaned, prepared.limit, {
        provider: runtime.provider,
        diversity: runtime.diversity,
        authority: runtime.authority,
        queryEmbed: execution.queryEmbed,
        signal: budget.signal,
        ...(includeAll ? { includeAll: true } : {}),
      }),
      budget.signal,
    );
    return finishMergedRank(scope, merged, tMerge);
  } catch (err) {
    if (budget.canceled) return canceledOutcome("cancelled", budget.totalMs, metrics.extra);
    return finishFailedRank(scope, prepared, cleaned, tMerge, err, includeAll);
  }
}

// ---- 命中分析主入口 ----

export interface RankedHits {
  ranked: CleanedResult[];
  /** 完整可遍历排序结果；仅当 SearchDeps.pageStore 存在时提供，ranked 为其第一页。 */
  allRanked?: CleanedResult[];
  candidateCount: number;
  blockedCount: number;
  rawCount: number;
  latencyMs: number;
  display: SearchDisplay;
  siteFilter: SiteFilterSummary;
}

export async function rankHits(
  scope: RequestScope,
  prepared: PreparedSearch,
  execution: ScheduledExecution,
  view: ScheduledView,
): Promise<RankedHits | SearchFailure> {
  const { runtime, metrics } = scope;
  const tLocal = performance.now();
  const nonEmptySuccessful = view.successful.filter(
    (outcome) => outcome.cleaned.results.length > 0,
  );
  const cleaned = fuseResults(nonEmptySuccessful, runtime.deps.rerank);
  const blockedCount = view.successful.reduce(
    (sum, outcome) => sum + outcome.cleaned.blockedCount,
    0,
  );
  const rawCount = view.successful.reduce((sum, outcome) => sum + outcome.rawCount, 0);
  const siteConstraint = parseSiteConstraint(prepared.query);
  const siteFiltered = filterBySiteConstraint(cleaned, siteConstraint);
  const available = filterByDisplayedScore(siteFiltered.results, metrics.params.minScore);
  const engineCounts = countContributions(available, view.calledMetrics);
  const latencyMs = Math.max(0, ...view.successful.map((outcome) => outcome.latencyMs));
  const fusionMs = performance.now() - tLocal;
  metrics.extra.localMs = execution.cleanDurationMs + fusionMs;
  metrics.extra.fusionMs = fusionMs;
  metrics.extra.filterMs = execution.cleanDurationMs;
  metrics.extra.engineCounts = engineCounts;
  const display = collectDisplay(view.successful);
  const includeAll = Boolean(runtime.searchDeps.pageStore);
  const semantic = await rankSemantic(scope, prepared, execution, available, includeAll);
  if (isSearchFailure(semantic)) return semantic;
  return {
    ranked: semantic.ranked,
    ...(semantic.allRanked === undefined ? {} : { allRanked: semantic.allRanked }),
    candidateCount: semantic.candidateCount,
    blockedCount,
    rawCount,
    latencyMs,
    display,
    siteFilter: {
      ...siteConstraint,
      keptCount: siteFiltered.results.length,
      filteredCount: siteFiltered.filteredCount,
    },
  };
}
