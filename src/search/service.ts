import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { raceWithAbort, startTimeout } from "../utils/timeout.js";
import type { RerankSettings, SearchSettings, SearxngSettings, Secrets } from "../settings/index.js";
import type { DomainFilter } from "../filter/domain-filter.js";
import { isRetiredCommercialSearxngEngine } from "../engines/searxng-policy.js";
import type { SearxngScope } from "../engines/searxng-policy.js";
import { isBlocked } from "../filter/domain-filter.js";
import type { Logger } from "../logger.js";
import { ErrorCodes, withCode } from "../utils/errors.js";
import { Semaphore } from "../utils/semaphore.js";
import { cleanResults, type CleanResult, type CleanedResult } from "./clean.js";
import type { EmbeddingProvider } from "./embedding/provider.js";
import { mmrSelect, registeredDomainOfUrl } from "./embedding/diversity.js";
import { mergeAndRank, type SemanticTimings } from "./embedding/semantic.js";
import type { EmbedResult } from "./embedding/types.js";
import { mergeCleanedResults, rankNormalize, resultEngines, sortByWeightedScore } from "./fusion.js";
import { loadLocalImage, publishImage, type LocalImage, type PublishResult } from "./image-publish.js";
import { renderSearchMarkdown } from "./render.js";
import { extractImageUrl } from "./reverse-image.js";
import {
  addNamedSearxngSource,
  buildSourceCatalog,
  lookupSource,
  type SourceCatalog,
} from "../engines/source-catalog.js";
import { parseCategories, normalizeCategory } from "./categories.js";
import {
  buildRoutePlan,
  formatRoutingIssues,
  type RoutePlan,
  type SearchRoutingConfig,
} from "./routing.js";
import { executeRoutePlan, type ScheduledSourceOutcome, type SchedulerRequest } from "./scheduler.js";
import { RequestBudget } from "./budget.js";
import { SourceRuntimeState } from "./source-state.js";
import {
  computeCriticalPath,
  type CriticalPathMetric,
  type RoutePlanMetric,
  type SourceExecutionMetric,
} from "./metrics.js";
import type {
  EngineProviderContext,
  GatewaySearchError,
  SearchDisplay,
  SearchPage,
} from "../engines/provider.js";

export interface SearchParams {
  query: string;
  language?: string;
  safeSearch?: string;
  categories?: string;
  engines?: string;
  fanout?: number;
  minScore?: number;
  numResults?: number;
  /** 显式请求的单源召回数量；缺省时由源能力决定。 */
  recallLimit?: number;
  /** 反向图搜（ADR-0011）：本地图片路径；与 query 里的图片 URL 互斥。 */
  imagePath?: string;
  /** 可选请求级取消信号（S-05）。 */
  signal?: AbortSignal;
  /** 可选请求级时间预算覆盖（毫秒）。 */
  timeoutMs?: number;
}

export interface SearchOutcome {
  ok: boolean;
  code?: (typeof ErrorCodes)[keyof typeof ErrorCodes];
  text: string;
  /** 内部命中保留原文与出处；MCP/CLI 仍只交付本次渲染的文本。 */
  results?: CleanedResult[];
}

export interface SingleSourceRequest extends Omit<SearchParams, "engines" | "fanout" | "imagePath"> {
  sourceId: string;
}

export interface SingleSourceResult {
  ok: boolean;
  code?: string;
  metric: SourceExecutionMetric;
  /** 按本次单源结果选择和条数上限得到的真实交付数；失败/未调用时省略。 */
  finalCount?: number;
  /** 单源成功/空结果实际经过语义层时的状态；失败或未到达该阶段时省略。 */
  semanticStatus?: NonNullable<SearchMetrics["semanticStatus"]>;
  /** 单源语义层是否降级；失败或未到达该阶段时省略。 */
  degraded?: boolean;
}

/**
 * 上游失败类型 → 对外错误码。
 * `auth` 是不可恢复的（需要用户登录），不能混进 `SEARCH_UPSTREAM`（语义是“稍后重试”）。
 */
function errorCodeForKind(
  kind: GatewaySearchError["kind"],
): NonNullable<SearchOutcome["code"]> {
  switch (kind) {
    case "timeout":
      return ErrorCodes.SEARCH_TIMEOUT;
    case "auth":
      return ErrorCodes.SEARCH_AUTH_REQUIRED;
    case "invalid":
      return ErrorCodes.SEARCH_INVALID;
    default:
      return ErrorCodes.SEARCH_UPSTREAM;
  }
}

function outcomeForCode(code: string | undefined): NonNullable<SearchMetrics["outcome"]> {
  switch (code) {
    case ErrorCodes.SEARCH_INVALID:
      return "invalid";
    case ErrorCodes.SEARCH_AUTH_REQUIRED:
      return "auth_required";
    case ErrorCodes.SEARCH_TIMEOUT:
      return "timeout";
    case ErrorCodes.SEARCH_UPSTREAM:
      return "upstream_error";
    default:
      return "upstream_error";
  }
}

function skipReasonText(reason: string | undefined): string {
  switch (reason) {
    case "missing_credentials":
      return "未配置凭据";
    case "rate_limited":
      return "限流冷却中";
    case "quota_exhausted":
      return "额度已耗尽";
    case "disabled":
      return "已禁用";
    case "excluded":
      return "被路由策略排除";
    case "not_allowed":
      return "不在显式允许源中";
    case "no_free_engine":
      return "没有符合本次请求的非商业 SearXNG 引擎";
    case "no_runtime":
      return "源未提供执行实现";
    case "config_timeout":
      return "配置探测超时";
    case "timeout":
      return "请求超时";
    case "image_not_published":
      return "本地图片未发布到公网图床，tineye 未参与";
    default:
      return "不可用";
  }
}

function toRoutePlanMetric(plan: RoutePlan): RoutePlanMetric {
  return {
    category: plan.category,
    categories: plan.categories,
    mode: plan.mode,
    signature: plan.signature,
    resident: [...plan.resident],
    rotatingBatches: plan.rotatingBatches.map((batch) => ({ index: batch.index, sources: [...batch.sources] })),
    fallback: [...plan.fallback],
    candidates: plan.candidates.map((candidate) => ({
      sourceId: candidate.sourceId,
      role: candidate.role,
      batch: candidate.batch,
      priority: candidate.priority,
      enabled: candidate.enabled,
      available: candidate.available,
      ...(candidate.skipReason ? { skipReason: candidate.skipReason } : {}),
      reason: candidate.reason,
    })),
    issues: plan.issues.map((issue) => ({
      path: issue.path,
      reason: issue.reason,
      message: issue.message,
    })),
  };
}

export interface SearchService {
  search(params: SearchParams): Promise<SearchOutcome>;
  single(request: SingleSourceRequest): Promise<SingleSourceResult>;
}

/**
 * 广告过滤器来源：固定值（单测/独立使用），或每次搜索时现取。
 * 进程级共享时用 getter，adlist 刷新后所有会话的 searchService 都能看到新过滤器，
 * 不必重建服务和并发闸门。
 */
export type DomainFilterSource = DomainFilter | (() => DomainFilter);

/** searxng /config 的 enabled 引擎集合缓存时长。 */
const ENABLED_ENGINES_TTL_MS = 60_000;

/** 解析逗号分隔的 engines / categories（保留原始大小写；比较时再逐项小写）。 */
function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 可用引擎示例（按 /config 顺序取前 5 个，避免提示过长）。 */
function availableEngineSample(engines: Set<string>): string {
  return [...engines].slice(0, 5).join(", ");
}

/** 请求是否只要图片（显式 `images` 类别；非 general 类别即「只要这一类」）。 */
export function isImageQuery(categories: string | undefined, extra: string[] = []): boolean {
  const want = new Set(["images", ...extra.map((c) => c.trim().toLowerCase()).filter((c) => c.length > 0)]);
  return (categories ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .some((c) => want.has(c));
}

/**
 * 反向图搜触发判定（ADR-0010）：请求类别里出现配置的类别名（大小写不敏感）。
 */
export function isReverseImageQuery(categories: string | undefined, canonical: string): boolean {
  const want = (canonical ?? "").trim().toLowerCase();
  if (!want) return false;
  return (categories ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .some((c) => c === want);
}

/**
 * 把请求类别里的配置类别名（大小写变体）归一成规范名后转发。
 */
export function canonicalizeCategories(categories: string | undefined, canonical: string): string | undefined {
  if (!categories || !canonical) return categories;
  const want = canonical.toLowerCase();
  const parts = categories.split(",").map((c) => c.trim());
  if (!parts.some((c) => c.toLowerCase() === want)) return categories;
  return parts
    .filter((c) => c.length > 0)
    .map((c) => (c.toLowerCase() === want ? canonical : c))
    .join(",");
}

/**
 * 图片查询的排序：不 embedding、不召回语料；沿用 rerank 的 `score × boost` 顺序；
 * 多样性开启时只保留同注册域上限。
 */
export function selectImageResults(
  results: CleanedResult[],
  limit: number,
  diversity: { enabled: boolean; mmrLambda: number; maxPerDomain: number },
): CleanedResult[] {
  if (!diversity.enabled) return results.slice(0, limit);
  const scored: Array<{ score: number; item: CleanedResult }> = [];
  for (const item of results) {
    const score = item.rerankScore ?? item.fusionScore ?? item.score;
    // 缺失分不按 0 参与 MMR 比较；没有可比值时保留上游顺序和上限截取。
    if (score === undefined) return results.slice(0, limit);
    scored.push({ score, item });
  }
  return mmrSelect(
    scored,
    limit,
    { mmrLambda: diversity.mmrLambda, maxPerDomain: diversity.maxPerDomain },
    (c) => c.item.url ? registeredDomainOfUrl(c.item.url) : undefined,
  ).map((c) => c.item);
}

/** 搜索只对本次候选使用向量计算。 */
export interface SearchDeps {
  embeddingProvider?: EmbeddingProvider | null;
  files?: EngineProviderContext["files"];
  objectPlugins?: ReadonlyMap<string, unknown>;
  /** 结构化耗时打点回调；缺省时仅落一条 debug 日志。 */
  metricsSink?: (metrics: SearchMetrics) => void;
}

/** 单次搜索的分阶段耗时（ms），供瓶颈定位。 */
export interface SearchMetrics {
  query: string;
  totalMs: number;
  preMs: number;
  queueMs?: number;
  upstreamMs: number;
  upstreamBatches: number;
  upstreamRaw: number;
  engineCounts: Record<string, number>;
  localMs: number;
  mergeMs: number;
  renderMs: number;
  residualMs: number;
  semantic: SemanticTimings | null;
  degraded: boolean;

  // ---- 请求级/源级观测（T-02 / T-03 / T-04）----
  requestId?: string;
  category?: string;
  categories?: string[];
  resultLimit?: number;
  totalBudgetMs?: number;
  routeMs?: number;
  filterMs?: number;
  fusionMs?: number;
  semanticMs?: number;
  upstreamWaitMs?: number;
  semanticStatus?: "disabled" | "ok" | "degraded" | "failed";
  finalCount?: number;
  resultSources?: string[];
  outcome?:
    | "success"
    | "empty"
    | "filtered_empty"
    | "partial_empty"
    | "invalid"
    | "auth_required"
    | "timeout"
    | "upstream_error"
    | "cancelled"
    | "exception"
    | "no_source";
  errorCode?: string;
  incomplete?: boolean;
  sourceMetrics?: SourceExecutionMetric[];
  routePlan?: RoutePlanMetric;
  criticalPath?: CriticalPathMetric;
}

/** 加载 searxng `/config`（已启用引擎 + 类别声明），短期缓存避免重复打网络。 */
function createSearxngConfigLoader(searxngUrl: string, logger: Logger) {
  let cached: { at: number; config: SearxngConfigSnapshot } | undefined;
  return async (signal: AbortSignal): Promise<SearxngConfigSnapshot | undefined> => {
    const now = Date.now();
    if (cached && now - cached.at < ENABLED_ENGINES_TTL_MS) return cached.config;
    const timeout = startTimeout(3000);
    try {
      const res = await fetch(`${searxngUrl}/config`, { signal: AbortSignal.any([signal, timeout.signal]) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status}`);
      }
      const text = await res.text();
      const data = JSON.parse(text) as {
        engines?: Array<{ name?: string; enabled?: boolean; categories?: unknown }>;
        categories?: unknown;
      };
      const engines = new Set<string>();
      const engineCategories = new Map<string, string[]>();
      let hasEngineList = false;
      for (const e of data.engines ?? []) {
        if (typeof e.name !== "string" || !e.name) continue;
        hasEngineList = true;
        if (!e.enabled) continue;
        engines.add(e.name);
        if (Array.isArray(e.categories)) {
          engineCategories.set(e.name, e.categories.filter((c): c is string => typeof c === "string"));
        }
      }
      const categories = new Set<string>();
      if (Array.isArray(data.categories)) {
        for (const c of data.categories) {
          if (typeof c === "string" && c.length > 0) categories.add(c);
        }
      }
      const config: SearxngConfigSnapshot = { engines, categories, engineCategories, hasEngineList };
      // 仅缓存成功且未被取消/超时的快照；失败与迟到结果留给下一次请求重新探测。
      if (!signal.aborted && !timeout.timedOut()) cached = { at: now, config };
      return config;
    } catch (err) {
      logger.debug(`enabled engines fetch failed: ${String(err)}`);
      return undefined;
    } finally {
      timeout.dispose();
    }
  };
}

/** searxng `/config` 里与参数校验相关的部分。 */
export interface SearxngConfigSnapshot extends SearxngScope {
  categories: Set<string>;
}

/** 校验显式 `engines` 是否可用（复用 `/config` 快照，不额外发请求）。 */
export function validateExplicitFilters(
  params: SearchParams,
  config: SearxngConfigSnapshot | undefined,
): SearchOutcome | undefined {
  if (!config) return undefined;
  const engines = splitList(params.engines);
  if (engines.length > 0 && (config.hasEngineList || config.engines.size > 0)) {
    if (!engines.some((e) => config.engines.has(e))) {
      const available = availableEngineSample(config.engines) || "无";
      return {
        ok: false,
        code: ErrorCodes.SEARCH_INVALID,
        text: withCode(
          ErrorCodes.SEARCH_INVALID,
          `指定引擎不可用：${engines.join(", ")}。当前可用：${available}`,
        ),
      };
    }
  }
  return undefined;
}

/**
 * 未在 searxng `/config` 或网关 provider 中声明的类别：照常搜索，只在结果末尾提示。
 */
export function unknownCategoryNote(
  params: SearchParams,
  config: SearxngConfigSnapshot | undefined,
  gatewayCategories: ReadonlySet<string> | undefined,
): string | undefined {
  if (!config || config.categories.size === 0) return undefined;
  const known = new Set([...config.categories].map((c) => c.toLowerCase()));
  for (const c of gatewayCategories ?? []) known.add(c.toLowerCase());
  const unknown = splitList(params.categories).filter((c) => !known.has(c.toLowerCase()));
  if (unknown.length === 0) return undefined;
  return `> 注：类别 ${unknown.join(", ")} 未被 searxng 声明，已按普通搜索处理；若为扩展类别，请先安装对应扩展。`;
}

/** 显式过滤（engines/categories）且 0 结果时的提示。 */
export function zeroResultFilterNote(params: SearchParams): string | undefined {
  const parts: string[] = [];
  const engines = splitList(params.engines);
  const categories = splitList(params.categories);
  if (engines.length > 0) parts.push(`engines=${engines.join(",")}`);
  if (categories.length > 0) parts.push(`categories=${categories.join(",")}`);
  if (parts.length === 0) return undefined;
  return `> 注：已按 ${parts.join(" / ")} 过滤；0 结果可能是该来源未启用或无匹配。`;
}

/** query 里给出的图源地址是否可用：`new URL` 能解析且协议是 http/https。 */
function isHttpUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** createSearchService 所需设置切片 + 密钥。 */
export interface SearchSettingsDeps {
  search: SearchSettings;
  rerank: RerankSettings;
  searxng: SearxngSettings;
  secrets: Pick<Secrets, "search">;
}

/** 本地输入仅对持有本次引用的源可见，不把调用方路径交给插件。 */
function requestFiles(
  ref: string,
  image: LocalImage | undefined,
  files: EngineProviderContext["files"],
  signal: AbortSignal,
): NonNullable<EngineProviderContext["files"]> {
  const unavailable = (key: string): boolean => signal.aborted || key !== ref;
  return {
    get(key) {
      if (unavailable(key)) return undefined;
      return image
        ? { ref, name: image.filename, contentType: image.mime, size: image.size }
        : files?.get(ref);
    },
    openReadStream(key) {
      if (unavailable(key)) return undefined;
      return image ? Readable.from([Buffer.from(image.bytes)]) : files?.openReadStream(ref);
    },
  };
}

export function createSearchService(
  deps: SearchSettingsDeps,
  domainFilter: DomainFilterSource,
  logger: Logger,
  searchDeps: SearchDeps = {},
): SearchService {
  const { search, rerank, searxng } = deps;
  const sem = new Semaphore(search.max_concurrent);
  const resolveDomainFilter = typeof domainFilter === "function" ? domainFilter : () => domainFilter;
  const getSearxngConfig = createSearxngConfigLoader(searxng.url, logger);
  const provider = searchDeps.embeddingProvider ?? null;
  const diversity = {
    enabled: rerank.diversity.enabled,
    mmrLambda: rerank.diversity.mmr_lambda,
    maxPerDomain: rerank.diversity.max_per_domain,
  };
  const authority = {
    enabled: rerank.authority.enabled,
    weight: rerank.authority.weight,
  };
  const sourceState = new SourceRuntimeState();
  const sourceSemaphores = new Map<string, Semaphore>();
  const loggedCatalogWarnings = new Set<string>();
  const metricsSink = searchDeps.metricsSink;

  interface RequestMetricContext {
    requestId: string;
    tStart: number;
    params: SearchParams;
    extra: Partial<SearchMetrics>;
    /** 指定时仅诊断该源，执行到最终单源选择为止。 */
    single?: SourceExecutionMetric;
    singleResultCount?: number;
  }

  function emitMetricsSafe(ctx: RequestMetricContext, outcome: SearchOutcome): void {
    const totalMs = performance.now() - ctx.tStart;
    const extra = ctx.extra;
    const normalizedCategories = parseCategories(ctx.params.categories, []);
    const category =
      extra.category ??
      (normalizedCategories.normalized[0] ? normalizeCategory(normalizedCategories.normalized[0]) : "general");
    const categories =
      extra.categories ??
      (normalizedCategories.normalized.length > 0 ? normalizedCategories.normalized : [category]);
    const base: SearchMetrics = {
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
    const staged = base.preMs + base.upstreamMs + base.localMs + base.mergeMs + base.renderMs;
    base.residualMs = Math.max(0, base.totalMs - staged);
    if (base.sourceMetrics?.length) {
      const stages: Record<string, number> = {
        route: extra.routeMs ?? 0,
        global_queue: extra.queueMs ?? 0,
        upstream: base.upstreamMs,
        filter: extra.filterMs ?? 0,
        fusion: extra.fusionMs ?? 0,
        semantic: extra.semanticMs ?? 0,
        render: base.renderMs,
      };
      base.criticalPath = computeCriticalPath(
        base.totalMs,
        extra.queueMs ?? 0,
        base.sourceMetrics,
        stages,
        extra.routeMs ?? 0,
      );
    }
    try {
      logger.debug(`METRICS ${JSON.stringify(base)}`);
    } catch {
      /* 打点失败不影响搜索 */
    }
    if (metricsSink) {
      try {
        metricsSink(base);
      } catch (err) {
        try {
          logger.debug(`metricsSink failed: ${err instanceof Error ? err.message : String(err)}`);
        } catch {
          /* ignore */
        }
      }
    }
  }

  function sourceGroupOf(catalog: SourceCatalog, sourceId: string): string | undefined {
    return catalog.byId.get(sourceId)?.group;
  }

  function sourceNameOf(catalog: SourceCatalog, sourceId: string): string {
    return catalog.byId.get(sourceId)?.name ?? sourceId;
  }

  function isReverseOutcome(catalog: SourceCatalog, outcome: ScheduledSourceOutcome): boolean {
    return sourceGroupOf(catalog, outcome.sourceId) === "gateway.reverse_image";
  }

  function isUpstreamOutcome(catalog: SourceCatalog, outcome: ScheduledSourceOutcome): boolean {
    return sourceGroupOf(catalog, outcome.sourceId) === "gateway.upstream";
  }

  async function runUnifiedSearch(
    params: SearchParams,
    metricsCtx: RequestMetricContext,
    budget: RequestBudget,
  ): Promise<SearchOutcome> {
    const tStart = metricsCtx.tStart;
    const requested = params.numResults ?? search.max_results;
    const limit = Math.min(requested, search.max_results_cap);
    metricsCtx.extra.resultLimit = limit;
    metricsCtx.extra.totalBudgetMs = budget.totalMs;
    const canceledOutcome = (reason: "cancelled" | "budget"): SearchOutcome => {
      const code = ErrorCodes.SEARCH_TIMEOUT;
      metricsCtx.extra.outcome = reason === "cancelled" ? "cancelled" : "timeout";
      metricsCtx.extra.errorCode = code;
      metricsCtx.extra.incomplete = true;
      const message = reason === "cancelled" ? "请求已取消" : `请求预算耗尽（>${budget.totalMs}ms）`;
      return {
        ok: false,
        code,
        text: withCode(code, `搜索失败（timeout）：${message}\n\n请稍后重试，或更换关键词。`),
      };
    };
    if (budget.canceled) return canceledOutcome("cancelled");

    // 反向图搜输入校验（顺序与文案保持既有契约）：图来自 query 里的 URL 或 image_path，互斥。
    const reverseCategory = search.reverse_image.category;
    const providerCtx: EngineProviderContext = {
      config: { search, request: { language: params.language, safeSearch: params.safeSearch } },
      secrets: { search: deps.secrets.search },
      logger,
    };
    const catalog = buildSourceCatalog(providerCtx, { reverseCategory });
    if (metricsCtx.single) {
      const metric = metricsCtx.single;
      const name = metric.sourceId;
      const engine = /^searxng:([^:,]+)$/i.exec(name)?.[1].trim();
      if (engine && !isRetiredCommercialSearxngEngine(engine)) addNamedSearxngSource(catalog, engine);
      const found = lookupSource(catalog, engine ? `searxng:${engine}` : name);
      if (!found.ok || name.includes(",") || (engine && isRetiredCommercialSearxngEngine(engine))) {
        return { ok: false, code: ErrorCodes.SEARCH_INVALID, text: `无效或有歧义的单源标识：${name}` };
      }
      const { source } = found;
      metric.sourceId = source.id;
      metric.role = source.isSearxng ? "searxng" : "explicit";
      params = {
        ...params, engines: source.id,
        categories: params.categories ?? (source.isSearxng ? undefined : source.capabilities[0]?.category),
      };
    }
    const parsed = parseCategories(params.categories, catalog.sources.map((source) => source.id));
    const normalized = parsed.normalized.join(",");
    const reverseIntent = isReverseImageQuery(normalized, reverseCategory);
    const reverseImage = search.reverse_image.enabled && reverseIntent;
    const categoriesRaw = reverseImage
      ? canonicalizeCategories(params.categories, reverseCategory)
      : params.categories;
    const effParams: SearchParams =
      categoriesRaw === params.categories ? params : { ...params, categories: categoriesRaw };
    const imageQuery = isImageQuery(normalized, reverseImage ? [reverseCategory] : []);
    const fileRef = reverseIntent && effParams.query.startsWith("file@") ? effParams.query : undefined;
    const imageUrl = reverseImage && !fileRef ? extractImageUrl(effParams.query) : undefined;
    const imagePath = reverseImage ? effParams.imagePath : undefined;
    if ((imageUrl || fileRef) && imagePath) {
      return {
        ok: false,
        code: ErrorCodes.SEARCH_INVALID,
        text: withCode(ErrorCodes.SEARCH_INVALID, "反向图搜：query 里的图片 URL 与 image_path 只能给一个。"),
      };
    }
    if (effParams.imagePath && !reverseImage) {
      return {
        ok: false,
        code: ErrorCodes.SEARCH_INVALID,
        text: withCode(
          ErrorCodes.SEARCH_INVALID,
          `image_path 只在以图搜图时可用：请在 categories 里加上 ${reverseCategory || "search_by_image"}（当前该能力可能未启用）。`,
        ),
      };
    }
    if (reverseIntent && !imagePath && !fileRef) {
      const queryText = (effParams.query ?? "").trim();
      if (queryText !== "" && !isHttpUrl(imageUrl ?? queryText)) {
        return {
          ok: false,
          code: ErrorCodes.SEARCH_INVALID,
          text: withCode(
            ErrorCodes.SEARCH_INVALID,
            "以图搜图需要一个图片 URL 或 image_path（当前 query 不是图片 URL）。请把图片地址直接作为 query，或改用 categories=general 做普通网页搜索。",
          ),
        };
      }
    }

    // 本地图片读取 + 三重校验（常规文件 / 大小 / magic bytes）；失败直接拒绝，不进后续流程。
    let localImage: LocalImage | undefined;
    if (imagePath) {
      const loaded = await loadLocalImage(imagePath, search.reverse_image.local_max_bytes, budget.signal);
      if (!loaded.ok) {
        if (budget.canceled) return canceledOutcome("cancelled");
        if (budget.exhausted) return canceledOutcome("budget");
        const errText = `反向图搜：本地图片不可用（${loaded.error.kind}）——${loaded.error.message}`;
        logger.debug(errText);
        return { ok: false, code: ErrorCodes.SEARCH_INVALID, text: withCode(ErrorCodes.SEARCH_INVALID, errText) };
      }
      localImage = loaded.image;
      logger.debug(`反向图搜：本地图片 ${localImage.filename} ${localImage.mime} ${localImage.size}B`);
    }

    const query = localImage ? `file@${metricsCtx.requestId}` : effParams.query;
    if (localImage || fileRef) {
      providerCtx.files = requestFiles(query, localImage, searchDeps.files, budget.signal);
    }

    for (const warning of catalog.warnings) {
      if (!loggedCatalogWarnings.has(warning)) {
        loggedCatalogWarnings.add(warning);
        logger.warn(`搜索源目录：${warning}`);
      }
    }
    for (const conflict of catalog.conflicts) {
      const key = `${conflict.category}|${conflict.sources.join(",")}|${conflict.reason}`;
      if (!loggedCatalogWarnings.has(key)) {
        loggedCatalogWarnings.add(key);
        logger.warn(`类别冲突（${conflict.category}）：${conflict.message}`);
      }
    }

    const categories = parsed.normalized.length > 0 ? parsed.normalized : ["general"];
    const category = categories[0]!;
    metricsCtx.extra.category = category;
    metricsCtx.extra.categories = categories;

    // 显式 engines 解析：已注册网关源直连，其余作为 SearXNG 引擎名校验/透传。
    const rawEngineRefs = splitList(effParams.engines);
    const explicitSourceIds: string[] = [];
    const explicitSearxngEngines = new Set<string>();
    const invalidRefs: string[] = [];
    for (const token of parsed.tokens) {
      if (token.sourceId && !token.category) {
        invalidRefs.push(`限定类别缺少类别 ${token.raw}`);
      } else if (
        (!token.sourceId && /^gateway\.[^:]+:/i.test(token.raw)) ||
        // 已注册源前缀后仍含冒号：形如 searxng:unknown:news，是未注册源限定而非长尾类别。
        (token.sourceId && token.category.includes(":"))
      ) {
        invalidRefs.push(`限定类别指向未知源 ${token.raw}`);
      }
    }
    for (const ref of rawEngineRefs) {
      const found = lookupSource(catalog, ref);
      if (found.ok) {
        // 已注册网关源（含别名/短名）一律按网关源解析，类别不符由路由直接报错，不改投同名 SearXNG。
        explicitSourceIds.push(found.source.id);
      } else if (found.reason === "ambiguous") {
        invalidRefs.push(`显式指定的源 ${ref} 有歧义：${found.matches.join(", ")}`);
      } else if (/^gateway\.|^searxng:\s*$/i.test(ref)) {
        invalidRefs.push(`显式指定了未知源 ${ref}`);
      } else {
        const engine = ref.replace(/^searxng:/i, "");
        const named = catalog.byId.get(`searxng:${engine}`);
        if (named?.searxngEngine) explicitSourceIds.push(named.id);
        else explicitSearxngEngines.add(engine);
      }
    }
    if (invalidRefs.length > 0) {
      metricsCtx.extra.outcome = "invalid";
      metricsCtx.extra.errorCode = ErrorCodes.SEARCH_INVALID;
      return {
        ok: false,
        code: ErrorCodes.SEARCH_INVALID,
        text: withCode(
          ErrorCodes.SEARCH_INVALID,
          `搜索参数或路由无效：${invalidRefs.join("; ")}`,
        ),
      };
    }
    const explicit =
      rawEngineRefs.length > 0
        ? {
            sourceIds: explicitSourceIds,
            ...(explicitSearxngEngines.size ? { searxngEngines: [...explicitSearxngEngines] } : {}),
          }
        : undefined;

    // 反向图搜附加源取自生效目录（配置的 sources 顺序），与 SearXNG 同级进入调度计划。
    const reverseImageSources: string[] = [];
    if (reverseImage && (localImage || fileRef || imageUrl)) {
      for (const name of search.reverse_image.sources ?? []) {
        const source = catalog.byId.get(`gateway.reverse_image:${name}`);
        if (source && !reverseImageSources.includes(source.id)) reverseImageSources.push(source.id);
      }
    }

    const tRoute = performance.now();
    const plan = buildRoutePlan({
      categories,
      query,
      catalog,
      routing: search.routing as SearchRoutingConfig,
      ...(explicit ? { explicit } : {}),
      ...(parsed.sourceFilters.length > 0 ? { sourceFilters: parsed.sourceFilters } : {}),
      ...(reverseImageSources.length > 0 ? { reverseImageSources } : {}),
      fanout: effParams.fanout,
      defaultFanout: search.fanout_default,
      allowUnknownPassthrough: true,
    });
    const routeMs = performance.now() - tRoute;
    metricsCtx.extra.routeMs = routeMs;
    metricsCtx.extra.routePlan = toRoutePlanMetric(plan);

    if (plan.issues.length > 0) {
      const text = withCode(
        ErrorCodes.SEARCH_INVALID,
        `搜索参数或路由无效：${formatRoutingIssues(plan.issues)}`,
      );
      metricsCtx.extra.outcome = "invalid";
      metricsCtx.extra.errorCode = ErrorCodes.SEARCH_INVALID;
      return { ok: false, code: ErrorCodes.SEARCH_INVALID, text };
    }

    // 自有类别可声明无需关键词（如热榜）；其它类别保持关键词必填校验（C-02）。
    if (query.trim().length === 0) {
      const allowsEmpty = categories.some(
        (requestedCategory) =>
          catalog.categoryByName.get(requestedCategory)?.requiresQuery === false ||
          catalog.sources.some((source) =>
            source.capabilities.some(
              (cap) => cap.category === requestedCategory && cap.requiresQuery === false,
            ),
          ),
      );
      if (!allowsEmpty) {
        metricsCtx.extra.outcome = "invalid";
        metricsCtx.extra.errorCode = ErrorCodes.SEARCH_INVALID;
        metricsCtx.extra.finalCount = 0;
        metricsCtx.extra.resultSources = [];
        return {
          ok: false,
          code: ErrorCodes.SEARCH_INVALID,
          text: withCode(ErrorCodes.SEARCH_INVALID, "搜索需要一个关键词。"),
        };
      }
    }

    let release: (() => void) | undefined;
    const tQueue = performance.now();
    try {
      if (budget.canceled) return canceledOutcome("cancelled");
      if (budget.exhausted) return canceledOutcome("budget");
      try {
        release = await sem.acquire(budget.signal);
      } catch {
        metricsCtx.extra.queueMs = performance.now() - tQueue;
        if (budget.canceled) return canceledOutcome("cancelled");
        return canceledOutcome("budget");
      }
      const acquired = performance.now();
      metricsCtx.extra.queueMs = acquired - tQueue;
      metricsCtx.extra.preMs = acquired - tStart;
      if (budget.canceled) return canceledOutcome("cancelled");
      if (budget.exhausted) return canceledOutcome("budget");

      // 仅在调度实际选中 SearXNG 时启动发布；本次请求内多个具名源共用同一次发布。
      const publishConfig = search.reverse_image.publish;
      let publish: PublishResult | undefined;
      let publishPromise: Promise<PublishResult> | undefined;
      const queryForSearxng = localImage && publishConfig.enabled ? async () => {
        if (budget.exhausted) return undefined;
        publishPromise ??= publishImage(
          publishConfig.endpoint,
          Math.min(publishConfig.timeout_ms, budget.remainingMs()),
          localImage,
          budget.signal,
        );
        publish = await publishPromise;
        return publish.ok ? publish.url : undefined;
      } : undefined;
      const disableSearxng = Boolean((localImage || fileRef) && !queryForSearxng);
      // 同一请求内显式校验与各 SearXNG 源共用一次懒启动探测；探测本身挂在请求级信号上，
      // 由等待方各自按源超时竞速，避免某个源子超时取消其它等待者。
      let searxngConfigSnapshot: SearxngConfigSnapshot | undefined;
      let searxngConfigProbe: Promise<SearxngConfigSnapshot | undefined> | undefined;
      const probeSearxngConfig = (): Promise<SearxngConfigSnapshot | undefined> => {
        searxngConfigProbe ??= getSearxngConfig(budget.signal).then((config) => {
          if (config) searxngConfigSnapshot = config;
          return config;
        });
        return searxngConfigProbe;
      };
      if (plan.searxngEngines?.length && !disableSearxng) {
        let explicitConfig: SearxngConfigSnapshot | undefined;
        try {
          explicitConfig = await raceWithAbort(probeSearxngConfig(), budget.signal);
        } catch {
          return canceledOutcome(budget.canceled ? "cancelled" : "budget");
        }
        const invalid = validateExplicitFilters(
          { ...effParams, engines: plan.searxngEngines.join(",") }, explicitConfig,
        );
        if (invalid) return invalid;
      }

      // 仅为本次文本候选预取查询向量，重排与历史索引独立。
      const skipSemantic = imageQuery || !query.trim() || !provider;
      let queryEmbed: Promise<EmbedResult> | undefined;
      if (!skipSemantic) {
        queryEmbed = provider.embed([query], "query", budget.signal);
        queryEmbed.catch(() => undefined);
      }
      let cleanDuration = 0;
      const clean = (sourceId: string, page: SearchPage, engines?: string[][]): CleanResult => {
        const source = catalog.byId.get(sourceId);
        const filter = resolveDomainFilter();
        const started = performance.now();
        try {
          return cleanResults(sourceId, page, {
            engines,
            sourceName: source?.name,
            minScore: params.minScore,
            shouldBlock: filter.enabled
              ? (host) => isBlocked(host, filter.blocked, filter.allowlist)
              : undefined,
          });
        } finally {
          cleanDuration += performance.now() - started;
        }
      };

      // 限定名为 `${sourceId}:${category}`：转发给 SearXNG 时去掉源前缀，保留类别原始写法。
      const searxngRawCategories =
        parsed.sourceFilters.length === 0
          ? effParams.categories
          : parsed.tokens
              .filter((token) => !token.sourceId || token.sourceId === "searxng")
              .map((token) =>
                token.sourceId === "searxng" ? token.raw.slice(token.sourceId.length + 1) : token.raw,
              )
              .join(",") || undefined;
      const schedulerReq: SchedulerRequest = {
        query,
        categories,
        language: effParams.language,
        safeSearch: effParams.safeSearch,
        recallLimit: params.recallLimit,
        searxngCategories: searxngRawCategories,
        searxngEngines: plan.searxngEngines,
        queryForSearxng,
        disableSearxng,
      };
      const scheduled = await executeRoutePlan(plan, schedulerReq, {
        catalog,
        settings: search,
        searxng,
        providerCtx,
        objectPlugins: searchDeps.objectPlugins,
        logger,
        budget,
        state: sourceState,
        sourceSemaphores,
        clean,
        prepareSearxng: () => probeSearxngConfig(),
      });

      const sourceMetrics = scheduled.sourceMetrics;
      metricsCtx.extra.sourceMetrics = sourceMetrics;
      if (metricsCtx.single) {
        const metric = sourceMetrics[0];
        if (metric) metricsCtx.single = metric;
        if (scheduled.canceled) return canceledOutcome("cancelled");
        // 执行成功/空结果走下方与正式 search 相同的融合、语义排序和数量选择，仅省略渲染。
        if (metric?.status !== "success" && metric?.status !== "empty") {
          if (scheduled.timedOut || metric?.status === "timeout") return canceledOutcome("budget");
          const error = scheduled.outcomes[0]?.error;
          const code = metric?.skipReason === "missing_credentials" || error?.status === 401 || error?.status === 403
            ? ErrorCodes.SEARCH_AUTH_REQUIRED : errorCodeForKind(error?.kind ?? "network");
          return { ok: false, code, text: error?.message ?? skipReasonText(metric?.skipReason) };
        }
      }
      const calledMetrics = sourceMetrics.filter((metric) => metric.called);
      const distinctBatches = new Set(
        calledMetrics.map((metric) => (metric.batch && metric.batch > 0 ? metric.batch : 1)),
      ).size;
      metricsCtx.extra.upstreamBatches = distinctBatches;
      metricsCtx.extra.upstreamRaw = scheduled.outcomes.reduce((sum, outcome) => sum + outcome.rawCount, 0);
      metricsCtx.extra.upstreamMs = calledMetrics.length
        ? Math.max(
            0,
            Math.max(...calledMetrics.map((metric) => metric.endedAtMs ?? 0)) -
              Math.min(...calledMetrics.map((metric) => metric.startedAtMs ?? 0)),
          )
        : 0;
      metricsCtx.extra.upstreamWaitMs = metricsCtx.extra.upstreamMs;
      metricsCtx.extra.filterMs = cleanDuration;

      const successful = scheduled.outcomes.filter((outcome) => outcome.ok);
      const failed = scheduled.outcomes.filter((outcome) => !outcome.ok);
      const skippedRelevant = sourceMetrics.filter(
        (metric) =>
          !metric.called &&
          metric.status === "skipped" &&
          ["missing_credentials", "unavailable", "rate_limited", "quota_exhausted", "no_free_engine"].includes(
            metric.skipReason ?? "",
          ) &&
          sourceGroupOf(catalog, metric.sourceId) !== "gateway.reverse_image",
      );
      const timedOutUncalled = sourceMetrics.filter(
        (metric) => !metric.called && metric.status === "timeout" && metric.skipReason !== "not_triggered",
      );
      const usable = scheduled.usable;
      const searxngOutcome = scheduled.outcomes.find(
        (outcome) => catalog.byId.get(outcome.sourceId)?.isSearxng || outcome.sourceId === "searxng",
      );
      const reverseOutcomes = scheduled.outcomes.filter((outcome) => isReverseOutcome(catalog, outcome));

      const reverseNotes: string[] = [];
      if (reverseImage && localImage) {
        if (!search.reverse_image.publish.enabled) {
          reverseNotes.push(
            "反向图搜：publish 未启用，本地图只走直传的附加源 —— tineye 需要公网可达的图片 URL，未参与。",
          );
        } else if (publish && !publish.ok) {
          reverseNotes.push(
            `反向图搜：图床发布失败（${publish.error.kind}），tineye 未参与 —— ${publish.error.message}`,
          );
        } else if (publish?.ok) {
          reverseNotes.push(
            `反向图搜：本地图已发布到公网图床（${publish.url}，公网可见、到期由对方删除）。`,
          );
        }
      } else if (reverseImage && !imageUrl && !fileRef) {
        reverseNotes.push(
          "反向图搜：query 里没有图片 URL（http/https），且未提供 image_path，已跳过图源；searxng 也只在 query 含图片 URL 时触发 tineye。",
        );
      }
      for (const outcome of reverseOutcomes) {
        const name = sourceNameOf(catalog, outcome.sourceId);
        if (!outcome.ok) {
          reverseNotes.push(`反向图搜：网关侧图源 ${name} 不可用（${outcome.error!.kind}）——${outcome.error!.message}`);
          continue;
        }
        if (outcome.cleaned.results.length === 0) {
          reverseNotes.push(`反向图搜：网关侧图源 ${name} 无匹配。`);
        }
      }
      const unavailableUpstreamNotes: string[] = [];
      for (const source of catalog.sources) {
        if (source.group !== "gateway.upstream") continue;
        if (!source.enabled || source.available) continue;
        const candidate = plan.candidates.find((item) => item.sourceId === source.id);
        if (
          !candidate ||
          (candidate.skipReason !== "missing_credentials" && candidate.skipReason !== "unavailable")
        ) {
          continue;
        }
        unavailableUpstreamNotes.push(
          `${source.displayName} 上游已启用但不可用（未配置 API key）；已跳过。`,
        );
      }

      if (scheduled.canceled) return canceledOutcome("cancelled");
      if (scheduled.timedOut && !usable) return canceledOutcome("budget");

      const primaryFailedWithoutResults = Boolean(searxngOutcome && !searxngOutcome.ok) && !usable;
      if (successful.length === 0 || primaryFailedWithoutResults) {
        const searxngFailure = searxngOutcome && !searxngOutcome.ok ? searxngOutcome : undefined;
        const authFailed =
          failed.some((outcome) => outcome.error?.kind === "auth") ||
          (failed.length === 0 &&
            timedOutUncalled.length === 0 &&
            skippedRelevant.length > 0 &&
            skippedRelevant.every((metric) => metric.skipReason === "missing_credentials"));
        const allTimeout =
          (failed.length > 0 && failed.every((outcome) => outcome.error?.kind === "timeout")) ||
          (failed.length === 0 && timedOutUncalled.length > 0);
        const code = authFailed
          ? ErrorCodes.SEARCH_AUTH_REQUIRED
          : searxngFailure
            ? errorCodeForKind(searxngFailure.error?.kind ?? "network")
            : allTimeout
              ? ErrorCodes.SEARCH_TIMEOUT
              : ErrorCodes.SEARCH_UPSTREAM;
        const reasons: string[] = [];
        for (const outcome of successful) {
          if (outcome.cleaned.results.length === 0) reasons.push(`${outcome.displayName}：无结果`);
        }
        for (const outcome of failed) {
          const err = outcome.error!;
          const wait =
            err.retryAfterMs !== undefined
              ? `，建议约 ${Math.max(1, Math.ceil(err.retryAfterMs / 1000))}s 后重试`
              : "";
          const hint =
            err.kind === "auth" && catalog.byId.get(outcome.sourceId)?.authHint
              ? ` 处理：${catalog.byId.get(outcome.sourceId)?.authHint}`
              : "";
          reasons.push(
            `${outcome.displayName}（${err.kind}${err.status ? ` ${err.status}` : ""}${wait}）：${err.message}${hint}`,
          );
        }
        const allSkipped = sourceMetrics.filter(
          (metric) => !metric.called && metric.status === "skipped" && metric.skipReason !== "not_triggered",
        );
        for (const metric of allSkipped) {
          const source = catalog.byId.get(metric.sourceId);
          const label = source?.displayName ?? metric.sourceId;
          reasons.push(`${label}：${skipReasonText(metric.skipReason)}（已跳过）`);
        }
        for (const metric of timedOutUncalled) {
          const source = catalog.byId.get(metric.sourceId);
          const label = source?.displayName ?? metric.sourceId;
          reasons.push(`${label}：${skipReasonText(metric.skipReason)}（已跳过）`);
        }
        if (reasons.length === 0) reasons.push("没有可用的搜索源");
        const noScheduledSource =
          failed.length === 0 && calledMetrics.length === 0 && timedOutUncalled.length === 0;
        metricsCtx.extra.outcome = noScheduledSource ? "no_source" : outcomeForCode(code);
        metricsCtx.extra.errorCode = code;
        metricsCtx.extra.incomplete = true;
        metricsCtx.extra.finalCount = 0;
        metricsCtx.extra.resultSources = [];
        const errorNotes = [...reverseNotes, ...unavailableUpstreamNotes];
        const errText = `搜索失败：${reasons.join("；")}\n\n请稍后重试，或更换关键词。`;
        const noteText = errorNotes.length > 0 ? `\n\n${errorNotes.map((note) => `> ${note}`).join("\n>\n")}` : "";
        const skippedNoteText =
          skippedRelevant.length > 0
            ? `\n\n${skippedRelevant
                .map((metric) => `> ${catalog.byId.get(metric.sourceId)?.displayName ?? metric.sourceId} 未参与本次搜索（${metric.skipReason}）。`)
                .join("\n>\n")}`
            : "";
        return { ok: false, code, text: withCode(code, `${errText}${noteText}${skippedNoteText}`) };
      }

      // ---- 结果融合：统一按“清洗后非空源”决定单/多源处理 ----
      const tLocal = performance.now();
      const nonEmptySuccessful = successful.filter((outcome) => outcome.cleaned.results.length > 0);
      let cleaned: CleanedResult[];
      if (nonEmptySuccessful.length === 0) {
        cleaned = [];
      } else if (reverseImage || nonEmptySuccessful.length === 1) {
        // 反图保留匹配分；只有一个贡献源时也不做跨源名次归一化。
        cleaned = nonEmptySuccessful.length === 1 ? nonEmptySuccessful[0]!.cleaned.results.slice()
          : mergeCleanedResults(nonEmptySuccessful.map((outcome) => outcome.cleaned.results));
        if (rerank.enabled) cleaned = sortByWeightedScore(cleaned, rerank.engine_boost);
      } else {
        const lists = nonEmptySuccessful.map((outcome) => rankNormalize(outcome.cleaned.results));
        cleaned = sortByWeightedScore(mergeCleanedResults(lists), rerank.engine_boost);
      }
      const blockedCount = successful.reduce((sum, outcome) => sum + outcome.cleaned.blockedCount, 0);
      const rawCount = successful.reduce((sum, outcome) => sum + outcome.rawCount, 0);
      const engineCounts: Record<string, number> = Object.create(null);
      const contribution = new Map(calledMetrics.map((metric) => {
        metric.independentContribution = 0;
        metric.sharedCandidates = 0;
        return [metric.sourceId, metric] as const;
      }));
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
      const latencyMs = Math.max(0, ...successful.map((outcome) => outcome.latencyMs));
      const fusionMs = performance.now() - tLocal;
      const localMs = cleanDuration + fusionMs;
      metricsCtx.extra.localMs = localMs;
      metricsCtx.extra.fusionMs = fusionMs;
      metricsCtx.extra.filterMs = cleanDuration;
      metricsCtx.extra.engineCounts = engineCounts;

      const display: SearchDisplay = {
        answers: successful.flatMap((s) => s.display?.answers ?? []),
        corrections: successful.flatMap((s) => s.display?.corrections ?? []),
        suggestions: successful.flatMap((s) => s.display?.suggestions ?? []),
        infoboxes: successful.flatMap((s) => s.display?.infoboxes ?? []),
      };

      let ranked: CleanedResult[];
      let semanticTimings: SemanticTimings | null = null;
      let degraded = false;
      let semanticStatus: NonNullable<SearchMetrics["semanticStatus"]>;
      let candidateCount = cleaned.length;
      const tMerge = performance.now();
      if (skipSemantic || cleaned.length === 0 || budget.exhausted) {
        ranked = imageQuery ? selectImageResults(cleaned, limit, diversity) : cleaned.slice(0, limit);
        semanticStatus = "disabled";
      } else {
        try {
          const merged = await raceWithAbort(mergeAndRank(query, cleaned, limit, {
            provider,
            diversity,
            authority,
            queryEmbed,
            signal: budget.signal,
          }), budget.signal);
          ranked = merged.results;
          semanticStatus = merged.degraded ? "degraded" : "ok";
          semanticTimings = merged.timings ?? null;
          degraded = merged.degraded;
          candidateCount = merged.total;
        } catch (err) {
          if (budget.canceled) return canceledOutcome("cancelled");
          logger.warn(`语义重排失败，保留本次融合顺序: ${String(err)}`);
          ranked = cleaned.slice(0, limit);
          degraded = true;
          semanticStatus = "failed";
        }
      }
      const mergeMs = performance.now() - tMerge;
      metricsCtx.extra.mergeMs = mergeMs;
      metricsCtx.extra.semanticMs = mergeMs;
      metricsCtx.extra.semantic = semanticTimings;
      metricsCtx.extra.semanticStatus = semanticStatus;
      metricsCtx.extra.degraded = degraded;

      if (metricsCtx.single) {
        metricsCtx.singleResultCount = ranked.length;
        return { ok: true, text: "" };
      }

      const notes: string[] = [];
      // 部分源失败仍交付当次其余结果，附上失败原因。
      for (const outcome of failed) {
        if (isReverseOutcome(catalog, outcome)) continue;
        const source = catalog.byId.get(outcome.sourceId);
        if (isUpstreamOutcome(catalog, outcome)) {
          const err = outcome.error!;
          const hint = err.kind === "auth" && source?.authHint ? ` 处理：${source.authHint}` : "";
          notes.push(
            `${outcome.displayName} 上游不可用（${err.kind}）——${err.message}；以下结果不含 ${outcome.displayName}。${hint}`,
          );
          continue;
        }
        const err = outcome.error!;
        const hint = err.kind === "auth" && source?.authHint ? ` 处理：${source.authHint}` : "";
        const wait =
          err.retryAfterMs !== undefined
            ? `（建议约 ${Math.max(1, Math.ceil(err.retryAfterMs / 1000))}s 后重试）`
            : "";
        notes.push(
          `${outcome.displayName} 搜索失败（${err.kind}${err.status ? ` ${err.status}` : ""}${wait}）——${err.message}；以下结果不含 ${outcome.displayName}。${hint}`,
        );
      }
      for (const metric of skippedRelevant) {
        const source = catalog.byId.get(metric.sourceId);
        if (
          source?.group === "gateway.upstream" &&
          (metric.skipReason === "missing_credentials" || metric.skipReason === "unavailable")
        ) {
          continue;
        }
        const label = source?.displayName ?? metric.sourceId;
        const reasonText = skipReasonText(metric.skipReason);
        notes.push(`${label} 未参与本次搜索（${reasonText}）；以下结果不含 ${label}。`);
      }
      for (const metric of timedOutUncalled) {
        const source = catalog.byId.get(metric.sourceId);
        const label = source?.displayName ?? metric.sourceId;
        notes.push(
          `${label} 未参与本次搜索（${skipReasonText(metric.skipReason)}）；以下结果不含 ${label}。`,
        );
      }
      if (searxngOutcome && !searxngOutcome.ok) {
        const upstreamProvided = successful.some(
          (outcome) => isUpstreamOutcome(catalog, outcome) && outcome.cleaned.results.length > 0,
        );
        const reverseProvided = successful.some(
          (outcome) => isReverseOutcome(catalog, outcome) && outcome.cleaned.results.length > 0,
        );
        if (upstreamProvided) {
          notes.push("searxng 未返回结果，以下结果来自通用上游。");
        } else if (reverseProvided) {
          notes.push("searxng 未返回结果，以下仅来自网关侧图源。");
        }
      }
      if (budget.canceled) return canceledOutcome("cancelled");
      if (budget.timedOut) notes.push("请求预算已耗尽，结果可能不完整。");
      notes.push(...unavailableUpstreamNotes);
      notes.push(...reverseNotes);

      const hotCandidate = plan.candidates.find((candidate) => {
        const source = catalog.byId.get(candidate.sourceId);
        return source?.capabilities.some(
          (cap) => categories.includes(cap.category) && cap.requiresQuery === false,
        );
      });
      const displayQuery = localImage
        ? `本地图片 ${localImage.filename}`
        : effParams.query.trim().length === 0 && hotCandidate
          ? `${hotCandidate.displayName}热搜`
          : effParams.query;
      metricsCtx.extra.query = displayQuery;

      // 未声明类别提示：仅在本次确实调用 SearXNG 且 /config 可确认时追加；纯原生请求不触发探测。
      let confirmedCategoryNote: string | undefined;
      const searxngCalled = Boolean(searxngOutcome && searxngOutcome.metric.called);
      if (searxngCalled && searxngConfigSnapshot && parsed.tokens.length > 0) {
        const gatewayCategories = new Set([normalizeCategory(reverseCategory)]);
        for (const entry of catalog.categories) {
          if (entry.sources.some((sourceId) => !catalog.byId.get(sourceId)?.isSearxng)) {
            gatewayCategories.add(entry.name);
          }
        }
        const noteCategories = parsed.tokens
          .map((token) => (token.sourceId ? token.raw.slice(token.sourceId.length + 1) : token.raw))
          .join(",");
        confirmedCategoryNote = unknownCategoryNote(
          { ...effParams, categories: noteCategories }, searxngConfigSnapshot, gatewayCategories,
        );
      }
      const tRender = performance.now();
      const rendered = renderSearchMarkdown({
        query: displayQuery,
        display,
        maxResultChars: search.max_result_chars,
        results: ranked,
        latencyMs,
        skipped: blockedCount > 0 ? blockedCount : undefined,
        cappedAt: requested > limit ? limit : undefined,
        availableCount: candidateCount,
      });
      let text =
        notes.length > 0 ? `${rendered}\n\n${notes.map((note) => `> ${note}`).join("\n>\n")}` : rendered;
      const filterNote = ranked.length === 0 ? zeroResultFilterNote(effParams) : undefined;
      if (filterNote) text = `${text}\n\n${filterNote}`;
      if (confirmedCategoryNote) text = `${text}\n\n${confirmedCategoryNote}`;
      const renderMs = performance.now() - tRender;
      metricsCtx.extra.renderMs = renderMs;

      const incomplete =
        failed.length > 0 || skippedRelevant.length > 0 || timedOutUncalled.length > 0 || budget.timedOut;
      const resultSources = [...new Set(ranked.flatMap((item) => item.origins.map((o) => o.sourceId)))].sort();
      const allFiltered =
        ranked.length === 0 &&
        successful.length > 0 &&
        successful.every((outcome) => outcome.cleaned.results.length === 0) &&
        successful.some((outcome) => outcome.rawCount > 0);
      metricsCtx.extra.finalCount = ranked.length;
      metricsCtx.extra.resultSources = resultSources;
      metricsCtx.extra.incomplete = incomplete;
      metricsCtx.extra.outcome = ranked.length > 0
        ? "success"
        : allFiltered
          ? "filtered_empty"
          : incomplete
            ? "partial_empty"
            : "empty";
      metricsCtx.extra.errorCode = undefined;
      logger.debug(
        `search done (unified): "${displayQuery}" (${ranked.length}/${rawCount} results, ${blockedCount} blocked)`,
      );
      return { ok: true, text, results: ranked };
    } finally {
      release?.();
    }
  }

  function requestContext(params: SearchParams): RequestMetricContext {
    return {
      requestId: randomUUID(),
      tStart: performance.now(),
      params,
      extra: {},
    };
  }

  async function runRequest(metricsCtx: RequestMetricContext): Promise<SearchOutcome> {
    const { params } = metricsCtx;
    const budget = new RequestBudget(params.timeoutMs ?? search.request_timeout_ms, params.signal);
    let outcome: SearchOutcome;
    try {
      outcome = await runUnifiedSearch(params, metricsCtx, budget);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(`搜索执行异常: ${message}`);
      outcome = {
        ok: false,
        code: ErrorCodes.SEARCH_UPSTREAM,
        text: withCode(
          ErrorCodes.SEARCH_UPSTREAM,
          `搜索失败（exception）：${message}\n\n请稍后重试，或更换关键词。`,
        ),
      };
      metricsCtx.extra.outcome = "exception";
    } finally {
      budget.dispose();
    }
    if (!metricsCtx.single) emitMetricsSafe(metricsCtx, outcome);
    return outcome;
  }

  return {
    search: (params) => runRequest(requestContext(params)),
    async single({ sourceId, ...params }) {
      const ctx = requestContext(params);
      const normalizedId = typeof sourceId === "string" ? sourceId.trim() : "";
      ctx.single = { sourceId: normalizedId, role: "explicit", planned: true, called: false, status: "skipped" };
      const { ok, code, text } = await runRequest(ctx);
      const metric = ctx.single;
      if (!ok && !metric.error) {
        const kind = ctx.extra.outcome === "cancelled" ? "cancelled" : code === ErrorCodes.SEARCH_INVALID ? "invalid"
          : code === ErrorCodes.SEARCH_TIMEOUT ? "timeout" : metric.skipReason ?? "network";
        metric.error = { kind, message: text, source: metric.sourceId };
        metric.skipReason ??= kind;
        if (kind === "cancelled" || kind === "timeout") metric.status = kind;
      }
      const semanticStatus = ctx.extra.semanticStatus;
      return {
        ok,
        code,
        metric,
        ...(ctx.singleResultCount !== undefined ? { finalCount: ctx.singleResultCount } : {}),
        ...(semanticStatus !== undefined ? { semanticStatus } : {}),
        ...(ctx.extra.degraded !== undefined ? { degraded: ctx.extra.degraded } : {}),
      };
    },
  };
}
