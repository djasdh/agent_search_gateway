import { randomUUID } from "node:crypto";
import { startTimeout } from "../utils/timeout.js";
import type { RerankSettings, SearchSettings, SearxngSettings } from "../settings/index.js";
import type { DomainFilter } from "../filter/domain-filter.js";
import { isBlocked } from "../filter/domain-filter.js";
import { readFileSync } from "node:fs";
import type { Logger } from "../logger.js";
import { ErrorCodes, withCode } from "../utils/errors.js";
import { Semaphore } from "../utils/semaphore.js";
import { StringCache } from "./cache.js";
import { cleanResults, normalizeUrlKey, resultEngines, type CleanResult, type CleanedResult } from "./clean.js";
import type { EmbeddingProvider } from "./embedding/provider.js";
import { mmrSelect, registeredDomainOfUrl } from "./embedding/diversity.js";
import { mergeAndRank, type SemanticTimings } from "./embedding/semantic.js";
import type { CorpusStore } from "./embedding/store.js";
import type { EmbedResult } from "./embedding/types.js";
import { mergeCleanedResults, rankNormalize, sortByWeightedScore } from "./fusion.js";
import { loadLocalImage, publishImage, type LocalImage, type PublishResult } from "./image-publish.js";
import { renderResults, renderSearchMarkdown } from "./render.js";
import { extractImageUrl } from "./reverse-image.js";
import type { ImageInput, SourceCall } from "./sources.js";
import {
  searchSearxng,
  type SearchCallError,
  type SearxngResult,
  type SearxngResponse,
} from "./searxng.js";
import { providersForGroup } from "../engines/registry.js";
import {
  buildSourceCatalog,
  lookupSource,
  sourceSupportsCategories,
  withLegacySearxngSources,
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
  EngineProvider,
  EngineProviderContext,
  GatewaySearchError,
  GatewaySearchResult,
} from "../engines/provider.js";

/** 兼容旧导入路径：SearchMetrics 等类型继续从 service 导出。 */
export type {
  CriticalPathMetric,
  RoutePlanMetric,
  SourceExecutionMetric,
  SourceMetricStatus,
} from "./metrics.js";

export interface SearchParams {
  query: string;
  language?: string;
  safeSearch?: string;
  categories?: string;
  engines?: string;
  fanout?: number;
  minScore?: number;
  numResults?: number;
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
  cacheHit?: boolean;
}

/**
 * 上游失败类型 → 对外错误码。
 * `auth` 是不可恢复的（需要用户登录），不能混进 `SEARCH_UPSTREAM`（语义是“稍后重试”）。
 */
function errorCodeForKind(
  kind: GatewaySearchError["kind"] | SearchCallError["kind"],
): NonNullable<SearchOutcome["code"]> {
  switch (kind) {
    case "timeout":
      return ErrorCodes.SEARCH_TIMEOUT;
    case "auth":
      return ErrorCodes.SEARCH_AUTH_REQUIRED;
    case "invalid":
    case "invalid_json":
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
}

/**
 * 广告过滤器来源：固定值（单测/独立使用），或每次搜索时现取。
 * 进程级共享时用 getter，adlist 刷新后所有会话的 searchService 都能看到新过滤器，
 * 不必重建服务（重建会连带清空缓存和并发闸门）。
 */
export type DomainFilterSource = DomainFilter | (() => DomainFilter);

/** 配额台账里的单引擎条目（由 searxng 的 quota 插件写入）。 */
export interface QuotaEntry {
  type: "daily" | "monthly" | "once";
  window: string;
  limit: number;
  used: number;
}

/** 引擎名 → 台账条目。 */
export type QuotaLedger = Record<string, QuotaEntry>;

/** searxng /config 的 enabled 引擎集合缓存时长。 */
const ENABLED_ENGINES_TTL_MS = 60_000;

/** 配额台账读取缓存时长；较短以便快速感知插件侧的计数变化。 */
const QUOTA_LEDGER_TTL_MS = 10_000;

/** 解析逗号分隔的 engines / categories（保留原始大小写；比较时再逐项小写）。 */
function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * 网关自管类别（小写）：反向图搜类别（来自配置，不写死）+ 已注册 `gateway.search`
 * provider 通过 `routing()` 声明的类别。
 */
function collectGatewayCategories(
  search: SearchSettings,
  ctx: EngineProviderContext,
  logger: Logger,
): Set<string> {
  const cats = new Set<string>();
  const reverseCategory = (search.reverse_image.category ?? "").trim().toLowerCase();
  if (reverseCategory) cats.add(reverseCategory);
  for (const p of providersForGroup("gateway.search")) {
    try {
      for (const c of p.routing(ctx)) {
        const raw = c.trim().toLowerCase();
        const name = raw.startsWith("category:") ? raw.slice("category:".length) : raw;
        if (name) cats.add(name);
      }
    } catch (err) {
      logger.debug(`gateway.search provider ${p.id} routing failed: ${String(err)}`);
    }
  }
  return cats;
}

/** 可用引擎示例（按 /config 顺序取前 5 个，避免提示过长）。 */
function availableEngineSample(engines: Set<string>): string {
  return [...engines].slice(0, 5).join(", ");
}

/** 校验并规整台账 JSON；结构非法时返回 undefined（调用方优雅降级）。 */
export function parseQuotaLedger(raw: unknown): QuotaLedger | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const engines = (raw as { engines?: unknown }).engines;
  if (!engines || typeof engines !== "object") return undefined;
  const out: QuotaLedger = {};
  for (const [name, value] of Object.entries(engines as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const e = value as Record<string, unknown>;
    if (e.type !== "daily" && e.type !== "monthly" && e.type !== "once") continue;
    const limit = Number(e.limit);
    const used = Number(e.used);
    if (!Number.isFinite(limit) || !Number.isFinite(used)) continue;
    out[name] = { type: e.type, window: typeof e.window === "string" ? e.window : "", limit, used };
  }
  return out;
}

/** 台账判定引擎是否已耗尽。 */
function isExhausted(entry: QuotaEntry | undefined): boolean {
  return !!entry && entry.limit > 0 && entry.used >= entry.limit;
}

/** 请求类别是否含 `general` 以外的类别（ADR-0008 兼容语义）。 */
export function hasNonGeneralCategory(categories: string | undefined): boolean {
  return (categories ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.length > 0)
    .some((c) => c !== "general");
}

/** 请求是否只要图片（显式 `images` 类别；非 general 类别即「只要这一类」）。 */
export function isImageQuery(categories: string | undefined, extra: string[] = []): boolean {
  const want = new Set(["images", ...extra.map((c) => c.trim().toLowerCase()).filter((c) => c.length > 0)]);
  return (categories ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .some((c) => want.has(c));
}

/** 请求类别里是否出现指定类别名（大小写不敏感，按逗号分隔）。 */
export { hasCategory } from "./category.js";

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
  return mmrSelect(
    results.map((item) => ({ score: item.score ?? 0, item })),
    limit,
    { mmrLambda: diversity.mmrLambda, maxPerDomain: diversity.maxPerDomain },
    (c) => registeredDomainOfUrl(c.item.url),
  ).map((c) => c.item);
}

/**
 * 类别感知的 searxng 超时（D18）：按请求类别顺序取第一个命中
 * `search.category_timeout_ms` 的值；未命中 → `searxngTimeoutMs`。
 */
export function resolveSearxngTimeout(
  params: SearchParams,
  deps: { search: SearchSettings; searxng: SearxngSettings },
): number {
  const cats = (params.categories ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  for (const c of cats) {
    const t = deps.search.category_timeout_ms?.[c];
    if (t !== undefined) return t;
  }
  return deps.searxng.timeout_ms;
}

/** 语义层可选依赖；缺省即关闭（行为与旧版一致）。 */
export interface SearchDeps {
  embeddingProvider?: EmbeddingProvider | null;
  corpus?: CorpusStore | null;
  recallK?: number;
  /** 结构化耗时打点回调；缺省时仅落一条 debug 日志。 */
  metricsSink?: (metrics: SearchMetrics) => void;
}

/** 单次搜索的分阶段耗时（ms），供瓶颈定位。 */
export interface SearchMetrics {
  query: string;
  cacheHit: boolean;
  totalMs: number;
  preMs: number;
  queueMs?: number;
  batchTimings?: Array<{ engines: string; ms: number; results: number; error?: string }>;
  generalWaitMs?: number;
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
  reverseImage?: {
    sources: Array<{ name: string; ok: boolean; results: number; ms: number; error?: string }>;
    ms: number;
    published?: boolean;
    publishMs?: number;
  };
  generalUpstreams?: Array<{
    id: string;
    ok: boolean;
    results: number;
    ms: number;
    error?: string;
  }>;

  // ---- 请求级/源级观测（T-02 / T-03 / T-04）----
  requestId?: string;
  category?: string;
  categories?: string[];
  cacheStatus?: "hit" | "miss" | "disabled";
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
    | "local_only"
    | "cache_hit"
    | "invalid"
    | "auth_required"
    | "timeout"
    | "upstream_error"
    | "cancelled"
    | "exception"
    | "no_source";
  errorCode?: string;
  incomplete?: boolean;
  localOnly?: boolean;
  sourceMetrics?: SourceExecutionMetric[];
  routePlan?: RoutePlanMetric;
  criticalPath?: CriticalPathMetric;
}

/** 缓存文本同时保存终态观测所需的摘要字段（T-02）。 */
interface SearchCacheMeta {
  finalCount: number;
  resultSources: string[];
  localOnly: boolean;
}

/** 构造稳定缓存键（搜索参数 + 选中路由计划 + 语料命名空间）。 */
function cacheKey(params: SearchParams, planSignature: string, semanticTag = "", upstreamTag = ""): string {
  return JSON.stringify([
    params.query,
    params.language ?? "",
    params.safeSearch ?? "",
    params.categories ?? "",
    params.engines ?? "",
    params.fanout ?? "",
    [planSignature],
    params.minScore ?? "",
    params.numResults ?? "",
    semanticTag,
    upstreamTag,
  ]);
}

/** 加载 searxng `/config`（已启用引擎 + 类别声明），短期缓存避免重复打网络。 */
function createSearxngConfigLoader(searxngUrl: string, logger: Logger) {
  let cached: { at: number; config: SearxngConfigSnapshot | undefined } | undefined;
  return async (): Promise<SearxngConfigSnapshot | undefined> => {
    const now = Date.now();
    if (cached && now - cached.at < ENABLED_ENGINES_TTL_MS) return cached.config;
    const timeout = startTimeout(3000);
    try {
      const res = await fetch(`${searxngUrl}/config`, { signal: timeout.signal });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status}`);
      }
      const text = await res.text();
      const data = JSON.parse(text) as {
        engines?: Array<{ name?: string; enabled?: boolean }>;
        categories?: unknown;
      };
      const engines = new Set<string>();
      for (const e of data.engines ?? []) {
        if (e.name && e.enabled) engines.add(e.name);
      }
      const categories = new Set<string>();
      if (Array.isArray(data.categories)) {
        for (const c of data.categories) {
          if (typeof c === "string" && c.length > 0) categories.add(c);
        }
      }
      const config: SearxngConfigSnapshot = { engines, categories };
      cached = { at: now, config };
      return config;
    } catch (err) {
      logger.debug(`enabled engines fetch failed: ${String(err)}`);
      cached = { at: now, config: undefined };
      return undefined;
    } finally {
      timeout.dispose();
    }
  };
}

/** 加载 searxng 插件写入的配额台账（JSON 文件）。 */
function createQuotaLoader(search: SearchSettings, logger: Logger) {
  let cached: { at: number; ledger: QuotaLedger | undefined } | undefined;
  return async (): Promise<QuotaLedger | undefined> => {
    if (!search.quota_enabled || !search.quota_ledger_path) return undefined;
    const now = Date.now();
    if (cached && now - cached.at < QUOTA_LEDGER_TTL_MS) return cached.ledger;
    try {
      const raw = JSON.parse(readFileSync(search.quota_ledger_path, "utf-8"));
      const ledger = parseQuotaLedger(raw);
      cached = { at: now, ledger };
      return ledger;
    } catch (err) {
      logger.debug(`quota ledger read failed: ${String(err)}`);
      cached = { at: now, ledger: undefined };
      return undefined;
    }
  };
}

/** searxng `/config` 里与参数校验相关的部分。 */
export interface SearxngConfigSnapshot {
  engines: Set<string>;
  categories: Set<string>;
}

/** 校验显式 `engines` 是否可用（复用 `/config` 快照，不额外发请求）。 */
export function validateExplicitFilters(
  params: SearchParams,
  config: SearxngConfigSnapshot | undefined,
): SearchOutcome | undefined {
  if (!config) return undefined;
  const engines = splitList(params.engines);
  if (engines.length > 0 && config.engines.size > 0) {
    if (!engines.some((e) => config.engines.has(e))) {
      return {
        ok: false,
        code: ErrorCodes.SEARCH_INVALID,
        text: withCode(
          ErrorCodes.SEARCH_INVALID,
          `指定引擎不可用：${engines.join(", ")}。当前可用：${availableEngineSample(config.engines)}`,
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
  saucenao_api_key: string;
  deepseek_api_key: string;
  exa_api_key?: string;
  tavily_api_key?: string;
  firecrawl_api_key?: string;
  zhihu_api_key?: string;
  secrets?: Record<string, unknown>;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 显式切片字段非空时优先（旧调用兼容），否则回退到完整 secrets 中对应键。 */
function preferSecret(explicit: string | undefined, nested: unknown): string {
  if (typeof explicit === "string" && explicit.trim().length > 0) return explicit;
  return typeof nested === "string" ? nested : (explicit ?? "");
}

export function createSearchService(
  deps: SearchSettingsDeps,
  domainFilter: DomainFilterSource,
  logger: Logger,
  searchDeps: SearchDeps = {},
): SearchService {
  const { search, rerank, searxng, saucenao_api_key, deepseek_api_key } = deps;
  const rawFullSecrets =
    deps.secrets && typeof deps.secrets === "object" ? deps.secrets : {};
  const rawSecretSearch = recordOf(rawFullSecrets.search);
  const rawReverseImage = recordOf(rawSecretSearch.reverse_image);
  const rawSaucenao = recordOf(rawReverseImage.saucenao);
  const rawDeepseek = recordOf(rawSecretSearch.deepseek);
  const rawExa = recordOf(rawSecretSearch.exa);
  const rawTavily = recordOf(rawSecretSearch.tavily);
  const rawFirecrawl = recordOf(rawSecretSearch.firecrawl);
  const rawZhihu = recordOf(rawSecretSearch.zhihu);
  const providerCtx: EngineProviderContext = {
    config: { search: search as unknown },
    secrets: {
      ...rawFullSecrets,
      search: {
        ...rawSecretSearch,
        reverse_image: {
          ...rawReverseImage,
          saucenao: {
            ...rawSaucenao,
            api_key: preferSecret(saucenao_api_key, rawSaucenao.api_key),
          },
        },
        deepseek: {
          ...rawDeepseek,
          api_key: preferSecret(deepseek_api_key, rawDeepseek.api_key),
        },
        exa: { ...rawExa, api_key: preferSecret(deps.exa_api_key, rawExa.api_key) },
        tavily: { ...rawTavily, api_key: preferSecret(deps.tavily_api_key, rawTavily.api_key) },
        firecrawl: {
          ...rawFirecrawl,
          api_key: preferSecret(deps.firecrawl_api_key, rawFirecrawl.api_key),
        },
        zhihu: { ...rawZhihu, api_key: preferSecret(deps.zhihu_api_key, rawZhihu.api_key) },
      },
    },
    logger,
  };
  const cache = new StringCache(search.cache_max_entries, search.cache_ttl_ms);
  const sem = new Semaphore(search.max_concurrent);
  const resolveDomainFilter = typeof domainFilter === "function" ? domainFilter : () => domainFilter;
  const getSearxngConfig = createSearxngConfigLoader(searxng.url, logger);
  const getQuota = createQuotaLoader(search, logger);
  const provider = searchDeps.embeddingProvider ?? null;
  const corpus = searchDeps.corpus ?? null;
  const recallK = searchDeps.recallK ?? 10;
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
  const lastGoodPlanByCategory = new Map<string, RoutePlan>();
  const loggedCatalogWarnings = new Set<string>();
  const metricsSink = searchDeps.metricsSink;

  interface RequestMetricContext {
    requestId: string;
    tStart: number;
    params: SearchParams;
    extra: Partial<SearchMetrics>;
    emitted: boolean;
  }

  function emitMetricsSafe(ctx: RequestMetricContext, partial: Partial<SearchMetrics>): void {
    if (ctx.emitted) return;
    ctx.emitted = true;
    const totalMs = partial.totalMs ?? performance.now() - ctx.tStart;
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
      cacheHit: false,
      totalMs,
      preMs: 0,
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
      ...partial,
      ...extra,
      requestId: ctx.requestId,
      category,
      categories,
      cacheStatus: extra.cacheStatus ?? (partial.cacheHit ? "hit" : "miss"),
      resultLimit: extra.resultLimit ?? ctx.params.numResults ?? search.max_results,
      totalBudgetMs: extra.totalBudgetMs ?? ctx.params.timeoutMs ?? search.request_timeout_ms,
    };
    if (!base.outcome) {
      base.outcome = base.cacheHit
        ? "cache_hit"
        : base.localOnly
          ? "local_only"
          : base.upstreamRaw > 0
            ? "success"
            : "empty";
    }
    if (base.totalMs !== undefined) {
      const staged =
        (base.preMs ?? 0) + (base.upstreamMs ?? 0) + (base.localMs ?? 0) + (base.mergeMs ?? 0) + (base.renderMs ?? 0);
      if (partial.residualMs === undefined && extra.residualMs === undefined) {
        base.residualMs = Math.max(0, base.totalMs - staged);
      }
    }
    if (!base.criticalPath && base.sourceMetrics && base.sourceMetrics.length > 0) {
      const upstreamWait = extra.upstreamMs ?? base.upstreamMs ?? 0;
      const stages: Record<string, number> = {
        route: extra.routeMs ?? 0,
        global_queue: extra.queueMs ?? 0,
        upstream: upstreamWait,
        filter: extra.filterMs ?? 0,
        fusion: extra.fusionMs ?? 0,
        semantic: extra.semanticMs ?? base.mergeMs ?? 0,
        render: base.renderMs ?? 0,
      };
      base.criticalPath = computeCriticalPath(
        base.totalMs ?? 0,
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

  /** 将输入类别对应到配置的特殊默认并发（仅未配置类别策略、未启用原生源时的通用上游）。 */
  function effectiveRouting(
    catalog: SourceCatalog,
    categories: string[],
    parsed: ReturnType<typeof parseCategories>,
    explicit: { sourceIds: string[]; searxngEngines?: string[] } | undefined,
    params: SearchParams,
    reverseImage: boolean,
  ): SearchRoutingConfig | undefined {
    const configured = (search.routing ?? {}) as unknown as SearchRoutingConfig;
    const configuredCategories = configured.categories ?? {};
    const hasExplicit =
      (explicit?.sourceIds.length ?? 0) > 0 ||
      (explicit?.searxngEngines?.length ?? 0) > 0 ||
      parsed.sourceFilters.length > 0 ||
      splitList(params.engines).length > 0;
    if (
      reverseImage ||
      hasExplicit ||
      Object.keys(configuredCategories).length > 0 ||
      configured.searxng_role !== "fallback" ||
      configured.default_role !== "rotating"
    ) {
      return configured;
    }
    if (categories.length !== 1 || categories[0] !== "general") return configured;
    if (params.query.trim() === "") return configured;
    const enabledGatewaySearch = catalog.sources.some(
      (source) =>
        source.group === "gateway.search" &&
        source.enabled &&
        Boolean(source.provider?.runtime) &&
        sourceSupportsCategories(source, categories),
    );
    if (enabledGatewaySearch) return configured;
    const enabledUpstreams = catalog.sources.filter(
      (source) =>
        source.group === "gateway.upstream" &&
        source.enabled &&
        sourceSupportsCategories(source, categories),
    );
    if (enabledUpstreams.length === 0) return configured;
    return {
      ...configured,
      categories: {
        ...configuredCategories,
        [categories[0]!]: {
          mode: "auto",
          resident: ["searxng", ...enabledUpstreams.map((source) => source.id)],
          order: ["searxng", ...enabledUpstreams.map((source) => source.id)],
        },
      },
    };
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
  ): Promise<SearchOutcome> {
    const tStart = metricsCtx.tStart;
    const requested = params.numResults ?? search.max_results;
    const limit = Math.min(requested, search.max_results_cap);
    metricsCtx.extra.resultLimit = limit;
    metricsCtx.extra.totalBudgetMs = params.timeoutMs ?? search.request_timeout_ms;

    // 反向图搜输入校验（顺序与文案保持既有契约）：图来自 query 里的 URL 或 image_path，互斥。
    const reverseCategory = search.reverse_image.category;
    const reverseImage = Boolean(
      search.reverse_image.enabled && isReverseImageQuery(params.categories, reverseCategory),
    );
    const categoriesRaw = reverseImage
      ? canonicalizeCategories(params.categories, reverseCategory)
      : params.categories;
    const effParams: SearchParams =
      categoriesRaw === params.categories ? params : { ...params, categories: categoriesRaw };
    const imageQuery = isImageQuery(effParams.categories, reverseImage ? [reverseCategory] : []);
    const imageUrl = reverseImage ? extractImageUrl(effParams.query) : undefined;
    const imagePath = reverseImage ? effParams.imagePath : undefined;
    if (reverseImage && imageUrl && imagePath) {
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
    const reverseIntent = reverseImage || isReverseImageQuery(effParams.categories, reverseCategory);
    if (reverseIntent && !imagePath) {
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
      const loaded = await loadLocalImage(imagePath, search.reverse_image.local_max_bytes);
      if (!loaded.ok) {
        const errText = `反向图搜：本地图片不可用（${loaded.error.kind}）——${loaded.error.message}`;
        logger.debug(errText);
        return { ok: false, code: ErrorCodes.SEARCH_INVALID, text: withCode(ErrorCodes.SEARCH_INVALID, errText) };
      }
      localImage = loaded.image;
      logger.debug(`反向图搜：本地图片 ${localImage.filename} ${localImage.mime} ${localImage.size}B`);
    }

    // 生效源目录：统一纳入 gateway.search / gateway.upstream / gateway.reverse_image。
    const catalog = buildSourceCatalog(providerCtx, { reverseCategory });
    const legacyEngineRefs: string[] = [];
    for (const rawPolicy of Object.values(search.routing?.categories ?? {})) {
      const policy = rawPolicy as Record<string, unknown>;
      for (const key of ["resident", "rotating", "fallback", "exclude", "order"]) {
        for (const item of Array.isArray(policy[key]) ? policy[key] : []) {
          if (typeof item === "string" && item.startsWith("searxng:")) legacyEngineRefs.push(item);
        }
      }
    }
    withLegacySearxngSources(catalog, legacyEngineRefs);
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

    const parsed = parseCategories(effParams.categories, catalog.sources.map((source) => source.id));
    const categories = parsed.normalized.length > 0 ? parsed.normalized : ["general"];
    const category = categories[0]!;
    metricsCtx.extra.category = category;
    metricsCtx.extra.categories = categories;
    metricsCtx.extra.cacheStatus = search.cache_ttl_ms <= 0 ? "disabled" : "miss";

    // 显式 engines 解析：已注册网关源直连，其余作为 SearXNG 引擎名校验/透传。
    const rawEngineRefs = splitList(effParams.engines);
    const explicitSourceIds: string[] = [];
    const explicitSearxngEngines: string[] = [];
    for (const ref of rawEngineRefs) {
      const found = lookupSource(catalog, ref);
      if (found.ok && found.source.isSearxng && ref === "searxng") {
        explicitSourceIds.push(found.source.id);
      } else if (found.ok && !found.source.isSearxng) {
        if (found.source.id === ref || found.source.enabled) {
          explicitSourceIds.push(found.source.id);
        } else {
          explicitSearxngEngines.push(ref);
        }
      } else {
        explicitSearxngEngines.push(ref);
      }
    }
    const explicit =
      rawEngineRefs.length > 0
        ? {
            sourceIds: explicitSourceIds,
            ...(explicitSearxngEngines.length > 0 ? { searxngEngines: explicitSearxngEngines } : {}),
          }
        : undefined;

    // 反向图搜附加源取自生效目录（配置的 sources 顺序），与 SearXNG 同级进入调度计划。
    const reverseImageSources: string[] = [];
    if (reverseImage && (localImage || imageUrl)) {
      for (const name of search.reverse_image.sources ?? []) {
        const source = catalog.byId.get(`gateway.reverse_image:${name}`);
        if (source && !reverseImageSources.includes(source.id)) reverseImageSources.push(source.id);
      }
    }

    const tRoute = performance.now();
    let plan = buildRoutePlan({
      categories,
      query: effParams.query,
      catalog,
      routing: effectiveRouting(catalog, categories, parsed, explicit, effParams, reverseImage),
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
      const previous = lastGoodPlanByCategory.get(category);
      const routingOnly = plan.issues.every((issue) => issue.path.startsWith("search.routing"));
      if (previous && routingOnly) {
        logger.warn(`路由策略更新失败，沿用上次有效计划（${category}）：${formatRoutingIssues(plan.issues)}`);
        plan = previous;
        metricsCtx.extra.routePlan = toRoutePlanMetric(plan);
      } else {
        const text = withCode(
          ErrorCodes.SEARCH_INVALID,
          `搜索参数或路由无效：${formatRoutingIssues(plan.issues)}`,
        );
        metricsCtx.extra.outcome = "invalid";
        metricsCtx.extra.errorCode = ErrorCodes.SEARCH_INVALID;
        return { ok: false, code: ErrorCodes.SEARCH_INVALID, text };
      }
    }
    lastGoodPlanByCategory.set(category, plan);

    // 自有类别可声明无需关键词（如热榜）；其它类别保持关键词必填校验（C-02）。
    if (effParams.query.trim().length === 0) {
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

    // 显式 SearXNG 引擎沿用既有 /config 校验（仅在请求确实依赖 SearXNG 时探测，P-04）。
    let searxngConfigSnapshot: SearxngConfigSnapshot | undefined;
    if (explicit?.searxngEngines && explicit.searxngEngines.length > 0) {
      searxngConfigSnapshot = await getSearxngConfig();
      const invalidSearxng = validateExplicitFilters(
        { ...effParams, engines: explicit.searxngEngines.join(",") },
        searxngConfigSnapshot,
      );
      if (invalidSearxng) {
        const code = invalidSearxng.code;
        metricsCtx.extra.outcome = outcomeForCode(code);
        metricsCtx.extra.errorCode = code;
        return invalidSearxng;
      }
    }

    const cacheable = !effParams.imagePath;
    const cacheDisabled = search.cache_ttl_ms <= 0;
    metricsCtx.extra.cacheStatus = cacheDisabled ? "disabled" : "miss";
    const key = cacheKey(effParams, plan.signature, corpus?.namespace ?? "", "");
    const cached = cacheable ? cache.getEntry<SearchCacheMeta>(key) : undefined;
    if (cached !== undefined) {
      metricsCtx.extra.cacheStatus = "hit";
      metricsCtx.extra.outcome = "cache_hit";
      metricsCtx.extra.queueMs = 0;
      metricsCtx.extra.routeMs = 0;
      metricsCtx.extra.filterMs = 0;
      metricsCtx.extra.fusionMs = 0;
      metricsCtx.extra.semanticMs = 0;
      metricsCtx.extra.semanticStatus = "disabled";
      metricsCtx.extra.incomplete = false;
      metricsCtx.extra.finalCount = cached.meta?.finalCount ?? 0;
      metricsCtx.extra.resultSources = cached.meta ? [...cached.meta.resultSources] : [];
      metricsCtx.extra.localOnly = cached.meta?.localOnly ?? false;
      metricsCtx.extra.sourceMetrics = plan.candidates.map((candidate) => ({
        sourceId: candidate.sourceId,
        role: candidate.role === "explicit" ? "explicit" : candidate.role,
        batch: candidate.batch,
        planned: true,
        called: false,
        status: "not_triggered",
        skipReason: "cache_hit",
        selectedReason: candidate.reason,
      }));
      logger.debug(`search cache hit: "${params.query}"`);
      return { ok: true, text: cached.value, cacheHit: true };
    }

    const totalBudgetMs = params.timeoutMs ?? search.request_timeout_ms;
    const budget = new RequestBudget(totalBudgetMs, params.signal, Date.now());
    const canceledOutcome = (reason: "cancelled" | "budget"): SearchOutcome => {
      const code = ErrorCodes.SEARCH_TIMEOUT;
      metricsCtx.extra.outcome = reason === "cancelled" ? "cancelled" : "timeout";
      metricsCtx.extra.errorCode = code;
      metricsCtx.extra.incomplete = true;
      const message = reason === "cancelled" ? "请求已取消" : `请求预算耗尽（>${totalBudgetMs}ms）`;
      return {
        ok: false,
        code,
        text: withCode(code, `搜索失败（timeout）：${message}\n\n请稍后重试，或更换关键词。`),
      };
    };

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

      // 旧 SearXNG 配额台账的已耗尽状态映射到共享账户（P-06 / A-08，不重置/不重复累计）。
      const quotaLedger = await getQuota();
      if (quotaLedger) {
        const accounts = new Set<string>();
        const exhaustedAccounts = new Set<string>();
        for (const source of catalog.sources) {
          if (source.isSearxng) continue;
          accounts.add(source.account);
          const keys = [source.id, source.name, source.account, ...source.aliases];
          if (keys.some((key) => isExhausted(quotaLedger[key]))) {
            exhaustedAccounts.add(source.account);
          }
        }
        for (const account of accounts) {
          sourceState.syncLedgerQuotaExhausted(
            account,
            exhaustedAccounts.has(account),
            `配额台账显示 ${account} 额度已耗尽`,
          );
        }
      }

      // 图片类别 / 反向图搜 / 自有类别直连不走文本语料与向量；其余请求可与上游并发预取 query 向量。
      const ownedCategoryDirect = categories.some(
        (name) => catalog.categoryByName.get(name)?.kind === "owned",
      );
      const skipSemantic = imageQuery || ownedCategoryDirect;
      let queryEmbed: Promise<EmbedResult> | undefined;
      if (provider && corpus && !skipSemantic) {
        queryEmbed = provider.embed([params.query], "query");
        queryEmbed.catch(() => undefined);
      }

      // 本地图片公网发布（仅 image_path + publish.enabled）：只用于给 SearXNG tineye 一个公网 URL。
      let publish: PublishResult | undefined;
      let publishMs = 0;
      if (localImage && search.reverse_image.publish.enabled) {
        if (budget.canceled) return canceledOutcome("cancelled");
        if (budget.exhausted) return canceledOutcome("budget");
        const tPublish = performance.now();
        const publishTimeout = Math.max(
          1,
          Math.min(search.reverse_image.publish.timeout_ms, Math.max(1, Math.floor(budget.remainingMs()))),
        );
        publish = await publishImage(
          search.reverse_image.publish.endpoint,
          publishTimeout,
          localImage,
          budget.signal,
        );
        publishMs = performance.now() - tPublish;
        logger.debug(
          `反向图搜：图床发布 ${publish.ok ? "成功" : `失败(${publish.error.kind})`} (${Math.round(publishMs)}ms)`,
        );
        if (budget.canceled) return canceledOutcome("cancelled");
        if (budget.exhausted) return canceledOutcome("budget");
      }
      const upstreamQuery = localImage ? (publish?.ok ? publish.url : undefined) : effParams.query;
      const disableSearxng = reverseImage && localImage && upstreamQuery === undefined;
      if (disableSearxng) {
        logger.debug("反向图搜：本地图未获得公网 URL，跳过 searxng（tineye 不参与）");
      }
      const imageInput: ImageInput | undefined =
        reverseImage && localImage
          ? { kind: "bytes", bytes: localImage.bytes, filename: localImage.filename, mime: localImage.mime }
          : reverseImage && imageUrl
            ? { kind: "url", url: imageUrl }
            : undefined;

      let cleanDuration = 0;
      const clean = (sourceId: string, results: SearxngResult[]): CleanResult => {
        const source = catalog.byId.get(sourceId);
        const filter = resolveDomainFilter();
        const started = performance.now();
        try {
          let candidates = results;
          // P-05：已迁移且启用的原生商业源，防止经 SearXNG 内部引擎重复计费/展示。
          if (sourceId === "searxng") {
            const migratedEngines = new Map<string, string>();
            for (const item of catalog.sources) {
              if (item.isSearxng || !item.enabled) continue;
              const names = new Set<string>([item.name, ...item.aliases]);
              for (const alias of names) migratedEngines.set(alias.toLowerCase(), item.displayName);
            }
            if (migratedEngines.size > 0) {
              candidates = results.filter((result) => {
                const labels = [
                  ...(typeof result.engine === "string" ? [result.engine] : []),
                  ...(Array.isArray(result.engines) ? result.engines : []),
                ];
                const duplicate = labels.some((label) => migratedEngines.has(label.toLowerCase()));
                if (duplicate) {
                  logger.warn(
                    `SearXNG 返回了已迁移商业引擎结果（${labels.join(",")}），已忽略以避免重复计费；请停用 SearXNG 中对应商业引擎。`,
                  );
                }
                return !duplicate;
              });
            }
          }
          return cleanResults(candidates, {
            maxResultChars: search.max_result_chars,
            minScore: source?.runtimeKind === "upstream" ? undefined : params.minScore,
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
        query: effParams.query,
        category,
        categories,
        language: effParams.language,
        safeSearch: effParams.safeSearch,
        limit,
        minScore: params.minScore,
        searxngCategories: searxngRawCategories,
        ...(upstreamQuery !== undefined && reverseImage ? { queryForSearxng: upstreamQuery } : {}),
        ...(disableSearxng ? { disableSearxng: true } : {}),
        ...(imageInput ? { imageInput } : {}),
      };
      const scheduled = await executeRoutePlan(plan, schedulerReq, {
        catalog,
        settings: search,
        searxng,
        providerCtx,
        logger,
        budget,
        state: sourceState,
        sourceSemaphores,
        clean,
        prepareSearxng: async () => {
          searxngConfigSnapshot = await getSearxngConfig();
        },
      });

      const sourceMetrics = scheduled.sourceMetrics;
      metricsCtx.extra.sourceMetrics = sourceMetrics;
      const calledMetrics = sourceMetrics.filter((metric) => metric.called);
      const distinctBatches = new Set(
        calledMetrics.map((metric) => (metric.batch && metric.batch > 0 ? metric.batch : 1)),
      ).size;
      metricsCtx.extra.upstreamBatches =
        calledMetrics.length === 0
          ? 0
          : plan.reverseSources && plan.reverseSources.length > 0
            ? 1
            : Math.max(1, distinctBatches);
      metricsCtx.extra.upstreamRaw = scheduled.outcomes.reduce((sum, outcome) => sum + outcome.rawCount, 0);
      metricsCtx.extra.upstreamMs = calledMetrics.length
        ? Math.max(
            0,
            Math.max(...calledMetrics.map((metric) => metric.endedAtMs ?? 0)) -
              Math.min(...calledMetrics.map((metric) => metric.startedAtMs ?? 0)),
          )
        : 0;
      metricsCtx.extra.upstreamWaitMs = metricsCtx.extra.upstreamMs;
      metricsCtx.extra.generalWaitMs = 0;
      metricsCtx.extra.batchTimings = scheduled.outcomes.map((outcome) => ({
        engines: outcome.sourceId,
        ms: outcome.metric.callMs ?? 0,
        results: outcome.cleaned.results.length,
        ...(outcome.error ? { error: outcome.error.kind } : {}),
      }));
      metricsCtx.extra.filterMs = cleanDuration;

      const successful = scheduled.outcomes.filter((outcome) => outcome.ok);
      const failed = scheduled.outcomes.filter((outcome) => !outcome.ok);
      const skippedRelevant = sourceMetrics.filter(
        (metric) =>
          !metric.called &&
          metric.status === "skipped" &&
          ["missing_credentials", "unavailable", "rate_limited", "quota_exhausted"].includes(
            metric.skipReason ?? "",
          ) &&
          sourceGroupOf(catalog, metric.sourceId) !== "gateway.reverse_image",
      );
      const usable = successful.some((outcome) => outcome.cleaned.results.length > 0);
      const searxngOutcome = scheduled.outcomes.find(
        (outcome) => catalog.byId.get(outcome.sourceId)?.isSearxng || outcome.sourceId === "searxng",
      );
      const reverseOutcomes = scheduled.outcomes.filter((outcome) => isReverseOutcome(catalog, outcome));
      const upstreamOutcomes = scheduled.outcomes.filter((outcome) => isUpstreamOutcome(catalog, outcome));
      const reverseSpanMs = reverseOutcomes.length > 0
        ? Math.max(
            0,
            Math.max(...reverseOutcomes.map((outcome) => outcome.metric.endedAtMs ?? 0)) -
              Math.min(...reverseOutcomes.map((outcome) => outcome.metric.startedAtMs ?? 0)),
          )
        : 0;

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
      } else if (reverseImage && !imageUrl) {
        reverseNotes.push(
          "反向图搜：query 里没有图片 URL（http/https），且未提供 image_path，已跳过图源；searxng 也只在 query 含图片 URL 时触发 tineye。",
        );
      }
      for (const outcome of reverseOutcomes) {
        const name = sourceNameOf(catalog, outcome.sourceId);
        const call = outcome.sourceCall;
        if (!outcome.ok) {
          const kind = call && !call.ok ? call.error.kind : outcome.error?.kind ?? "unknown";
          const message = call && !call.ok ? call.error.message : outcome.error?.message ?? "";
          reverseNotes.push(`反向图搜：网关侧图源 ${name} 不可用（${kind}）——${message}`);
          continue;
        }
        if (outcome.cleaned.results.length === 0) {
          const quotaUsed = call && call.ok ? call.quotaUsed : undefined;
          const quota = call && call.ok ? call.quota : undefined;
          const quotaText =
            quotaUsed !== undefined && quota !== undefined ? `（配额 ${quotaUsed}/${quota}）` : "";
          const rem = call && call.ok ? call.remaining : undefined;
          const remaining =
            rem && (rem.short !== undefined || rem.long !== undefined)
              ? `（剩余 ${rem.short ?? "?"}/30s、${rem.long ?? "?"}/天）`
              : "";
          reverseNotes.push(`反向图搜：网关侧图源 ${name} 无匹配${quotaText}${remaining}。`);
        }
      }
      const unavailableUpstreamNotes: string[] = [];
      for (const source of catalog.sources) {
        if (source.group !== "gateway.upstream") continue;
        if (!source.enabled || source.available) continue;
        unavailableUpstreamNotes.push(
          `${source.displayName} 上游已启用但不可用（未配置 API key）；已跳过。`,
        );
      }

      if (scheduled.canceled) return canceledOutcome("cancelled");
      if (scheduled.timedOut && !usable) return canceledOutcome("budget");

      if (successful.length === 0) {
        const searxngFailure = searxngOutcome && !searxngOutcome.ok ? searxngOutcome : undefined;
        const authFailed =
          failed.some((outcome) => outcome.error?.kind === "auth") ||
          (failed.length === 0 &&
            skippedRelevant.length > 0 &&
            skippedRelevant.every((metric) => metric.skipReason === "missing_credentials"));
        const allTimeout =
          (failed.length > 0 && failed.every((outcome) => outcome.error?.kind === "timeout")) ||
          (failed.length === 0 &&
            skippedRelevant.length > 0 &&
            skippedRelevant.every((metric) => metric.skipReason === "budget_exhausted"));
        const code = authFailed
          ? ErrorCodes.SEARCH_AUTH_REQUIRED
          : searxngFailure
            ? errorCodeForKind(searxngFailure.error?.kind ?? "network")
            : allTimeout
              ? ErrorCodes.SEARCH_TIMEOUT
              : ErrorCodes.SEARCH_UPSTREAM;
        const reasons: string[] = [];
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
        const skipReasonText = (reason: string | undefined): string => {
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
            case "no_runtime":
              return "源未提供执行实现";
            default:
              return "不可用";
          }
        };
        const allSkipped = sourceMetrics.filter(
          (metric) => !metric.called && metric.status === "skipped" && metric.skipReason !== "not_triggered",
        );
        for (const metric of allSkipped) {
          const source = catalog.byId.get(metric.sourceId);
          const label = source?.displayName ?? metric.sourceId;
          reasons.push(`${label}：${skipReasonText(metric.skipReason)}（已跳过）`);
        }
        if (reasons.length === 0) reasons.push("没有可用的搜索源");
        const noScheduledSource = failed.length === 0 && calledMetrics.length === 0;
        metricsCtx.extra.outcome = noScheduledSource ? "no_source" : outcomeForCode(code);
        metricsCtx.extra.errorCode = code;
        metricsCtx.extra.incomplete = true;
        metricsCtx.extra.finalCount = 0;
        metricsCtx.extra.resultSources = [];
        const errorNotes = [
          ...reverseNotes,
          ...unavailableUpstreamNotes,
          ...(searxngFailure && usable
            ? []
            : []),
        ];
        const errText = `搜索失败：${reasons.join("；")}\n\n请稍后重试，或更换关键词。`;
        const noteText = errorNotes.length > 0 ? `\n\n${errorNotes.map((note) => `> ${note}`).join("\n>\n")}` : "";
        const skippedNoteText =
          skippedRelevant.length > 0
            ? `\n\n${skippedRelevant
                .map((metric) => `> ${catalog.byId.get(metric.sourceId)?.displayName ?? metric.sourceId} 未参与本次搜索（${metric.skipReason}）。`)
                .join("\n>\n")}`
            : "";
        let recalled: CleanedResult[] = [];
        if (!skipSemantic) {
          try {
            const merged = await mergeAndRank(params.query, [], limit, {
              provider,
              corpus,
              recallK,
              diversity,
              authority,
              queryEmbed,
            });
            recalled = merged.results;
          } catch (err) {
            logger.warn(`语料召回失败: ${String(err)}`);
          }
        }
        if (recalled.length > 0) {
          metricsCtx.extra.localOnly = true;
          metricsCtx.extra.outcome = "local_only";
          metricsCtx.extra.sourceMetrics = sourceMetrics;
          metricsCtx.extra.resultSources = ["corpus"];
          metricsCtx.extra.finalCount = recalled.length;
          return {
            ok: false,
            code,
            text: withCode(
              code,
              `${errText}${noteText}${skippedNoteText}\n\n## 结果（本地语料）\n\n${renderResults(recalled)}`,
            ),
          };
        }
        return { ok: false, code, text: withCode(code, `${errText}${noteText}${skippedNoteText}`) };
      }

      // ---- 结果融合：统一按“清洗后非空源”决定单/多源处理 ----
      const tLocal = performance.now();
      for (const outcome of scheduled.outcomes) {
        if (!outcome.metric.called) continue;
        outcome.metric.independentContribution = 0;
        outcome.metric.sharedCandidates = 0;
      }
      const byKey = new Map<string, Set<string>>();
      for (const outcome of successful) {
        for (const result of outcome.cleaned.results) {
          const keyUrl = normalizeUrlKey(result.url);
          let set = byKey.get(keyUrl);
          if (!set) {
            set = new Set<string>();
            byKey.set(keyUrl, set);
          }
          const ids = result.sources && result.sources.length > 0 ? result.sources : [outcome.sourceId];
          for (const id of ids) set.add(id);
        }
      }
      for (const outcome of successful) {
        let independent = 0;
        let shared = 0;
        for (const set of byKey.values()) {
          if (!set.has(outcome.sourceId)) continue;
          if (set.size === 1) independent += 1;
          else shared += 1;
        }
        outcome.metric.independentContribution = independent;
        outcome.metric.sharedCandidates = shared;
      }

      const nonEmptySuccessful = successful.filter((outcome) => outcome.cleaned.results.length > 0);
      let cleaned: CleanedResult[];
      if (nonEmptySuccessful.length === 0) {
        cleaned = [];
      } else if (reverseImage) {
        // 反向图搜特殊合并：保留各源原始分（不做源内名次归一化），按计划顺序合并去重。
        if (nonEmptySuccessful.length === 1) {
          cleaned = nonEmptySuccessful[0]!.cleaned.results.slice();
          if (rerank.enabled) cleaned = sortByWeightedScore(cleaned, rerank.engine_boost);
        } else {
          cleaned = mergeCleanedResults(nonEmptySuccessful.map((outcome) => outcome.cleaned.results));
          if (rerank.enabled) cleaned = sortByWeightedScore(cleaned, rerank.engine_boost);
        }
      } else if (nonEmptySuccessful.length === 1) {
        // 单源（包括同时存在正常空源时）：不改变唯一贡献源的分数与顺序；仅 rerank 开启时按权重排序。
        cleaned = nonEmptySuccessful[0]!.cleaned.results.slice();
        if (rerank.enabled) cleaned = sortByWeightedScore(cleaned, rerank.engine_boost);
      } else {
        const lists = nonEmptySuccessful.map((outcome) => rankNormalize(outcome.cleaned.results));
        cleaned = sortByWeightedScore(mergeCleanedResults(lists), rerank.engine_boost);
      }
      const blockedCount = successful.reduce((sum, outcome) => sum + outcome.cleaned.blockedCount, 0);
      const rawCount = successful.reduce((sum, outcome) => sum + outcome.rawCount, 0);
      const engineCounts: Record<string, number> = {};
      for (const result of cleaned) {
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

      const searxngDataOutcome = scheduled.outcomes.find(
        (outcome) => outcome.searxngData && (catalog.byId.get(outcome.sourceId)?.isSearxng || outcome.sourceId === "searxng"),
      );
      const rawData: SearxngResponse = searxngDataOutcome?.searxngData ?? {
        query: effParams.query,
        results: [],
      };

      let ranked: CleanedResult[];
      let semanticTimings: SemanticTimings | null = null;
      let degraded = false;
      let semanticStatus: NonNullable<SearchMetrics["semanticStatus"]>;
      let candidateCount = cleaned.length;
      const tMerge = performance.now();
      if (skipSemantic) {
        ranked = imageQuery ? selectImageResults(cleaned, limit, diversity) : cleaned.slice(0, limit);
        semanticStatus = "disabled";
      } else {
        try {
          const merged = await mergeAndRank(params.query, cleaned, limit, {
            provider,
            corpus,
            recallK,
            diversity,
            authority,
            queryEmbed,
          });
          ranked = merged.results;
          semanticStatus = !provider || !corpus ? "disabled" : merged.degraded ? "degraded" : "ok";
          semanticTimings = semanticStatus === "disabled" ? null : merged.timings ?? null;
          degraded = merged.degraded;
          candidateCount = merged.total;
        } catch (err) {
          logger.warn(`语义重排失败，回退引擎分顺序: ${String(err)}`);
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

      const notes: string[] = [];
      // 通用上游（ADR-0023）：失败静默降级；保持既有提示文案与不写缓存语义。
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
        const reasonText =
          metric.skipReason === "missing_credentials"
            ? "未配置凭据"
            : metric.skipReason === "rate_limited"
              ? "限流冷却中"
              : metric.skipReason === "quota_exhausted"
                ? "额度已耗尽"
                : "不可用";
        notes.push(`${label} 未参与本次搜索（${reasonText}）；以下结果不含 ${label}。`);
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
      if (scheduled.timedOut) notes.push("请求预算已耗尽，结果可能不完整。");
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
      const hasUnknownRawCategory =
        splitList(effParams.categories).length > 0 &&
        parsed.tokens.some((token) => {
          const name = normalizeCategory(token.category);
          const knownByGateway =
            collectGatewayCategories(search, providerCtx, logger).has(name) ||
            catalog.categories.some(
              (entry) =>
                entry.name === name &&
                entry.sources.some((sourceId) => {
                  const group = catalog.byId.get(sourceId)?.group;
                  return group === "gateway.search" || group === "gateway.upstream";
                }),
            );
          if (knownByGateway) return false;
          return true;
        });
      if (searxngCalled && hasUnknownRawCategory) {
        if (searxngConfigSnapshot === undefined) {
          searxngConfigSnapshot = await getSearxngConfig();
        }
        if (searxngConfigSnapshot) {
          const gatewayCategories = collectGatewayCategories(search, providerCtx, logger);
          for (const entry of catalog.categories) {
            if (
              entry.sources.some((sourceId) => {
                const group = catalog.byId.get(sourceId)?.group;
                return group === "gateway.search" || group === "gateway.upstream";
              })
            ) {
              gatewayCategories.add(entry.name);
            }
          }
          const noteCategories = parsed.tokens
            .map((token) => (token.sourceId ? token.raw.slice(token.sourceId.length + 1) : token.raw))
            .join(",");
          confirmedCategoryNote = unknownCategoryNote(
            { ...effParams, categories: noteCategories || effParams.categories },
            searxngConfigSnapshot,
            gatewayCategories,
          );
        }
      }
      const tRender = performance.now();
      const rendered = renderSearchMarkdown({
        query: displayQuery,
        raw: rawData,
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

      const incomplete = failed.length > 0 || skippedRelevant.length > 0 || scheduled.timedOut;
      const upstreamHadResults = cleaned.length > 0;
      const rankedSourceSet = new Set<string>();
      for (const result of ranked) {
        if (result.origin === "corpus") rankedSourceSet.add("corpus");
        else for (const sourceId of result.sources ?? []) rankedSourceSet.add(sourceId);
      }
      const resultSources = [...rankedSourceSet].sort();
      const localOnly = !upstreamHadResults && ranked.some((result) => result.origin === "corpus");
      const allFiltered =
        ranked.length === 0 &&
        successful.length > 0 &&
        successful.every((outcome) => outcome.cleaned.results.length === 0) &&
        successful.some((outcome) => outcome.rawCount > 0);
      metricsCtx.extra.finalCount = ranked.length;
      metricsCtx.extra.localOnly = localOnly;
      metricsCtx.extra.resultSources = ranked.length > 0 ? resultSources : [];
      metricsCtx.extra.incomplete = incomplete;
      metricsCtx.extra.outcome = localOnly
        ? "local_only"
        : ranked.length > 0
          ? "success"
          : allFiltered
            ? "filtered_empty"
            : incomplete
              ? "partial_empty"
              : "empty";
      metricsCtx.extra.errorCode = undefined;
      metricsCtx.extra.generalUpstreams =
        upstreamOutcomes.length > 0
          ? upstreamOutcomes.map((outcome) => ({
              id: outcome.sourceId,
              ok: outcome.ok,
              results: outcome.cleaned.results.length,
              ms: outcome.latencyMs,
              ...(outcome.error ? { error: outcome.error.kind } : {}),
            }))
          : undefined;
      metricsCtx.extra.reverseImage =
        reverseOutcomes.length > 0
          ? {
              sources: reverseOutcomes.map((outcome) => {
                const call = outcome.sourceCall;
                const errorKind = !outcome.ok
                  ? call && !call.ok
                    ? call.error.kind
                    : outcome.error?.kind
                  : undefined;
                const rawResults = call && call.ok ? call.results.length : outcome.metric.rawCount ?? 0;
                return {
                  name: sourceNameOf(catalog, outcome.sourceId),
                  ok: outcome.ok,
                  results: outcome.ok ? rawResults : 0,
                  ms: outcome.ok ? outcome.latencyMs : 0,
                  ...(errorKind ? { error: errorKind } : {}),
                };
              }),
              ms: reverseSpanMs,
              ...(publish ? { published: publish.ok } : {}),
              ...(localImage && search.reverse_image.publish.enabled ? { publishMs } : {}),
            }
          : undefined;
      if (cacheable && !incomplete) {
        cache.setEntry<SearchCacheMeta>(key, text, {
          finalCount: ranked.length,
          resultSources: ranked.length > 0 ? [...resultSources] : [],
          localOnly,
        });
      }
      logger.debug(
        `search done (unified): "${displayQuery}" (${ranked.length}/${rawCount} results, ${blockedCount} blocked)`,
      );
      return { ok: true, text, cacheHit: false };
    } finally {
      release?.();
      budget.dispose();
    }
  }

  async function runSearch(rawParams: SearchParams): Promise<SearchOutcome> {
    const params: SearchParams = {
      ...rawParams,
      query: (rawParams.query ?? "").trim(),
    };
    const metricsCtx: RequestMetricContext = {
      requestId: randomUUID(),
      tStart: performance.now(),
      params,
      extra: {},
      emitted: false,
    };
    let outcome: SearchOutcome;
    try {
      outcome = await runUnifiedSearch(params, metricsCtx);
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
    }
    if (!metricsCtx.emitted) {
      if (!metricsCtx.extra.outcome) {
        metricsCtx.extra.outcome = outcome.ok
          ? outcome.cacheHit
            ? "cache_hit"
            : "success"
          : outcomeForCode(outcome.code);
      }
      if (outcome.code && !metricsCtx.extra.errorCode) metricsCtx.extra.errorCode = outcome.code;
      if (!outcome.ok) {
        if (metricsCtx.extra.finalCount === undefined) metricsCtx.extra.finalCount = 0;
        if (metricsCtx.extra.resultSources === undefined) metricsCtx.extra.resultSources = [];
      }
      const totalMs = performance.now() - metricsCtx.tStart;
      const partial: Partial<SearchMetrics> = {
        ...metricsCtx.extra,
        query: params.query,
        cacheHit: outcome.cacheHit ?? false,
        totalMs,
        preMs: metricsCtx.extra.preMs ?? totalMs,
      };
      emitMetricsSafe(metricsCtx, partial);
    }
    return outcome;
  }

  return { search: runSearch };
}
