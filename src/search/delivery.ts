import type { SourceCatalog } from "../engines/source-catalog.js";
import type { CleanedResult } from "./clean.js";
import type { PublishResult } from "./image-publish.js";
import type { SourceExecutionMetric } from "./metrics.js";
import { normalizeCategory } from "./categories.js";
import { renderSearchMarkdown } from "./render.js";
import type { RoutePlan } from "./routing.js";
import type { ScheduledSourceOutcome, ScheduleResult } from "./scheduler.js";
import { unknownCategoryNote, zeroResultFilterNote } from "./searxng-config.js";
import {
  analyzeScheduled,
  isReverseOutcome,
  isUpstreamOutcome,
  rankHits,
  type RankedHits,
  type ScheduledView,
} from "./result-analysis.js";
import type { PreparedSearch } from "./request-plan.js";
import type { ScheduledExecution } from "./execution.js";
import {
  canceledOutcome,
  errorCodeForFailure,
  errorRequiresAuth,
  isSearchFailure,
  outcomeForCode,
  skipReasonText,
} from "./service-helpers.js";
import { ErrorCodes, withCode } from "../utils/errors.js";
import type {
  RequestMetricContext,
  RequestScope,
  SearchFailure,
  SearchMetrics,
  SearchOutcome,
  SingleSourceResult,
} from "./service-types.js";

// ---- 单源调度结果判定 ----

type ScheduledError = NonNullable<ScheduledSourceOutcome["error"]>;

function singleStatusAccepted(metric: SourceExecutionMetric | undefined): boolean {
  return metric?.status === "success" || metric?.status === "empty";
}

function singleTimedOut(
  scheduled: ScheduleResult,
  metric: SourceExecutionMetric | undefined,
): boolean {
  if (scheduled.timedOut) return true;
  return metric?.status === "timeout";
}

function singleErrorMessage(
  error: ScheduledError | undefined,
  metric: SourceExecutionMetric | undefined,
): string {
  if (error?.message !== undefined) return error.message;
  return skipReasonText(metric?.skipReason);
}

function evaluateSingleScheduled(
  scope: RequestScope,
  scheduled: ScheduleResult,
  metric: SourceExecutionMetric | undefined,
): SearchFailure | undefined {
  if (scheduled.canceled) {
    return canceledOutcome("cancelled", scope.budget.totalMs, scope.metrics.extra);
  }
  if (singleStatusAccepted(metric)) return undefined;
  if (singleTimedOut(scheduled, metric)) {
    return canceledOutcome("budget", scope.budget.totalMs, scope.metrics.extra);
  }
  const error = scheduled.outcomes[0]?.error;
  return {
    ok: false,
    code: errorCodeForFailure(error, metric?.skipReason),
    text: singleErrorMessage(error, metric),
  };
}

function singlePhaseOutcome(
  scope: RequestScope,
  scheduled: ScheduleResult,
): SearchFailure | undefined {
  if (!scope.metrics.single) return undefined;
  const firstMetric = scheduled.sourceMetrics[0];
  if (firstMetric) scope.metrics.single = firstMetric;
  return evaluateSingleScheduled(scope, scheduled, scope.metrics.single);
}

// ---- 交付上下文与提示 ----

interface DeliveryContext {
  scope: RequestScope;
  prepared: PreparedSearch;
  execution: ScheduledExecution;
  view: ScheduledView;
}

interface DeliveryState extends DeliveryContext {
  reverseNotes: string[];
  unavailableUpstreamNotes: string[];
}

function publishNote(
  publishConfig: RequestScope["runtime"]["deps"]["search"]["reverse_image"]["publish"],
  publish: PublishResult | undefined,
): string | undefined {
  if (!publishConfig.enabled) {
    return "反向图搜：publish 未启用，本地图只走直传的附加源 —— tineye 需要公网可达的图片 URL，未参与。";
  }
  if (!publish) return undefined;
  if (!publish.ok) {
    return `反向图搜：图床发布失败（${publish.error.kind}），tineye 未参与 —— ${publish.error.message}`;
  }
  return `反向图搜：本地图已发布到公网图床（${publish.url}，公网可见、到期由对方删除）。`;
}

function reverseInputNotes(context: DeliveryContext): string[] {
  const { prepared, execution, scope } = context;
  const { shape } = prepared;
  if (!shape.reverseImage) return [];
  if (prepared.localImage) {
    const note = publishNote(scope.runtime.deps.search.reverse_image.publish, execution.publish);
    return note ? [note] : [];
  }
  if (!shape.imageUrl && !shape.fileRef) {
    return [
      "反向图搜：query 里没有图片 URL（http/https），且未提供 image_path，已跳过图源；searxng 也只在 query 含图片 URL 时触发 tineye。",
    ];
  }
  return [];
}

function reverseOutcomeNotes(catalog: SourceCatalog, outcomes: readonly ScheduledSourceOutcome[]): string[] {
  const notes: string[] = [];
  for (const outcome of outcomes) {
    const name = catalog.byId.get(outcome.sourceId)?.name ?? outcome.sourceId;
    if (!outcome.ok) {
      const error = outcome.error!;
      notes.push(`反向图搜：网关侧图源 ${name} 不可用（${error.kind}）——${error.message}`);
      continue;
    }
    if (outcome.cleaned.results.length === 0) {
      notes.push(`反向图搜：网关侧图源 ${name} 无匹配。`);
    }
  }
  return notes;
}

function buildReverseNotes(context: DeliveryContext): string[] {
  return [
    ...reverseInputNotes(context),
    ...reverseOutcomeNotes(context.prepared.catalog, context.view.reverseOutcomes),
  ];
}

function unavailableUpstreamCandidate(plan: RoutePlan, sourceId: string): boolean {
  const candidate = plan.candidates.find((item) => item.sourceId === sourceId);
  if (!candidate) return false;
  return candidate.skipReason === "missing_credentials" || candidate.skipReason === "unavailable";
}

function buildUnavailableUpstreamNotes(context: DeliveryContext): string[] {
  const { catalog, plan } = context.prepared;
  const notes: string[] = [];
  for (const source of catalog.sources) {
    if (source.group !== "gateway.upstream") continue;
    if (!source.enabled || source.available) continue;
    if (!unavailableUpstreamCandidate(plan, source.id)) continue;
    notes.push(`${source.displayName} 上游已启用但不可用（未配置 API key）；已跳过。`);
  }
  return notes;
}

// ---- 失败诊断 ----

function skippedCredentialsOnly(view: ScheduledView): boolean {
  if (view.failed.length > 0 || view.timedOutUncalled.length > 0) return false;
  if (view.skippedRelevant.length === 0) return false;
  return view.skippedRelevant.every((metric) => metric.skipReason === "missing_credentials");
}

function allFailedTimeout(view: ScheduledView): boolean {
  if (view.failed.length > 0) {
    return view.failed.every((outcome) => outcome.error?.kind === "timeout");
  }
  return view.timedOutUncalled.length > 0;
}

function failedOutcomeHasAuth(view: ScheduledView): boolean {
  return view.failed.some((outcome) => errorRequiresAuth(outcome.error));
}

function searxngFailureOutcome(view: ScheduledView): ScheduledSourceOutcome | undefined {
  if (!view.searxngOutcome || view.searxngOutcome.ok) return undefined;
  return view.searxngOutcome;
}

function failureCode(view: ScheduledView): NonNullable<SearchOutcome["code"]> {
  if (failedOutcomeHasAuth(view) || skippedCredentialsOnly(view)) {
    return ErrorCodes.SEARCH_AUTH_REQUIRED;
  }
  if (view.failed.length === 1) return errorCodeForFailure(view.failed[0]!.error);
  const searxngFailure = searxngFailureOutcome(view);
  if (searxngFailure) return errorCodeForFailure(searxngFailure.error);
  return allFailedTimeout(view) ? ErrorCodes.SEARCH_TIMEOUT : ErrorCodes.SEARCH_UPSTREAM;
}

function failureRetrySuffix(err: ScheduledError): string {
  if (err.retryAfterMs === undefined) return "";
  const seconds = Math.max(1, Math.ceil(err.retryAfterMs / 1000));
  return `，建议约 ${seconds}s 后重试`;
}

function successRetrySuffix(err: ScheduledError): string {
  if (err.retryAfterMs === undefined) return "";
  const seconds = Math.max(1, Math.ceil(err.retryAfterMs / 1000));
  return `（建议约 ${seconds}s 后重试）`;
}

function errorStatusSuffix(err: ScheduledError): string {
  return err.status ? ` ${err.status}` : "";
}

function authHintText(catalog: SourceCatalog, sourceId: string, err: ScheduledError): string {
  if (!errorRequiresAuth(err)) return "";
  const hint = catalog.byId.get(sourceId)?.authHint;
  return hint ? ` 处理：${hint}` : "";
}

function failedReason(catalog: SourceCatalog, outcome: ScheduledSourceOutcome): string {
  const err = outcome.error!;
  const status = errorStatusSuffix(err);
  const wait = failureRetrySuffix(err);
  const hint = authHintText(catalog, outcome.sourceId, err);
  return `${outcome.displayName}（${err.kind}${status}${wait}）：${err.message}${hint}`;
}

function isAllSkippedMetric(metric: SourceExecutionMetric): boolean {
  return !metric.called && metric.status === "skipped" && metric.skipReason !== "not_triggered";
}

function skippedReasonLine(catalog: SourceCatalog, metric: SourceExecutionMetric): string {
  const label = catalog.byId.get(metric.sourceId)?.displayName ?? metric.sourceId;
  return `${label}：${skipReasonText(metric.skipReason)}（已跳过）`;
}

function failureReasons(
  catalog: SourceCatalog,
  view: ScheduledView,
  sourceMetrics: readonly SourceExecutionMetric[],
): string[] {
  const allSkipped = sourceMetrics.filter(isAllSkippedMetric);
  const reasons = [
    ...view.successful
      .filter((outcome) => outcome.cleaned.results.length === 0)
      .map((outcome) => `${outcome.displayName}：无结果`),
    ...view.failed.map((outcome) => failedReason(catalog, outcome)),
    ...allSkipped.map((metric) => skippedReasonLine(catalog, metric)),
    ...view.timedOutUncalled.map((metric) => skippedReasonLine(catalog, metric)),
  ];
  if (reasons.length === 0) reasons.push("没有可用的搜索源");
  return reasons;
}

function formatNoteBlock(notes: readonly string[], separatorAfter: string): string {
  if (notes.length === 0) return "";
  return `${separatorAfter}${notes.map((note) => `> ${note}`).join("\n>\n")}`;
}

function skippedRelevantNoteText(
  catalog: SourceCatalog,
  skippedRelevant: readonly SourceExecutionMetric[],
): string {
  if (skippedRelevant.length === 0) return "";
  const lines = skippedRelevant.map((metric) => {
    const label = catalog.byId.get(metric.sourceId)?.displayName ?? metric.sourceId;
    return `> ${label} 未参与本次搜索（${metric.skipReason}）。`;
  });
  return `\n\n${lines.join("\n>\n")}`;
}

function shouldReportFailure(view: ScheduledView): boolean {
  if (view.successful.length === 0) return true;
  return Boolean(view.searxngOutcome && !view.searxngOutcome.ok) && !view.usable;
}

function failureAdvice(code: NonNullable<SearchOutcome["code"]>): string {
  if (code === ErrorCodes.SEARCH_AUTH_REQUIRED) return "\n\n请先按提示完成鉴权。";
  if (code === ErrorCodes.SEARCH_INVALID) return "\n\n请检查请求参数或搜索源配置。";
  return "\n\n请稍后重试，或更换关键词。";
}

function deliverFailure(state: DeliveryState): SearchFailure {
  const { catalog } = state.prepared;
  const { view, scope } = state;
  const code = failureCode(view);
  const reasons = failureReasons(catalog, view, state.execution.scheduled.sourceMetrics);
  const errText = `搜索失败：${reasons.join("；")}${failureAdvice(code)}`;
  const errorNotes = [...state.reverseNotes, ...state.unavailableUpstreamNotes];
  const noteText = formatNoteBlock(errorNotes, "\n\n");
  const skippedText = skippedRelevantNoteText(catalog, view.skippedRelevant);
  const noScheduledSource = view.failed.length === 0 &&
    view.calledMetrics.length === 0 &&
    view.timedOutUncalled.length === 0;
  scope.metrics.extra.outcome = noScheduledSource ? "no_source" : outcomeForCode(code);
  scope.metrics.extra.errorCode = code;
  scope.metrics.extra.incomplete = true;
  scope.metrics.extra.finalCount = 0;
  scope.metrics.extra.resultSources = [];
  return {
    ok: false,
    code,
    text: withCode(code, `${errText}${noteText}${skippedText}`),
  };
}

// ---- 成功交付提示 ----

function participationNote(catalog: SourceCatalog, metric: SourceExecutionMetric): string {
  const label = catalog.byId.get(metric.sourceId)?.displayName ?? metric.sourceId;
  return `${label} 未参与本次搜索（${skipReasonText(metric.skipReason)}）；以下结果不含 ${label}。`;
}

function failedSuccessNote(
  catalog: SourceCatalog,
  outcome: ScheduledSourceOutcome,
): string | undefined {
  if (isReverseOutcome(catalog, outcome)) return undefined;
  const err = outcome.error!;
  const hint = authHintText(catalog, outcome.sourceId, err);
  if (isUpstreamOutcome(catalog, outcome)) {
    return `${outcome.displayName} 上游不可用（${err.kind}）——${err.message}；以下结果不含 ${outcome.displayName}。${hint}`;
  }
  const status = errorStatusSuffix(err);
  const wait = successRetrySuffix(err);
  return `${outcome.displayName} 搜索失败（${err.kind}${status}${wait}）——${err.message}；以下结果不含 ${outcome.displayName}。${hint}`;
}

function skippedRelevantSuccessNote(
  catalog: SourceCatalog,
  metric: SourceExecutionMetric,
): string | undefined {
  const source = catalog.byId.get(metric.sourceId);
  if (source?.group === "gateway.upstream") {
    const skipped = metric.skipReason === "missing_credentials" ||
      metric.skipReason === "unavailable";
    if (skipped) return undefined;
  }
  return participationNote(catalog, metric);
}

function searxngFallbackNote(catalog: SourceCatalog, view: ScheduledView): string | undefined {
  if (!view.searxngOutcome || view.searxngOutcome.ok) return undefined;
  const upstreamProvided = view.successful.some(
    (outcome) => isUpstreamOutcome(catalog, outcome) && outcome.cleaned.results.length > 0,
  );
  if (upstreamProvided) return "searxng 未返回结果，以下结果来自通用上游。";
  const reverseProvided = view.successful.some(
    (outcome) => isReverseOutcome(catalog, outcome) && outcome.cleaned.results.length > 0,
  );
  if (reverseProvided) return "searxng 未返回结果，以下仅来自网关侧图源。";
  return undefined;
}

function buildSuccessNotes(catalog: SourceCatalog, view: ScheduledView): string[] {
  const notes = [
    ...view.failed
      .map((outcome) => failedSuccessNote(catalog, outcome))
      .filter((note): note is string => note !== undefined),
    ...view.skippedRelevant
      .map((metric) => skippedRelevantSuccessNote(catalog, metric))
      .filter((note): note is string => note !== undefined),
    ...view.timedOutUncalled.map((metric) => participationNote(catalog, metric)),
  ];
  const fallback = searxngFallbackNote(catalog, view);
  if (fallback) notes.push(fallback);
  return notes;
}

function displayQueryFor(prepared: PreparedSearch): string {
  const { catalog, plan, shape, localImage } = prepared;
  if (localImage) return `本地图片 ${localImage.filename}`;
  const query = shape.effParams.query;
  if (query.trim().length > 0) return query;
  const hot = plan.candidates.find((candidate) => {
    const source = catalog.byId.get(candidate.sourceId);
    return Boolean(
      source?.capabilities.some(
        (cap) => shape.categories.includes(cap.category) && cap.requiresQuery === false,
      ),
    );
  });
  return hot ? `${hot.displayName}热搜` : query;
}

function confirmedCategoryNote(state: DeliveryState): string | undefined {
  const { prepared, execution, view } = state;
  const { catalog, shape } = prepared;
  if (!view.searxngOutcome?.metric.called) return undefined;
  if (!execution.searxngConfig || shape.parsed.tokens.length === 0) return undefined;
  const gatewayCategories = new Set([normalizeCategory(shape.reverseCategory)]);
  for (const entry of catalog.categories) {
    const hasGatewaySource = entry.sources.some(
      (sourceId) => !catalog.byId.get(sourceId)?.isSearxng,
    );
    if (hasGatewaySource) gatewayCategories.add(entry.name);
  }
  const noteCategories = shape.parsed.tokens
    .map((token) => (token.sourceId ? token.raw.slice(token.sourceId.length + 1) : token.raw))
    .join(",");
  const noteParams = { ...shape.effParams, categories: noteCategories };
  return unknownCategoryNote(noteParams, execution.searxngConfig, gatewayCategories);
}

// ---- 渲染与终态聚合 ----

interface Presentation {
  displayQuery: string;
  notes: readonly string[];
  confirmedCategoryNote?: string;
}

function renderDelivery(
  scope: RequestScope,
  prepared: PreparedSearch,
  hits: RankedHits,
  presentation: Presentation,
): { text: string; renderMs: number } {
  const tRender = performance.now();
  const rendered = renderSearchMarkdown({
    query: presentation.displayQuery,
    display: hits.display,
    maxResultChars: scope.runtime.deps.search.max_result_chars,
    results: hits.ranked,
    latencyMs: hits.latencyMs,
    skipped: hits.blockedCount > 0 ? hits.blockedCount : undefined,
    cappedAt: prepared.requested > prepared.limit ? prepared.limit : undefined,
    availableCount: hits.candidateCount,
  });
  let text = presentation.notes.length > 0
    ? `${rendered}\n\n${presentation.notes.map((note) => `> ${note}`).join("\n>\n")}`
    : rendered;
  const filterNote = hits.ranked.length === 0
    ? zeroResultFilterNote(prepared.shape.effParams)
    : undefined;
  if (filterNote) text = `${text}\n\n${filterNote}`;
  if (presentation.confirmedCategoryNote) {
    text = `${text}\n\n${presentation.confirmedCategoryNote}`;
  }
  return { text, renderMs: performance.now() - tRender };
}

function allResultsFiltered(
  ranked: readonly CleanedResult[],
  successful: readonly ScheduledSourceOutcome[],
): boolean {
  if (ranked.length !== 0) return false;
  if (successful.length === 0) return false;
  if (!successful.every((outcome) => outcome.cleaned.results.length === 0)) return false;
  return successful.some((outcome) => outcome.rawCount > 0);
}

function deliveryIncomplete(view: ScheduledView, timedOut: boolean): boolean {
  if (view.failed.length > 0) return true;
  if (view.skippedRelevant.length > 0) return true;
  if (view.timedOutUncalled.length > 0) return true;
  return timedOut;
}

function finalOutcomeName(
  rankedCount: number,
  allFiltered: boolean,
  incomplete: boolean,
): NonNullable<SearchMetrics["outcome"]> {
  if (rankedCount > 0) return "success";
  if (allFiltered) return "filtered_empty";
  return incomplete ? "partial_empty" : "empty";
}

function resultSourcesOf(ranked: RankedHits["ranked"]): string[] {
  const sources = ranked.flatMap((item) => item.origins.map((origin) => origin.sourceId));
  return [...new Set(sources)].sort();
}

async function deliverSuccess(state: DeliveryState): Promise<SearchOutcome> {
  const { scope, prepared, execution, view } = state;
  const { runtime, metrics, budget } = scope;
  const { catalog } = prepared;
  const hits = await rankHits(scope, prepared, execution, view);
  if (isSearchFailure(hits)) return hits;
  if (metrics.single) {
    metrics.singleResultCount = hits.ranked.length;
    return { ok: true, text: "" };
  }
  const notes = buildSuccessNotes(catalog, view);
  if (budget.canceled) return canceledOutcome("cancelled", budget.totalMs, metrics.extra);
  if (budget.timedOut) notes.push("请求预算已耗尽，结果可能不完整。");
  notes.push(...state.unavailableUpstreamNotes);
  notes.push(...state.reverseNotes);
  const displayQuery = displayQueryFor(prepared);
  metrics.extra.query = displayQuery;
  const confirmedNote = confirmedCategoryNote(state);
  const rendered = renderDelivery(scope, prepared, hits, {
    displayQuery,
    notes,
    confirmedCategoryNote: confirmedNote,
  });
  metrics.extra.renderMs = rendered.renderMs;
  const incomplete = deliveryIncomplete(view, budget.timedOut);
  const allFiltered = allResultsFiltered(hits.ranked, view.successful);
  metrics.extra.finalCount = hits.ranked.length;
  metrics.extra.resultSources = resultSourcesOf(hits.ranked);
  metrics.extra.incomplete = incomplete;
  metrics.extra.outcome = finalOutcomeName(hits.ranked.length, allFiltered, incomplete);
  metrics.extra.errorCode = undefined;
  runtime.logger.debug(
    `search done (unified): requestId=${metrics.requestId} (${hits.ranked.length}/${hits.rawCount} results, ${hits.blockedCount} blocked)`,
  );
  return { ok: true, text: rendered.text, results: hits.ranked };
}

// ---- 交付主入口 ----

export async function deliverSearch(
  scope: RequestScope,
  prepared: PreparedSearch,
  execution: ScheduledExecution,
): Promise<SearchOutcome> {
  const { metrics, budget } = scope;
  const { catalog } = prepared;
  const { scheduled } = execution;
  metrics.extra.sourceMetrics = scheduled.sourceMetrics;
  const singleOutcome = singlePhaseOutcome(scope, scheduled);
  if (singleOutcome) return singleOutcome;
  const view = analyzeScheduled(catalog, scheduled);
  metrics.extra.upstreamBatches = view.upstreamBatches;
  metrics.extra.upstreamRaw = view.upstreamRaw;
  metrics.extra.upstreamMs = view.upstreamMs;
  metrics.extra.upstreamWaitMs = view.upstreamMs;
  metrics.extra.filterMs = execution.cleanDurationMs;
  const context: DeliveryContext = { scope, prepared, execution, view };
  const state: DeliveryState = {
    ...context,
    reverseNotes: buildReverseNotes(context),
    unavailableUpstreamNotes: buildUnavailableUpstreamNotes(context),
  };
  if (scheduled.canceled) {
    return canceledOutcome("cancelled", budget.totalMs, metrics.extra);
  }
  if (scheduled.timedOut && !view.usable) {
    return canceledOutcome("budget", budget.totalMs, metrics.extra);
  }
  if (shouldReportFailure(view)) return deliverFailure(state);
  return deliverSuccess(state);
}

// ---- 单源结果终态 ----

function singleErrorKind(
  extraOutcome: Partial<SearchMetrics>["outcome"],
  code: SearchOutcome["code"],
  skipReason: string | undefined,
): string {
  if (extraOutcome === "cancelled") return "cancelled";
  if (code === ErrorCodes.SEARCH_INVALID) return "invalid";
  if (code === ErrorCodes.SEARCH_TIMEOUT) return "timeout";
  return skipReason ?? "network";
}

function finalizeSingleMetric(
  metric: SourceExecutionMetric,
  ctx: RequestMetricContext,
  outcome: SearchOutcome,
): SourceExecutionMetric {
  if (outcome.ok || metric.error) return metric;
  const kind = singleErrorKind(ctx.extra.outcome, outcome.code, metric.skipReason);
  metric.error = { kind, message: outcome.text, source: metric.sourceId };
  metric.skipReason ??= kind;
  if (kind === "cancelled" || kind === "timeout") metric.status = kind;
  return metric;
}

export function completeSingleResult(
  ctx: RequestMetricContext,
  outcome: SearchOutcome,
): SingleSourceResult {
  const metric = finalizeSingleMetric(ctx.single!, ctx, outcome);
  const semanticStatus = ctx.extra.semanticStatus;
  return {
    ok: outcome.ok,
    code: outcome.code,
    metric,
    ...(ctx.singleResultCount !== undefined ? { finalCount: ctx.singleResultCount } : {}),
    ...(semanticStatus !== undefined ? { semanticStatus } : {}),
    ...(ctx.extra.degraded !== undefined ? { degraded: ctx.extra.degraded } : {}),
  };
}
