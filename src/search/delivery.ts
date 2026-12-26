import type { SourceCatalog } from "../engines/source-catalog.js";
import type { PublishResult } from "./image-publish.js";
import type { SourceExecutionMetric } from "./metrics.js";
import { renderSearchMarkdown } from "./render.js";
import { saveSearchPages } from "./pagination.js";
import type { RoutePlan } from "./routing.js";
import type { ScheduledSourceOutcome, ScheduleResult } from "./scheduler.js";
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
  isSearchFailure,
  outcomeForCode,
  skipReasonText,
  splitList,
} from "./service-helpers.js";
import { ErrorCodes, withCode } from "../utils/errors.js";
import { isSourceErrorCategory, type SourceErrorCategory } from "./source-error.js";
import type {
  RequestMetricContext,
  RequestScope,
  SearchFailure,
  SearchMetrics,
  SearchOutcome,
  SearchParams,
  SingleSourceResult,
} from "./service-types.js";

// ---- 公开错误分类与提示 ----

type ScheduledError = NonNullable<ScheduledSourceOutcome["error"]>;
type FailureCode = NonNullable<SearchOutcome["code"]>;
type MetricError = NonNullable<SourceExecutionMetric["error"]> & {
  category?: SourceErrorCategory;
};

const AUTH_CATEGORIES = new Set<SourceErrorCategory>(["authentication", "permission_denied"]);

const CATEGORY_HINTS: Record<SourceErrorCategory, string> = {
  invalid_request: "请检查请求参数或搜索源配置。",
  authentication: "请配置或更新凭据（API key 或登录状态）。",
  permission_denied: "请检查该源凭据的权限或套餐是否支持此操作。",
  rate_limited: "请稍后重试。",
  quota_exhausted: "请检查账户额度、余额或套餐配置。",
  timeout: "请稍后重试，或调整超时设置/更换关键词。",
  cancelled: "请求已取消。",
  network: "网络请求失败，请稍后重试。",
  unsupported: "请检查工具或能力配置。",
  unavailable: "上游暂时不可用，请稍后重试。",
  protocol_error: "上游响应协议异常，请检查适配器配置或稍后重试。",
  invalid_response: "上游响应结果无效，请检查源适配器配置或稍后重试。",
  unknown: "上游返回未知错误，请稍后重试或检查源配置。",
};

const SKIP_CATEGORIES: Record<string, SourceErrorCategory> = {
  missing_credentials: "authentication",
  rate_limited: "rate_limited",
  quota_exhausted: "quota_exhausted",
  unavailable: "unavailable",
  no_free_engine: "unavailable",
  no_runtime: "unavailable",
  config_timeout: "timeout",
  timeout: "timeout",
  budget_exhausted: "timeout",
  image_not_published: "unsupported",
  disabled: "unknown",
  excluded: "unknown",
  not_allowed: "unknown",
  not_called: "unknown",
};

function skipCategory(reason: string | undefined): SourceErrorCategory {
  return (reason && SKIP_CATEGORIES[reason]) || "unknown";
}

const STATUS_CATEGORIES: Record<number, SourceErrorCategory> = {
  401: "authentication",
  403: "permission_denied",
  408: "timeout",
  504: "timeout",
  429: "rate_limited",
  500: "unavailable",
  502: "unavailable",
  503: "unavailable",
};

function statusCategory(status: number | undefined): SourceErrorCategory | undefined {
  return status === undefined ? undefined : STATUS_CATEGORIES[status];
}

function legacyCategory(error: ScheduledError): SourceErrorCategory {
  if (error.quotaExhausted === true) return "quota_exhausted";
  if (error.kind === "timeout") return "timeout";
  if (error.kind === "network") return "network";
  if (error.kind === "auth") return "authentication";
  if (error.kind === "invalid") return "invalid_response";
  return statusCategory(error.status) ?? "unknown";
}

function errorCategory(
  error: ScheduledError | undefined,
  skipReason?: string,
): SourceErrorCategory {
  if (error?.category && isSourceErrorCategory(error.category)) return error.category;
  if (skipReason) return skipCategory(skipReason);
  if (!error) return "unknown";
  return legacyCategory(error);
}

function categoryHint(category: SourceErrorCategory): string {
  return CATEGORY_HINTS[category];
}

const STACK_LINE = /^\s*at\s+/;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g;
const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[^\s,;]+/gi,
  /(?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi,
  /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi,
  /(^|[\s("'`=:])(?:\/(?:[^\s)"'`]+)|[A-Za-z]:\\[^\s)"'`]+)/g,
];

function sanitizeDetail(message: string): string {
  const withoutStack = message
    .split(/\r?\n/)
    .filter((line) => !STACK_LINE.test(line))
    .join(" ");
  let text = withoutStack.replace(CONTROL_CHARS, " ");
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (_match, prefix?: string) => {
      if (typeof prefix !== "string") return "[已脱敏]";
      return pattern.source.includes("://") ? `${prefix}[已脱敏]@` : `${prefix}[已脱敏]`;
    });
  }
  text = text.replace(/\s+/g, " ").trim();
  if (text.length === 0) return "";
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function networkStageOf(error: ScheduledError | undefined): string | undefined {
  if (!error) return undefined;
  const stage = (error as ScheduledError & { networkStage?: unknown }).networkStage;
  if (typeof stage !== "string") return undefined;
  const trimmed = stage.trim();
  return /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(trimmed) ? trimmed : undefined;
}

function safeDetail(error: ScheduledError, category: SourceErrorCategory): string {
  if (category === "unknown") return "上游返回未知错误";
  if (category === "network") {
    const stage = networkStageOf(error);
    if (stage) return `网络故障（阶段：${stage}）`;
  }
  const detail = sanitizeDetail(error.message ?? "");
  if (detail.length > 0) return detail;
  return categoryHint(category).replace(/。$/, "");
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

function authHintText(catalog: SourceCatalog, sourceId: string, category: SourceErrorCategory): string {
  if (!AUTH_CATEGORIES.has(category)) return "";
  const hint = catalog.byId.get(sourceId)?.authHint;
  return hint ? ` 处理：${hint}` : "";
}

// ---- 单源调度结果判定 ----

function singlePhaseOutcome(
  scope: RequestScope,
  scheduled: ScheduleResult,
): SearchFailure | undefined {
  if (!scope.metrics.single) return undefined;
  const firstMetric = scheduled.sourceMetrics[0];
  if (firstMetric) scope.metrics.single = firstMetric;
  return undefined;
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
    const detail = sanitizeDetail(publish.error.message) || "发布失败";
    return `反向图搜：图床发布失败（${publish.error.kind}），tineye 未参与 —— ${detail}`;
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
    return ["反向图搜：query 里没有图片 URL（http/https），且未提供 image_path，已跳过图源。"];
  }
  return [];
}

function reverseOutcomeNotes(catalog: SourceCatalog, outcomes: readonly ScheduledSourceOutcome[]): string[] {
  const notes: string[] = [];
  for (const outcome of outcomes) {
    const name = catalog.byId.get(outcome.sourceId)?.displayName ?? outcome.sourceId;
    if (!outcome.ok) {
      const category = errorCategory(outcome.error, outcome.metric.skipReason);
      const detail = outcome.error ? safeDetail(outcome.error, category) : "源不可用";
      notes.push(`反向图搜：网关侧图源 ${name} 不可用（${category}）——${detail}`);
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

// ---- 失败聚合 ----

function failedReason(catalog: SourceCatalog, outcome: ScheduledSourceOutcome): string {
  const err = outcome.error!;
  const category = errorCategory(err, outcome.metric.skipReason);
  const status = errorStatusSuffix(err);
  const wait = failureRetrySuffix(err);
  const hint = authHintText(catalog, outcome.sourceId, category);
  return `${outcome.displayName}（${category}${status}${wait}）：${safeDetail(err, category)}${hint}`;
}

function isAllSkippedMetric(metric: SourceExecutionMetric): boolean {
  return !metric.called && metric.status === "skipped" && metric.skipReason !== "not_triggered";
}

function skipDescription(metric: SourceExecutionMetric): string {
  if (metric.skipReason === "budget_exhausted") return "请求预算耗尽";
  if (metric.status === "timeout") {
    return metric.skipReason && metric.skipReason !== "timeout"
      ? skipReasonText(metric.skipReason)
      : "请求超时";
  }
  return skipReasonText(metric.skipReason);
}

function missingCredentialsHint(catalog: SourceCatalog, sourceId: string): string {
  const names = catalog.byId.get(sourceId)?.missingCredentials;
  if (!names || names.length === 0) return "";
  return `，缺少凭据：${names.join("、")}`;
}

function skippedReasonLine(catalog: SourceCatalog, metric: SourceExecutionMetric): string {
  const label = catalog.byId.get(metric.sourceId)?.displayName ?? metric.sourceId;
  const category = metric.status === "timeout" ? "timeout" : skipCategory(metric.skipReason);
  const credentials = metric.skipReason === "missing_credentials"
    ? missingCredentialsHint(catalog, metric.sourceId)
    : "";
  return `${label}：${skipDescription(metric)}${credentials}（${category}，已跳过）`;
}

function failureReasons(
  catalog: SourceCatalog,
  view: ScheduledView,
  sourceMetrics: readonly SourceExecutionMetric[],
): string[] {
  const allSkipped = sourceMetrics.filter(isAllSkippedMetric);
  const reasons = [
    ...view.failed.map((outcome) => failedReason(catalog, outcome)),
    ...allSkipped.map((metric) => skippedReasonLine(catalog, metric)),
    ...view.timedOutUncalled.map((metric) => skippedReasonLine(catalog, metric)),
  ];
  if (reasons.length === 0) reasons.push("没有可用的搜索源");
  return reasons;
}

function skippedMetricCode(metric: SourceExecutionMetric): FailureCode {
  if (metric.status === "timeout") return ErrorCodes.SEARCH_TIMEOUT;
  const category = skipCategory(metric.skipReason);
  if (category === "timeout") return ErrorCodes.SEARCH_TIMEOUT;
  if (category === "invalid_request") return ErrorCodes.SEARCH_INVALID;
  return errorCodeForFailure(undefined, metric.skipReason);
}

function failurePublicCodes(view: ScheduledView): Set<FailureCode> {
  const codes = new Set<FailureCode>();
  for (const outcome of view.failed) {
    codes.add(errorCodeForFailure(outcome.error));
  }
  for (const metric of view.timedOutUncalled) {
    codes.add(ErrorCodes.SEARCH_TIMEOUT);
  }
  for (const metric of view.skippedRelevant) {
    codes.add(skippedMetricCode(metric));
  }
  return codes;
}

function failureCode(view: ScheduledView): FailureCode {
  const codes = failurePublicCodes(view);
  if (codes.size === 1) return [...codes][0]!;
  if (codes.size > 1) return ErrorCodes.SEARCH_UPSTREAM;
  return view.timedOutUncalled.length > 0
    ? ErrorCodes.SEARCH_TIMEOUT
    : ErrorCodes.SEARCH_UPSTREAM;
}

function failureCategories(view: ScheduledView): Set<SourceErrorCategory> {
  const categories = new Set<SourceErrorCategory>();
  for (const outcome of view.failed) {
    categories.add(errorCategory(outcome.error, outcome.metric.skipReason));
  }
  for (const metric of view.timedOutUncalled) {
    categories.add("timeout");
  }
  for (const metric of view.skippedRelevant) {
    categories.add(skipCategory(metric.skipReason));
  }
  return categories;
}

function failureAdvice(
  code: FailureCode,
  categories: ReadonlySet<SourceErrorCategory>,
): string {
  if (code === ErrorCodes.SEARCH_INVALID) return `\n\n${CATEGORY_HINTS.invalid_request}`;
  if (code === ErrorCodes.SEARCH_AUTH_REQUIRED) {
    if (categories.has("permission_denied") && !categories.has("authentication")) {
      return `\n\n${CATEGORY_HINTS.permission_denied}`;
    }
    return `\n\n${CATEGORY_HINTS.authentication}`;
  }
  const order: SourceErrorCategory[] = [
    "quota_exhausted",
    "rate_limited",
    "timeout",
    "network",
    "unsupported",
    "protocol_error",
    "invalid_response",
    "unavailable",
    "unknown",
  ];
  const chosen = order.find((category) => categories.has(category)) ?? "unknown";
  return `\n\n${CATEGORY_HINTS[chosen]}`;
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
  return view.successful.length === 0;
}

function deadlineOnlyFailure(view: ScheduledView): boolean {
  if (view.skippedRelevant.some((metric) => skippedMetricCode(metric) !== ErrorCodes.SEARCH_TIMEOUT)) {
    return false;
  }
  return view.failed.every(
    (outcome) => errorCodeForFailure(outcome.error) === ErrorCodes.SEARCH_TIMEOUT,
  );
}

function deliverFailure(state: DeliveryState): SearchFailure {
  const { catalog } = state.prepared;
  const { view, scope } = state;
  const code = failureCode(view);
  const categories = failureCategories(view);
  const reasons = failureReasons(catalog, view, state.execution.scheduled.sourceMetrics);
  const errText = `搜索失败：${reasons.join("；")}${failureAdvice(code, categories)}`;
  const errorNotes = [
    ...sourceNotes([...view.successful, ...view.failed]),
    ...state.reverseNotes,
    ...state.unavailableUpstreamNotes,
  ];
  const noteText = formatNoteBlock(errorNotes, "\n\n");
  const skippedText = skippedRelevantNoteText(catalog, view.skippedRelevant);
  const noScheduledSource =
    view.failed.length === 0 &&
    view.calledMetrics.length === 0 &&
    view.timedOutUncalled.length === 0 &&
    view.skippedRelevant.length === 0;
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

function outcomeNote(outcome: ScheduledSourceOutcome): string | undefined {
  const raw = outcome.note;
  if (typeof raw !== "string") return undefined;
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*>\s?/, "").trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines.join("\n> ") : undefined;
}

function sourceNotes(outcomes: readonly ScheduledSourceOutcome[]): string[] {
  return outcomes
    .map((outcome) => outcomeNote(outcome))
    .filter((note): note is string => note !== undefined);
}

function participationNote(catalog: SourceCatalog, metric: SourceExecutionMetric): string {
  const label = catalog.byId.get(metric.sourceId)?.displayName ?? metric.sourceId;
  const category = metric.status === "timeout" ? "timeout" : skipCategory(metric.skipReason);
  const credentials = metric.skipReason === "missing_credentials"
    ? missingCredentialsHint(catalog, metric.sourceId)
    : "";
  return `${label} 未参与本次搜索（${skipDescription(metric)}${credentials}，${category}）；以下结果不含 ${label}。`;
}

function failedSuccessNote(
  catalog: SourceCatalog,
  outcome: ScheduledSourceOutcome,
): string | undefined {
  if (isReverseOutcome(catalog, outcome)) return undefined;
  const err = outcome.error!;
  const category = errorCategory(err, outcome.metric.skipReason);
  const hint = authHintText(catalog, outcome.sourceId, category);
  const detail = safeDetail(err, category);
  const advice = categoryHint(category);
  if (isUpstreamOutcome(catalog, outcome)) {
    return `${outcome.displayName} 上游不可用（${category}）——${detail}；以下结果不含 ${outcome.displayName}。${hint}${advice}`;
  }
  const status = errorStatusSuffix(err);
  const wait = successRetrySuffix(err);
  return `${outcome.displayName} 搜索失败（${category}${status}${wait}）——${detail}；以下结果不含 ${outcome.displayName}。${hint}${advice}`;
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

function optionalAutoSkip(metric: SourceExecutionMetric): boolean {
  if (metric.role === "explicit") return false;
  return metric.skipReason === "missing_credentials" || metric.skipReason === "unavailable";
}

function reportedSkippedRelevant(view: ScheduledView): SourceExecutionMetric[] {
  return view.skippedRelevant.filter((metric) => !optionalAutoSkip(metric));
}

function buildSuccessNotes(catalog: SourceCatalog, view: ScheduledView): string[] {
  return [
    ...view.failed
      .map((outcome) => failedSuccessNote(catalog, outcome))
      .filter((note): note is string => note !== undefined),
    ...reportedSkippedRelevant(view)
      .map((metric) => skippedRelevantSuccessNote(catalog, metric))
      .filter((note): note is string => note !== undefined),
    ...view.timedOutUncalled.map((metric) => participationNote(catalog, metric)),
    ...sourceNotes([...view.successful, ...view.failed]),
  ];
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

// ---- 渲染与终态聚合 ----

function zeroResultFilterNote(params: SearchParams): string | undefined {
  const parts: string[] = [];
  const engines = splitList(params.engines);
  const categories = splitList(params.categories);
  if (engines.length > 0) parts.push(`engines=${engines.join(",")}`);
  if (categories.length > 0) parts.push(`categories=${categories.join(",")}`);
  if (parts.length === 0) return undefined;
  return `注：已按 ${parts.join(" / ")} 过滤；0 结果可能是该来源未启用或无匹配。`;
}

function siteConstraintNotes(hits: RankedHits): string[] {
  const { domains, invalidTokens, keptCount, filteredCount } = hits.siteFilter;
  const notes: string[] = [];
  if (domains.length > 0) {
    if (keptCount === 0) {
      notes.push(`没有符合 site: ${domains.join(", ")} 主机名约束的结果（无匹配）。`);
    } else {
      const detail = filteredCount > 0 ? `，已过滤 ${filteredCount} 条不匹配结果` : "";
      notes.push(`已执行 site: 主机名约束（${domains.join(", ")}）${detail}。`);
    }
  }
  if (invalidTokens.length > 0) {
    notes.push(
      `无法识别 site: 约束语法（${invalidTokens.join(", ")}），不支持该写法，未执行对应主机名过滤。`,
    );
  }
  return notes;
}

interface Presentation {
  displayQuery: string;
  notes: readonly string[];
}

function renderWarnings(warnings: readonly string[]): string {
  return warnings.map((note) => `> ${note}`).join("\n>\n");
}

/** 必要警告统一为纯文本：展示时按原 Markdown 引用块渲染，并随结果结构化交付。 */
function deliveryWarnings(
  prepared: PreparedSearch,
  hits: RankedHits,
  notes: readonly string[],
): string[] {
  const warnings = [...notes];
  if (hits.ranked.length === 0) {
    const filterNote = zeroResultFilterNote(prepared.shape.effParams);
    if (filterNote !== undefined) warnings.push(filterNote);
  }
  return warnings;
}

function renderPage(
  scope: RequestScope,
  prepared: PreparedSearch,
  hits: RankedHits,
  presentation: Presentation,
  results: RankedHits["ranked"],
  offset: number,
  warnings: readonly string[],
): string {
  const rendered = renderSearchMarkdown({
    query: presentation.displayQuery,
    display: offset === 0 ? hits.display : undefined,
    offset,
    maxResultChars: scope.runtime.deps.search.max_result_chars,
    results,
    latencyMs: hits.latencyMs,
    skipped: hits.blockedCount,
    cappedAt: prepared.requested > prepared.limit ? prepared.limit : undefined,
    availableCount: scope.runtime.searchDeps.pageStore ? undefined : hits.candidateCount,
  });
  return warnings.length > 0 ? `${rendered}\n\n${renderWarnings(warnings)}` : rendered;
}

function renderDelivery(
  scope: RequestScope,
  prepared: PreparedSearch,
  hits: RankedHits,
  presentation: Presentation,
  partial: boolean,
): SearchOutcome {
  const warnings = deliveryWarnings(prepared, hits, presentation.notes);
  const render = (results: RankedHits["ranked"], offset: number) =>
    renderPage(scope, prepared, hits, presentation, results, offset, warnings);
  const store = scope.runtime.searchDeps.pageStore;
  if (!store) {
    return { ok: true, text: render(hits.ranked, 0), results: hits.ranked, partial, warnings };
  }
  const stored = saveSearchPages(
    store,
    hits.allRanked ?? hits.ranked,
    prepared.limit,
    render,
    partial,
    hits.display,
    warnings,
  );
  if (!stored.ok) {
    return {
      ok: false,
      ...(stored.code !== undefined ? { code: stored.code } : {}),
      text: stored.text,
    };
  }
  return { ...stored, results: hits.ranked };
}

function allResultsFiltered(
  hits: RankedHits,
  successful: readonly ScheduledSourceOutcome[],
): boolean {
  if (hits.ranked.length !== 0) return false;
  if (successful.length === 0) return false;
  if (hits.candidateCount !== 0) return false;
  return successful.some((outcome) => outcome.rawCount > 0);
}

function deliveryIncomplete(view: ScheduledView, timedOut: boolean): boolean {
  if (view.failed.length > 0) return true;
  if (reportedSkippedRelevant(view).length > 0) return true;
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
  const incomplete = deliveryIncomplete(view, budget.timedOut);
  if (budget.timedOut) notes.unshift("请求预算已耗尽，结果可能不完整。");
  else if (incomplete) notes.unshift("本次结果不完整（部分源失败或未完成）。");
  notes.push(...state.reverseNotes);
  notes.push(...siteConstraintNotes(hits));
  const displayQuery = displayQueryFor(prepared);
  metrics.extra.query = displayQuery;
  const tRender = performance.now();
  const rendered = renderDelivery(scope, prepared, hits, { displayQuery, notes }, incomplete);
  metrics.extra.renderMs = performance.now() - tRender;
  if (!rendered.ok) {
    metrics.extra.outcome = "exception";
    metrics.extra.errorCode = rendered.code;
    return rendered;
  }
  const allFiltered = allResultsFiltered(hits, view.successful);
  metrics.extra.finalCount = hits.ranked.length;
  metrics.extra.resultSources = resultSourcesOf(hits.ranked);
  metrics.extra.incomplete = incomplete;
  metrics.extra.outcome = finalOutcomeName(hits.ranked.length, allFiltered, incomplete);
  metrics.extra.errorCode = undefined;
  runtime.logger.debug(
    `search done (unified): requestId=${metrics.requestId} (${hits.ranked.length}/${hits.rawCount} results, ${hits.blockedCount} blocked)`,
  );
  return rendered;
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
  if (scheduled.timedOut && !view.usable && deadlineOnlyFailure(view)) {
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

const CODE_CATEGORIES: Partial<Record<string, SourceErrorCategory>> = {
  SEARCH_INVALID: "invalid_request",
  SEARCH_AUTH_REQUIRED: "authentication",
  SEARCH_TIMEOUT: "timeout",
};

function existingErrorCategory(existing: MetricError | undefined): SourceErrorCategory | undefined {
  if (!existing?.category || !isSourceErrorCategory(existing.category)) return undefined;
  return existing.category;
}

function singleErrorCategory(
  existing: MetricError | undefined,
  ctx: RequestMetricContext,
  outcome: SearchOutcome,
  metric: SourceExecutionMetric,
): SourceErrorCategory {
  const known = existingErrorCategory(existing);
  if (known) return known;
  if (ctx.extra.outcome === "cancelled") return "cancelled";
  if (metric.skipReason) return skipCategory(metric.skipReason);
  return (outcome.code && CODE_CATEGORIES[outcome.code]) || "unknown";
}

function timedKind(kind: string): boolean {
  return kind === "cancelled" || kind === "timeout";
}

function applyTimedStatus(
  metric: SourceExecutionMetric,
  existing: MetricError | undefined,
  kind: string,
): void {
  if (existing || !timedKind(kind)) return;
  metric.status = kind as "cancelled" | "timeout";
}

function finalizeSingleMetric(
  metric: SourceExecutionMetric,
  ctx: RequestMetricContext,
  outcome: SearchOutcome,
): SourceExecutionMetric {
  if (outcome.ok) return metric;
  const existing = metric.error as MetricError | undefined;
  const kind = existing?.kind ?? singleErrorKind(ctx.extra.outcome, outcome.code, metric.skipReason);
  const next: MetricError = {
    ...(existing ?? {}),
    kind,
    message: outcome.text,
    source: metric.sourceId,
    category: singleErrorCategory(existing, ctx, outcome, metric),
  };
  metric.error = next;
  if (!existing) {
    metric.skipReason ??= kind;
    applyTimedStatus(metric, existing, kind);
  }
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
