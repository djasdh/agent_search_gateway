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
import { rerankResults } from "./rerank.js";
import { extractImageUrl, unionResults } from "./reverse-image.js";
import type { ImageInput, SourceCall } from "./sources.js";
import {
  searchSearxng,
  type SearchCallError,
  type SearchRequest,
  type SearxngResult,
  type SearxngResponse,
} from "./searxng.js";
import { engineProvider, providersForGroup } from "../engines/registry.js";
import {
  buildSourceCatalog,
  lookupSource,
  sourceSupportsCategories,
  withLegacySearxngSources,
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
  GatewaySearchPlan,
  GatewaySearchResult,
  GatewaySearchRuntime,
  GatewayUpstreamRuntime,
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
 *
 * 每次搜索现取，不做跨调用缓存：扩展在进程启动时装载，缓存会带来测试间/热重载污染。
 * 单个 provider 的 `routing()` 抛错只跳过它（打 debug），不能影响搜索本身。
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
        const name = c.trim().toLowerCase();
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

/** 剩余额度占比（无台账/额度非正 → 视为 1，即不受配额约束）。 */
function remainingRatio(entry: QuotaEntry | undefined): number {
  if (!entry || entry.limit <= 0) return 1;
  return Math.max(0, (entry.limit - entry.used) / entry.limit);
}

/** 台账判定引擎是否已耗尽。 */
function isExhausted(entry: QuotaEntry | undefined): boolean {
  return !!entry && entry.limit > 0 && entry.used >= entry.limit;
}

/** 候选引擎的整体剩余占比是否低于阈值（余额紧张）。 */
function isQuotaTight(usable: string[], quota: QuotaLedger, threshold: number): boolean {
  let totalLimit = 0;
  let totalRemaining = 0;
  for (const name of usable) {
    const q = quota[name];
    if (!q || q.limit <= 0) continue;
    totalLimit += q.limit;
    totalRemaining += Math.max(0, q.limit - q.used);
  }
  if (totalLimit === 0) return false;
  return totalRemaining / totalLimit < threshold;
}

/**
 * 一个引擎批次：`engines` 是发给 searxng 的完整点名（resident ∪ rotating），
 * `rotating` 是本批实际参与的 rotating 候选——用于「按 rotating 子集判定是否
 * 成功」（resident 恒有结果，不能作为成功依据）。`rotating` 为空表示该批没有
 * rotating 候选（显式 engines / 纯 resident / 未配置），此时回退旧语义：非空即止。
 */
export interface EngineBatch {
  engines: string;
  rotating: string[];
}

/**
 * 计算本次搜索的引擎批次（静默降级的候选序列）：
 * - `engines` 显式指定 → 严格按该集合，一次查完（仍按台账剔除已耗尽者）
 * - 否则按「分档」组合：
 *   - **resident**（`search.engines.resident`）：未被 disabled、且额度未接近
 *     耗尽（剩余 < `resident_quota_floor`）的引擎，**每一批都带上**；无台账=永不降
 *   - **rotating**（`search.engines.rotating`）：取前 `fanout` 家轮换，批次无结果/不可用时换下一批
 * - resident 为空 → 与旧行为（纯 rotating）逐字等价
 * - 跳过 searxng 侧 `enabled:false` 的引擎（如 youcom），使其不占用批次
 * - 有台账时:剔除已耗尽引擎；`fanout>1` 按剩余额度降序取前 N；
 *   整体余额低于 `quota_tight_threshold` 时把扇出压回 1
 * - **类别抑制**（ADR-0008）：请求类别含 `general` 以外的类别 → 抑制 resident ∪
 *   rotating，`engines` 留空交 searxng 按类别选引擎；显式 `engines` 不受影响
 */

/** 请求类别是否含 `general` 以外的类别（ADR-0008）。 */
export function hasNonGeneralCategory(categories: string | undefined): boolean {
  return (categories ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.length > 0)
    .some((c) => c !== "general");
}

/** 请求是否只要图片（显式 `images` 类别；非 general 类别即「只要这一类」，ADR-0008）。 */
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
 * 是否参与通用上游（ADR-0023）：显式 engines 不参与；类别为空或只含 `general` 才参与。
 * 反向图搜 / 空 query 由调用方另行判断。
 */
function usesGeneralUpstream(params: SearchParams): boolean {
  if (splitList(params.engines).length > 0) return false;
  const cats = new Set(splitList(params.categories).map((c) => c.toLowerCase()));
  return cats.size === 0 || (cats.size === 1 && cats.has("general"));
}

/**
 * 反向图搜触发判定（ADR-0010）：请求类别里出现配置的类别名（大小写不敏感）。
 * 「图就是 query」——类别只是开关，图片本身是以 URL 形式写在 query 里。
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
 *
 * searxng 按**字面**匹配类别（`categ in categories`），声明与请求必须同字串；
 * 这里只在该类别确实出现时改写，未命中的请求逐字不动（保证既有行为零变化）。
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
 * 图片查询的排序：不 embedding、不召回语料。
 *
 * 图片结果没有正文（embedding 只能拿标题，收益低），而语料是**文本**库——把图片
 * 来源页写进语料会污染后续文本召回，反向召回文本条目又只会成为图片查询的噪声。
 * 因此直接沿用 rerank 的 `score × boost` 顺序；多样性开启时只保留同注册域上限
 * （λ=1 时 MMR 项失效，行为等于「按分排序 + 同域上限」）。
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

export function planEngineBatches(
  params: SearchParams,
  search: SearchSettings,
  enabled: Set<string> | undefined,
  quota: QuotaLedger | undefined,
): EngineBatch[] {
  const explicit = splitList(params.engines);
  if (explicit.length > 0) {
    const usable = quota ? explicit.filter((e) => !isExhausted(quota[e])) : explicit;
    // 显式 engines：单批、无 rotating 子集概念 → 非空即止（旧行为）
    return [{ engines: (usable.length > 0 ? usable : explicit).join(","), rotating: [] }];
  }

  // ADR-0008：指定了非 general 类别 → 抑制常驻源与轮换源（engines 留空，
  // 交 searxng 按类别选引擎）。显式 engines 已在上面优先返回，不受此影响。
  if (hasNonGeneralCategory(params.categories)) {
    return [{ engines: "", rotating: [] }];
  }

  const resident = search.engines.resident ?? [];
  const rotating = search.engines.rotating ?? [];
  if (resident.length === 0 && rotating.length === 0) return [{ engines: "", rotating: [] }]; // 交给 searxng 默认

  // 常住档：未被 disabled、且额度未接近耗尽 → 每次查询都带上
  const floor = search.resident_quota_floor ?? 0.2;
  const residentUsable = (enabled ? resident.filter((e) => enabled.has(e)) : resident.slice()).filter((e) => {
    const q = quota?.[e];
    return !isExhausted(q) && remainingRatio(q) >= floor;
  });

  // 轮换档：沿用既有台账逻辑（剔除耗尽 / fanout / 紧张压回）
  const filtered = enabled ? rotating.filter((e) => enabled.has(e)) : rotating.slice();
  let usable = filtered.length > 0 ? filtered : rotating.slice();

  if (quota) usable = usable.filter((e) => !isExhausted(quota[e]));

  let fanout = Math.max(1, params.fanout ?? search.fanout_default ?? 1);

  // 余额紧张 → 把扇出压回 1（§9）
  if (quota && fanout > 1 && isQuotaTight(usable, quota, search.quota_tight_threshold)) {
    fanout = 1;
  }

  // fanout>1 时按剩余额度降序取前 N（稳定的，同额度保持优先级顺序）
  if (quota && fanout > 1) {
    usable = usable
      .map((name, idx) => ({ name, idx }))
      .sort((a, b) => {
        const diff = remainingRatio(quota[b.name]) - remainingRatio(quota[a.name]);
        return diff !== 0 ? diff : a.idx - b.idx;
      })
      .map((x) => x.name);
  }

  const rotatingBatches: string[][] = [];
  for (let i = 0; i < usable.length; i += fanout) {
    rotatingBatches.push(usable.slice(i, i + fanout));
  }

  // resident 为空 → 保持旧行为（仅轮换）；每批的 rotating 子集就是整批
  if (residentUsable.length === 0) {
    return rotatingBatches.map((batch) => ({ engines: batch.join(","), rotating: batch }));
  }

  const residentPrefix = residentUsable.join(",");
  if (rotatingBatches.length === 0) return [{ engines: residentPrefix, rotating: [] }];
  return rotatingBatches.map((batch) => ({
    engines: `${residentPrefix},${batch.join(",")}`,
    rotating: batch,
  }));
}

/** 引擎批次中「发给 searxng 的完整点名」序列（planEngineBatches 的兼容视图）。 */
export function planEngines(
  params: SearchParams,
  search: SearchSettings,
  enabled: Set<string> | undefined,
  quota: QuotaLedger | undefined,
): string[] {
  return planEngineBatches(params, search, enabled, quota).map((b) => b.engines);
}

/**
 * 本批结果里是否有 rotating 候选贡献（用结果的 `engine` 字段判定）。
 * rotating 为空 → 视为贡献（该批没有 rotating 候选，回退旧语义）。
 */
export function rotatingContributed(results: SearxngResult[], rotating: string[]): boolean {
  if (rotating.length === 0) return true;
  const want = new Set(rotating);
  return results.some((r) => resultEngines(r).some((e) => want.has(e)));
}

/** 语义层可选依赖；缺省即关闭（行为与旧版一致）。 */
export interface SearchDeps {
  embeddingProvider?: EmbeddingProvider | null;
  corpus?: CorpusStore | null;
  recallK?: number;
  /** 结构化耗时打点回调；缺省时仅落一条 debug 日志。 */
  metricsSink?: (metrics: SearchMetrics) => void;
}

/**
 * 单次搜索的分阶段耗时（ms），供瓶颈定位。
 * 单位均 ms；`residualMs` = total − 其余显式阶段之和（缓存写回/JSON 序列化等）。
 */
export interface SearchMetrics {
  query: string;
  cacheHit: boolean;
  /** 端到端墙钟（含引擎/配额加载、缓存查、信号量等待）。 */
  totalMs: number;
  /** 引擎集合/配额台账加载 + 缓存查 + 信号量等待。 */
  preMs: number;
  /** preMs 中等待搜索并发槽的时间。 */
  queueMs?: number;
  /** 按实际执行顺序记录串行批次，包括空结果和失败。 */
  batchTimings?: Array<{ engines: string; ms: number; results: number; error?: string }>;
  /** searxng 结束后仍需等待通用上游的时间（计入 residualMs）。 */
  generalWaitMs?: number;
  /** searxng 请求墙钟（跨批次累加）。 */
  upstreamMs: number;
  /** 实际发出的上游批次数。 */
  upstreamBatches: number;
  /** 最终采用批次的候选数。 */
  upstreamRaw: number;
  /** 按结果 engine 字段统计的引擎分布（可选信息）。 */
  engineCounts: Record<string, number>;
  /** 本地轻量重排（score×boost）+ 过滤清洗。 */
  localMs: number;
  /** mergeAndRank 整体墙钟（≈ 语义层 totalMs）。 */
  mergeMs: number;
  /** markdown 渲染。 */
  renderMs: number;
  /** total − 以上阶段之和。 */
  residualMs: number;
  /** 语义层内部分解（query/passage 向量、corpus、排序、MMR）；降级/未启用为 null。 */
  semantic: SemanticTimings | null;
  /** 语义层是否降级（embedding/语料不可用或失败）。 */
  degraded: boolean;
  /** 反向图搜（ADR-0010/0012）：各附加源的调用结果；未触发为 undefined。 */
  reverseImage?: {
    /** 逐源结果（并发扇出，顺序即 sources 顺序）。 */
    sources: Array<{ name: string; ok: boolean; results: number; ms: number; error?: string }>;
    /** 等待所有附加源的整体墙钟。 */
    ms: number;
    /** 本地图是否成功发布到公网图床（非本地图请求为 undefined） */
    published?: boolean;
    publishMs?: number;
  };
  /** 通用上游（ADR-0023）：多上游分支逐源记录；未启用通用上游时为 undefined。 */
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
  /** 路由解析/选源计划耗时。 */
  routeMs?: number;
  /** 本地过滤/去重阶段耗时（与上游等待不重复计入）。 */
  filterMs?: number;
  /** 跨源融合耗时。 */
  fusionMs?: number;
  /** 语义处理阶段墙钟。 */
  semanticMs?: number;
  /** 上游并行等待跨度（与 upstreamMs 同口径，供新消费方使用）。 */
  upstreamWaitMs?: number;
  /** 语义层关闭与执行失败必须可区分（T-02）。 */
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
  /** 部分源失败/不可用/预算耗尽导致结果可能不完整。 */
  incomplete?: boolean;
  /** 仅本地语料召回有结果。 */
  localOnly?: boolean;
  /** 计划与实际执行的逐源记录。 */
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

/** 构造稳定缓存键（搜索参数 + 选中引擎批次 + 参与的通用上游 + 语料命名空间一致）。 */
function cacheKey(params: SearchParams, batches: string[], semanticTag = "", upstreamTag = ""): string {
  return JSON.stringify([
    params.query,
    params.language ?? "",
    params.safeSearch ?? "",
    params.categories ?? "",
    params.engines ?? "",
    params.fanout ?? "",
    batches,
    params.minScore ?? "",
    params.numResults ?? "",
    semanticTag,
    upstreamTag,
  ]);
}

/**
 * 加载 searxng `/config`（已启用引擎 + 类别声明），一次请求供两处校验/筛选复用。
 * 失败时返回 undefined（调用方退化为「不校验/不剔除」），并做短期负缓存避免反复打网络。
 */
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

/**
 * 加载 searxng 插件写入的配额台账（JSON 文件）。
 * 未启用/路径为空/文件不可读/结构非法 → 返回 undefined（调用方退化为现状），
 * 并做短期负缓存避免每请求都打文件系统。
 */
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

/** searxng `/config` 里与参数校验相关的部分（一次请求同时供引擎与类别使用）。 */
export interface SearxngConfigSnapshot {
  /** 已启用的引擎名；可能为空集合（实例没有启用任何引擎）。 */
  engines: Set<string>;
  /** searxng 声明的类别；`/config` 未给出时为空集合。 */
  categories: Set<string>;
}

/**
 * 校验显式 `engines` 是否可用（复用 `/config` 快照，不额外发请求）。
 *
 * 只在 `/config` 成功且引擎集合非空时校验：取不到（网络失败/空响应）时返回
 * undefined 保持旧行为，避免把网关自身的网络问题误报成用户参数错误。
 */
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
 * 不硬拒绝——searxng 的 `/config` 只列 tab 类（如 `other` 不在其中），硬判会误杀。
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

/**
 * 显式过滤（engines/categories）且 0 结果时的提示。
 * 静默返回 0 条容易被误读成「确实没有匹配」，这里点明过滤条件与常见原因。
 */
export function zeroResultFilterNote(params: SearchParams): string | undefined {
  const parts: string[] = [];
  const engines = splitList(params.engines);
  const categories = splitList(params.categories);
  if (engines.length > 0) parts.push(`engines=${engines.join(",")}`);
  if (categories.length > 0) parts.push(`categories=${categories.join(",")}`);
  if (parts.length === 0) return undefined;
  return `> 注：已按 ${parts.join(" / ")} 过滤；0 结果可能是该来源未启用或无匹配。`;
}

/**
 * query 里给出的图源地址是否可用：`new URL` 能解析且协议是 http/https。
 * `extractImageUrl` 只按 `https?://` 抠串，`https://` 这类残串仍会命中，故需再验一次。
 */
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
  /** DeepSeek 通用上游密钥（secrets.search.deepseek.api_key）。 */
  deepseek_api_key: string;
  /** 原生商业源密钥（缺省为空；也可通过 secrets 整段传入）。 */
  exa_api_key?: string;
  tavily_api_key?: string;
  firecrawl_api_key?: string;
  zhihu_api_key?: string;
  /** 完整 secrets 形状（可选，优先用于内置/扩展 provider 上下文）。 */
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
    /** legacy 路径实际对被采用的 SearXNG 批次执行 cleanResults 后的条数；无法分辨时保持 undefined（标记缺失）。 */
    legacySearxngCleanedCount?: number;
  }

  function emitMetricsSafe(ctx: RequestMetricContext, partial: Partial<SearchMetrics>): void {
    if (ctx.emitted) return;
    ctx.emitted = true;
    const totalMs = partial.totalMs ?? performance.now() - ctx.tStart;
    const extra = ctx.extra;
    const normalizedCategories = parseCategories(
      ctx.params.categories,
      [],
    );
    const category =
      extra.category ??
      (normalizedCategories.normalized[0] ? normalizeCategory(normalizedCategories.normalized[0]) : "general");
    const categories = extra.categories ?? (normalizedCategories.normalized.length > 0 ? normalizedCategories.normalized : [category]);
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
    if (!base.sourceMetrics) {
      const legacyMetrics: SourceExecutionMetric[] = [];
      const legacyStart = base.preMs ?? 0;
      const legacyUpstream = base.upstreamMs ?? 0;
      const legacyGeneralWait = base.generalWaitMs ?? 0;
      if (base.batchTimings && base.batchTimings.length > 0) {
        const lastError = base.batchTimings.find((batch) => batch.error)?.error;
        const anyResults = base.batchTimings.some((batch) => batch.results > 0);
        legacyMetrics.push({
          sourceId: "searxng",
          role: "searxng",
          batch: base.upstreamBatches,
          planned: true,
          called: (base.upstreamBatches ?? 0) > 0,
          status: lastError && !anyResults ? (lastError === "timeout" ? "timeout" : "failed") : anyResults ? "success" : "empty",
          queueMs: 0,
          callMs: Math.round(legacyUpstream * 100) / 100,
          startedAtMs: legacyStart,
          endedAtMs: legacyStart + legacyUpstream,
          rawCount: base.upstreamRaw ?? 0,
          ...(typeof ctx.legacySearxngCleanedCount === "number"
            ? { cleanedCount: ctx.legacySearxngCleanedCount }
            : {}),
          billing: {
            calls: Math.max(1, base.upstreamBatches ?? 1),
            billingKnown: false,
          },
          ...(lastError ? { error: { kind: lastError, message: `searxng ${lastError}` } } : {}),
        });
      }
      if (base.generalUpstreams) {
        for (const item of base.generalUpstreams) {
          legacyMetrics.push({
            sourceId: item.id,
            role: "explicit",
            planned: true,
            called: true,
            status: item.ok ? (item.results > 0 ? "success" : "empty") : "failed",
            queueMs: 0,
            callMs: Math.round(item.ms * 100) / 100,
            startedAtMs: legacyStart,
            endedAtMs: legacyStart + legacyUpstream + Math.max(0, legacyGeneralWait),
            rawCount: item.results,
            cleanedCount: item.results,
            billing: { calls: 1, billingKnown: false },
            ...(item.error ? { error: { kind: item.error, message: item.error } } : {}),
          });
        }
      }
      if (base.reverseImage?.sources) {
        const reverseMs = base.reverseImage.ms ?? 0;
        for (const item of base.reverseImage.sources) {
          legacyMetrics.push({
            sourceId: item.name,
            role: "reverse_image",
            planned: true,
            called: true,
            status: item.ok ? (item.results > 0 ? "success" : "empty") : "failed",
            queueMs: 0,
            callMs: Math.round(item.ms * 100) / 100,
            startedAtMs: legacyStart,
            endedAtMs: legacyStart + reverseMs,
            rawCount: item.results,
            cleanedCount: item.results,
            ...(item.error ? { error: { kind: item.error, message: item.error } } : {}),
          });
        }
      }
      if (legacyMetrics.length > 0) base.sourceMetrics = legacyMetrics;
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

  /** 旧路径打点入口：安全回调 + 自动补全新观测字段。 */
  const emitMetrics = (ctx: RequestMetricContext, m: Partial<SearchMetrics>): void => {
    emitMetricsSafe(ctx, m);
  };

  /**
   * 网关侧文本源（ADR-0014）：类别命中时完全不经过 searxng。
   * 只保留该源候选 —— 不召回本地语料，避免把普通网页混进「只搜微博」的结果。
   */
  async function searchGatewaySource(
    provider: EngineProvider,
    runtime: GatewaySearchRuntime,
    params: SearchParams,
    plan: GatewaySearchPlan,
    tStart: number,
    metricsCtx: RequestMetricContext,
  ): Promise<SearchOutcome> {
    const requested = params.numResults ?? search.max_results;
    const limit = Math.min(requested, search.max_results_cap);
    const query = (params.query ?? "").trim();
    const hot = plan.hot;
    const displayQuery = hot ? `${provider.displayName}热搜` : query;
    const release = await sem.acquire();
    const preMs = performance.now() - tStart;
    try {
      if (!hot && query === "") {
        return {
          ok: false,
          code: ErrorCodes.SEARCH_INVALID,
          text: withCode(ErrorCodes.SEARCH_INVALID, `${provider.displayName}搜索需要一个关键词。`),
        };
      }
      const tUp = performance.now();
      let source: GatewaySearchResult;
      try {
        source = await Promise.resolve().then(() =>
          runtime.search(query, { hot, limit }, providerCtx),
        );
      } catch (err) {
        source = {
          ok: false,
          error: {
            kind: "network",
            message: err instanceof Error ? err.message : String(err),
            source: provider.id,
          },
          latencyMs: Math.max(0, Math.round(performance.now() - tUp)),
        };
      }
      const upstreamMs = performance.now() - tUp;

      if (!source.ok) {
        const code = errorCodeForKind(source.error.kind);
        const hint =
          source.error.kind === "auth" && provider.authHint
            ? `\n\n处理：${provider.authHint}`
            : "";
        metricsCtx.extra.sourceMetrics = [
          {
            sourceId: provider.id,
            role: "explicit",
            planned: true,
            called: true,
            status: source.error.kind === "timeout" ? "timeout" : "failed",
            callMs: Math.round(upstreamMs * 100) / 100,
            rawCount: 0,
            cleanedCount: 0,
            error: { ...source.error, kind: source.error.kind },
          },
        ];
        return {
          ok: false,
          code,
          text: withCode(
            code,
            `${provider.displayName}${hot ? "热搜" : "搜索"}失败（${source.error.kind}）：${source.error.message}${hint}`,
          ),
        };
      }

      const data: SearxngResponse = { query: displayQuery, results: source.results };
      const engineCounts: Record<string, number> = {};
      for (const r of data.results) {
        const name = r.engine ?? provider.name;
        engineCounts[name] = (engineCounts[name] ?? 0) + 1;
      }

      const tLocal = performance.now();
      const reranked = rerankResults(data.results, {
        enabled: rerank.enabled,
        engineBoost: rerank.engine_boost,
      });
      const filter = resolveDomainFilter();
      const { results: cleaned, blockedCount } = cleanResults(reranked, {
        maxResultChars: search.max_result_chars,
        minScore: params.minScore,
        shouldBlock: filter.enabled
          ? (host) => isBlocked(host, filter.blocked, filter.allowlist)
          : undefined,
      });
      const ranked = cleaned.slice(0, limit);
      const localMs = performance.now() - tLocal;

      const tRender = performance.now();
      const rendered = renderSearchMarkdown({
        query: displayQuery,
        raw: data,
        results: ranked,
        latencyMs: source.latencyMs,
        skipped: blockedCount > 0 ? blockedCount : undefined,
        cappedAt: requested > limit ? limit : undefined,
        availableCount: cleaned.length,
      });
      const renderMs = performance.now() - tRender;

      const totalMs = performance.now() - tStart;
      metricsCtx.extra.resultLimit = limit;
      metricsCtx.extra.finalCount = ranked.length;
      metricsCtx.extra.resultSources = [provider.id];
      metricsCtx.extra.sourceMetrics = [
        {
          sourceId: provider.id,
          role: "explicit",
          planned: true,
          called: true,
          status: ranked.length > 0 ? "success" : "empty",
          callMs: Math.round(upstreamMs * 100) / 100,
          rawCount: data.results.length,
          cleanedCount: cleaned.length,
          independentContribution: ranked.length,
        },
      ];
      emitMetrics(metricsCtx, {
        query: displayQuery,
        cacheHit: false,
        totalMs,
        preMs,
        upstreamMs,
        upstreamBatches: 1,
        upstreamRaw: data.results.length,
        engineCounts,
        localMs,
        mergeMs: 0,
        renderMs,
        residualMs: totalMs - preMs - upstreamMs - localMs - renderMs,
        semantic: null,
        degraded: false,
      });

      logger.debug(
        `${provider.name} ${hot ? "hot" : "search"} done: "${displayQuery}" (${ranked.length}/${cleaned.length} results)`,
      );
      return { ok: true, text: rendered, cacheHit: false };
    } finally {
      release();
    }
  }

  interface ScheduledRunInput {
    params: SearchParams;
    effParams: SearchParams;
    catalog: Awaited<ReturnType<typeof buildSourceCatalog>>;
    parsed: ReturnType<typeof parseCategories>;
    explicit?: { sourceIds: string[]; searxngEngines?: string[] };
    tStart: number;
    metricsCtx: RequestMetricContext;
  }

  async function runScheduledSearch(input: ScheduledRunInput): Promise<SearchOutcome> {
    const { params, effParams, catalog, parsed, explicit, tStart, metricsCtx } = input;
    const requested = params.numResults ?? search.max_results;
    const limit = Math.min(requested, search.max_results_cap);
    const categories = parsed.normalized.length > 0 ? parsed.normalized : ["general"];
    const category = categories[0]!;
    const imageQuery = isImageQuery(categories.join(","));
    const cacheable = !effParams.imagePath;
    const cacheDisabled = search.cache_ttl_ms <= 0;

    metricsCtx.extra.category = category;
    metricsCtx.extra.categories = categories;
    metricsCtx.extra.resultLimit = limit;
    metricsCtx.extra.totalBudgetMs = params.timeoutMs ?? search.request_timeout_ms;
    metricsCtx.extra.cacheStatus = cacheDisabled ? "disabled" : "miss";

    const tRoute = performance.now();
    let plan = buildRoutePlan({
      categories,
      query: effParams.query,
      catalog,
      routing: search.routing as SearchRoutingConfig,
      ...(explicit ? { explicit } : {}),
      ...(parsed.sourceFilters.length > 0 ? { sourceFilters: parsed.sourceFilters } : {}),
      fanout: params.fanout,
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
        (requested) =>
          catalog.categoryByName.get(requested)?.requiresQuery === false ||
          catalog.sources.some((source) =>
            source.capabilities.some(
              (cap) => cap.category === requested && cap.requiresQuery === false,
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
      const searxngConfig = await getSearxngConfig();
      searxngConfigSnapshot = searxngConfig;
      const invalidSearxng = validateExplicitFilters(
        { ...effParams, engines: explicit.searxngEngines.join(",") },
        searxngConfig,
      );
      if (invalidSearxng) {
        const code = invalidSearxng.code;
        metricsCtx.extra.outcome = outcomeForCode(code);
        metricsCtx.extra.errorCode = code;
        return invalidSearxng;
      }
    }

    // 缓存键包含路由签名（类别/策略/源集合/能力），避免复用不相容结果（C-06）。
    const key = cacheKey(effParams, [plan.signature], corpus?.namespace ?? "", "");
    const cached = cacheable ? cache.getEntry<SearchCacheMeta>(key) : undefined;
    if (cached !== undefined) {
      metricsCtx.extra.cacheStatus = "hit";
      metricsCtx.extra.outcome = "cache_hit";
      metricsCtx.extra.queueMs = 0;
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

    const budget = new RequestBudget(
      params.timeoutMs ?? search.request_timeout_ms,
      params.signal,
      Date.now(),
    );
    const canceledOutcome = (reason: "cancelled" | "budget"): SearchOutcome => {
      const code = ErrorCodes.SEARCH_TIMEOUT;
      metricsCtx.extra.outcome = reason === "cancelled" ? "cancelled" : "timeout";
      metricsCtx.extra.errorCode = code;
      metricsCtx.extra.incomplete = true;
      const message =
        reason === "cancelled"
          ? "请求已取消"
          : `请求预算耗尽（>${params.timeoutMs ?? search.request_timeout_ms}ms）`;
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

      // 旧 SearXNG 配额台账的已耗尽状态映射到共享账户（P-06 / A-08，不重置/不重复累计）；
      // 台账恢复后同步解除由台账设置的耗尽标记。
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

      // 语义 query 向量可与上游并发（与旧路径一致）。
      let queryEmbed: Promise<EmbedResult> | undefined;
      if (provider && corpus && !imageQuery) {
        queryEmbed = provider.embed([params.query], "query");
        queryEmbed.catch(() => undefined);
      }

      let cleanDuration = 0;
      const clean = (sourceId: string, results: SearxngResult[]): CleanResult => {
        const source = catalog.byId.get(sourceId);
        const filter = resolveDomainFilter();
        const started = performance.now();
        try {
          let candidates = results;
          // P-05：已迁移且启用的原生商业源，其结果不得再通过 SearXNG 内部引擎重复计费/展示。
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
                token.sourceId === "searxng"
                  ? token.raw.slice(token.sourceId.length + 1)
                  : token.raw,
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
      });

      const sourceMetrics = scheduled.sourceMetrics;
      metricsCtx.extra.sourceMetrics = sourceMetrics;
      const calledMetrics = sourceMetrics.filter((metric) => metric.called);
      metricsCtx.extra.upstreamBatches = calledMetrics.length;
      metricsCtx.extra.upstreamRaw = scheduled.outcomes.reduce((sum, outcome) => sum + outcome.rawCount, 0);
      metricsCtx.extra.upstreamMs = calledMetrics.length
        ? Math.max(
            0,
            Math.max(...calledMetrics.map((metric) => metric.endedAtMs ?? 0)) -
              Math.min(...calledMetrics.map((metric) => metric.startedAtMs ?? 0)),
          )
        : 0;
      metricsCtx.extra.upstreamWaitMs = metricsCtx.extra.upstreamMs;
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
          ),
      );
      const usable = successful.some((outcome) => outcome.cleaned.results.length > 0);

      if (scheduled.canceled) return canceledOutcome("cancelled");
      if (scheduled.timedOut && !usable) return canceledOutcome("budget");

      if (successful.length === 0) {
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
        const errText = `搜索失败：${reasons.join("；")}\n\n请稍后重试，或更换关键词。`;
        const noteText =
          skippedRelevant.length > 0
            ? `\n\n${skippedRelevant
                .map((metric) => `> ${catalog.byId.get(metric.sourceId)?.displayName ?? metric.sourceId} 未参与本次搜索（${metric.skipReason}）。`)
                .join("\n>\n")}`
            : "";
        let recalled: CleanedResult[] = [];
        if (!imageQuery) {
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
              `${errText}${noteText}\n\n## 结果（本地语料）\n\n${renderResults(recalled)}`,
            ),
          };
        }
        return { ok: false, code, text: withCode(code, `${errText}${noteText}`) };
      }

      // ---- 结果融合（S-07）：每源先清洗；多源时源内名次归一化 + URL 去重 + 权重排序 ----
      const tLocal = performance.now();
      for (const outcome of scheduled.outcomes) {
        if (!outcome.metric.called) continue;
        outcome.metric.independentContribution = 0;
        outcome.metric.sharedCandidates = 0;
      }
      const byKey = new Map<string, Set<string>>();
      for (const outcome of successful) {
        for (const result of outcome.cleaned.results) {
          // 与正式跨源去重（mergeCleanedResults）使用同一 URL 归一化规则（T-09）。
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

      let cleaned: CleanedResult[];
      if (successful.length === 1) {
        cleaned = successful[0]!.cleaned.results.slice();
        if (rerank.enabled) {
          cleaned = sortByWeightedScore(cleaned, rerank.engine_boost);
        }
      } else {
        const lists = successful.map((outcome) => rankNormalize(outcome.cleaned.results));
        cleaned = sortByWeightedScore(
          mergeCleanedResults(lists),
          rerank.enabled ? rerank.engine_boost : {},
        );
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

      const searxngOutcome = scheduled.outcomes.find(
        (outcome) => outcome.sourceId === "searxng" && outcome.searxngData,
      );
      const rawData: SearxngResponse = searxngOutcome?.searxngData ?? {
        query: effParams.query,
        results: [],
      };

      let ranked: CleanedResult[];
      let semanticTimings: SemanticTimings | null = null;
      let degraded = false;
      let semanticStatus: NonNullable<SearchMetrics["semanticStatus"]>;
      let candidateCount = cleaned.length;
      const tMerge = performance.now();
      if (imageQuery) {
        ranked = selectImageResults(cleaned, limit, diversity);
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
      for (const outcome of failed) {
        const err = outcome.error!;
        const hint =
          err.kind === "auth" && catalog.byId.get(outcome.sourceId)?.authHint
            ? ` 处理：${catalog.byId.get(outcome.sourceId)?.authHint}`
            : "";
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
      if (scheduled.timedOut) notes.push("请求预算已耗尽，结果可能不完整。");

      const hotCandidate = plan.candidates.find((candidate) => {
        const source = catalog.byId.get(candidate.sourceId);
        return source?.capabilities.some(
          (cap) => categories.includes(cap.category) && cap.requiresQuery === false,
        );
      });
      const displayQuery =
        effParams.query.trim().length === 0 && hotCandidate
          ? `${hotCandidate.displayName}热搜`
          : effParams.query;
      metricsCtx.extra.query = displayQuery;
      // 旧语义只在 SearXNG /config 确认未声明该类别时才追加提示；新调度路径不得仅凭
      // 本地目录缺失就宣称 SearXNG 未声明。仅在本次确实调用 SearXNG 且存在目录未知类别时
      // 才复读/探测 /config（纯原生请求不增加探测，P-04），配置不可用时无法确认则不提示。
      let confirmedCategoryNote: string | undefined;
      const unknownScheduled = categories.filter((item) => !catalog.categoryByName.has(item));
      const searxngCalled = scheduled.outcomes.some(
        (outcome) => outcome.sourceId === "searxng" || Boolean(catalog.byId.get(outcome.sourceId)?.isSearxng),
      );
      if (unknownScheduled.length > 0 && searxngCalled) {
        if (searxngConfigSnapshot === undefined) {
          searxngConfigSnapshot = await getSearxngConfig();
        }
        if (searxngConfigSnapshot) {
          const gatewayCategories = collectGatewayCategories(search, providerCtx, logger);
          const noteCategories = parsed.tokens
            .map((token) =>
              token.sourceId ? token.raw.slice(token.sourceId.length + 1) : token.raw,
            )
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
      let text = notes.length > 0 ? `${rendered}\n\n${notes.map((note) => `> ${note}`).join("\n>\n")}` : rendered;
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
        scheduled.outcomes.some((outcome) => catalog.byId.get(outcome.sourceId)?.runtimeKind === "upstream")
          ? scheduled.outcomes
              .filter((outcome) => catalog.byId.get(outcome.sourceId)?.runtimeKind === "upstream")
              .map((outcome) => ({
                id: outcome.sourceId,
                ok: outcome.ok,
                results: outcome.cleaned.results.length,
                ms: outcome.latencyMs,
                ...(outcome.error ? { error: outcome.error.kind } : {}),
              }))
          : undefined;

      if (cacheable && !incomplete) {
        cache.setEntry<SearchCacheMeta>(key, text, {
          finalCount: ranked.length,
          resultSources: ranked.length > 0 ? [...resultSources] : [],
          localOnly,
        });
      }
      logger.debug(
        `search done (scheduled): "${displayQuery}" (${ranked.length}/${rawCount} results, ${blockedCount} blocked)`,
      );
      return { ok: true, text, cacheHit: false };
    } finally {
      release?.();
      budget.dispose();
    }
  }

  async function runLegacySearch(
    params: SearchParams,
    metricsCtx: RequestMetricContext,
  ): Promise<SearchOutcome> {
    const tStart = metricsCtx.tStart;
    // query 先 trim：`""` 与 `"   "` 行为一致，避免纯空白串空耗上游后伪装成“0 结果成功”。
    params = { ...params, query: (params.query ?? "").trim() };
    // 反向图搜（ADR-0010）：类别命中才拉起网关侧附加源。命中时把类别名归一成
    // 规范写法再转发（searxng 按字面匹配类别）；未命中则参数逐字不变。
    const reverseCategory = search.reverse_image.category;
    const reverseImage =
      search.reverse_image.enabled && isReverseImageQuery(params.categories, reverseCategory);
    const categories = reverseImage ? canonicalizeCategories(params.categories, reverseCategory) : params.categories;
    const effParams: SearchParams = categories === params.categories ? params : { ...params, categories };
    const imageQuery = isImageQuery(effParams.categories, reverseImage ? [reverseCategory] : []);
    // 反向图搜：图来自 query 里的 URL，或来自本地文件（image_path）；两者互斥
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
    // 以图搜图但既没有 image_path、query 也不是可用图片 URL：
    // 继续往下会静默降级成普通网页搜索（返回一堆百科/网页结果），这里显式报参数错误。
    // query 为空（只靠 image_path 或纯提示）保持既有「已跳过图源」分支，不在这里拦。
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
    // 新调度器（能力/路由/运行状态）：配置了类别策略、启用了原生/扩展文本源、
    // 使用限定类别或显式指定网关源时启用；否则保持旧路径兼容既有配置。
    let legacyCatalog: ReturnType<typeof buildSourceCatalog> | undefined;
    if (!reverseImage) {
      const catalog = buildSourceCatalog(providerCtx, { reverseCategory });
      legacyCatalog = catalog;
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
      const parsedCategories = parseCategories(
        effParams.categories,
        catalog.sources.map((source) => source.id),
      );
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
      const hasPolicies = Object.keys(search.routing?.categories ?? {}).length > 0;
      const builtinNativeIds = new Set([
        "gateway.search:exa",
        "gateway.search:tavily",
        "gateway.search:firecrawl",
        "gateway.search:zhihu",
        "gateway.search:zhihu_web",
      ]);
      const nativeEnabled = catalog.sources.some(
        (source) => builtinNativeIds.has(source.id) && source.enabled,
      );
      // A-01：安装/启用并声明能力的新扩展源在自动模式下无需改路由即可参与当前类别；
      // gateway.upstream（DeepSeek）在未配置策略时保持旧并发兼容路径。
      const requestedCategories =
        parsedCategories.normalized.length > 0 ? parsedCategories.normalized : ["general"];
      const extensionSearchEnabled = catalog.sources.some(
        (source) =>
          source.group === "gateway.search" &&
          !builtinNativeIds.has(source.id) &&
          source.enabled &&
          Boolean(source.provider?.runtime) &&
          sourceSupportsCategories(source, requestedCategories),
      );
      const useScheduled =
        hasPolicies ||
        nativeEnabled ||
        extensionSearchEnabled ||
        parsedCategories.sourceFilters.length > 0 ||
        explicitSourceIds.length > 0 ||
        params.signal !== undefined ||
        params.timeoutMs !== undefined ||
        search.request_timeout_ms < searxng.timeout_ms;
      if (useScheduled) {
        const explicit =
          rawEngineRefs.length > 0
            ? {
                sourceIds: explicitSourceIds,
                ...(explicitSearxngEngines.length > 0
                  ? { searxngEngines: explicitSearxngEngines }
                  : {}),
              }
            : undefined;
        return runScheduledSearch({
          params,
          effParams,
          catalog,
          parsed: parsedCategories,
          ...(explicit ? { explicit } : {}),
          tStart,
          metricsCtx,
        });
      }
    }

    // 网关侧文本源（ADR-0014）：类别命中即走 provider，完全不请求 searxng。
    // 注意顺序：在 getSearxngConfig() 之前返回，避免为文本源查询白打一次 searxng /config。
    if (!reverseImage) {
      for (const p of providersForGroup("gateway.search")) {
        const runtime = p.runtime;
        if (!runtime || runtime.kind !== "search") continue;
        if (!p.available(providerCtx)) continue;
        if (p.enabled && !p.enabled(providerCtx)) continue;
        const plan = runtime.plan(params.categories, providerCtx);
        if (!plan) continue;
        return searchGatewaySource(p, runtime, effParams, plan, tStart, metricsCtx);
      }
      // C-02：已注册自有类别的所属源（含运行期实现）即使在禁用/不可用时也不得
      // 静默降级成 SearXNG 通用搜索；仅无运行期实现的纯元数据 provider 保留旧兼容行为。
      const ownedCatalog = legacyCatalog;
      if (ownedCatalog && effParams.categories) {
        const parsedOwned = parseCategories(
          effParams.categories,
          ownedCatalog.sources.map((source) => source.id),
        );
        const owned = parsedOwned.normalized
          .map((category) => ownedCatalog.categoryByName.get(category))
          .filter((entry): entry is NonNullable<typeof entry> => entry?.kind === "owned" && Boolean(entry.owner))
          .filter((entry) => {
            const owner = ownedCatalog.byId.get(entry.owner!);
            return Boolean(owner?.provider?.runtime);
          });
        if (owned.length > 0) {
          const entry = owned[0]!;
          const owner = ownedCatalog.byId.get(entry.owner!)!;
          const reason = owner.skipReason ?? (owner.enabled ? "unavailable" : "disabled");
          const code =
            reason === "missing_credentials" || reason === "unavailable"
              ? ErrorCodes.SEARCH_AUTH_REQUIRED
              : ErrorCodes.SEARCH_UPSTREAM;
          const reasonText =
            reason === "missing_credentials"
              ? "未配置凭据"
              : reason === "disabled"
                ? "已禁用"
                : "不可用";
          metricsCtx.extra.category = entry.name;
          metricsCtx.extra.categories = parsedOwned.normalized;
          metricsCtx.extra.resultLimit = Math.min(
            effParams.numResults ?? search.max_results,
            search.max_results_cap,
          );
          metricsCtx.extra.sourceMetrics = [
            {
              sourceId: owner.id,
              role: "explicit",
              planned: true,
              called: false,
              status: "skipped",
              skipReason: reason,
            },
          ];
          metricsCtx.extra.outcome = outcomeForCode(code);
          metricsCtx.extra.errorCode = code;
          metricsCtx.extra.finalCount = 0;
          metricsCtx.extra.resultSources = [];
          return {
            ok: false,
            code,
            text: withCode(
              code,
              `搜索失败：${owner.displayName} 是类别 ${entry.name} 的所属源，但当前${reasonText}；不会改用通用搜索。`,
            ),
          };
        }
      }
    }

    // 通用上游（ADR-0023）：仅 general 查询、无显式 engines、query 非空、非反向图搜时参与。
    // `enabled` 缺省视为 true；启用但 `available()` 为 false（缺 API key）→ 记下来，
    // 末尾提示且本次结果不写缓存（结果不完整）。
    const candidateUpstreams =
      !reverseImage && effParams.query !== "" && usesGeneralUpstream(effParams)
        ? providersForGroup("gateway.upstream").filter((p) => p.runtime?.kind === "upstream")
        : [];
    const enabledUpstreams = candidateUpstreams.filter((p) => p.enabled?.(providerCtx) ?? true);
    const activeUpstreams = enabledUpstreams.filter((p) => p.available(providerCtx));
    const unavailableUpstreams = enabledUpstreams.filter((p) => !p.available(providerCtx));

    const searxngConfig = await getSearxngConfig();
    const enabled = searxngConfig?.engines;
    // 显式 engines/categories 与 /config 不符 → 参数错误（取不到配置时保持旧行为）。
    // 网关自管类别按当前已注册 provider 动态收集，只有请求确实带类别时才调用 routing()。
    const gatewayCategories =
      splitList(effParams.categories).length > 0
        ? collectGatewayCategories(search, providerCtx, logger)
        : undefined;
    const invalid = validateExplicitFilters(effParams, searxngConfig);
    if (invalid) return invalid;
    const quota = await getQuota();
    const batches = planEngineBatches(effParams, search, enabled, quota);
    // 单一上限（search.max_results_cap）：agent 请求超过即按上限截断，不报错；
    // 渲染时据 cappedAt/availableCount 在末尾附加说明。
    const requested = params.numResults ?? search.max_results;
    const limit = Math.min(requested, search.max_results_cap);
    // 本地图请求绕开搜索缓存：同一路径的文件内容随时会变，缓存会给出错的结果
    const cacheable = !effParams.imagePath;
    // 参与的通用上游 id 进缓存键：开关/密钥变化后不会复用另一组上游的结果
    const upstreamTag = activeUpstreams
      .map((p) => p.id)
      .sort()
      .join(",");
    const key = cacheKey(effParams, batches.map((b) => b.engines), corpus?.namespace ?? "", upstreamTag);
    const cached = cacheable ? cache.getEntry<SearchCacheMeta>(key) : undefined;
    if (cached !== undefined) {
      const meta = cached.meta;
      logger.debug(`search cache hit: "${params.query}"`);
      metricsCtx.extra.resultLimit = limit;
      metricsCtx.extra.queueMs = 0;
      metricsCtx.extra.routeMs = 0;
      metricsCtx.extra.filterMs = 0;
      metricsCtx.extra.fusionMs = 0;
      metricsCtx.extra.semanticMs = 0;
      metricsCtx.extra.semanticStatus = "disabled";
      metricsCtx.extra.finalCount = meta?.finalCount ?? 0;
      metricsCtx.extra.resultSources = meta ? [...meta.resultSources] : [];
      metricsCtx.extra.localOnly = meta?.localOnly ?? false;
      metricsCtx.extra.incomplete = false;
      metricsCtx.extra.cacheStatus = "hit";
      metricsCtx.extra.outcome = "cache_hit";
      emitMetrics(metricsCtx, {
        query: params.query,
        cacheHit: true,
        totalMs: performance.now() - tStart,
        preMs: performance.now() - tStart,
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
      });
      return { ok: true, text: cached.value, cacheHit: true };
    }

    // 本地图片：读取 + 三重校验（常规文件 / 大小 / magic bytes 是图片），
    // 失败直接返回明确错误，不进后续流程（ADR-0011）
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

    const tQueue = performance.now();
    const release = await sem.acquire();
    const acquired = performance.now();
    const preMs = acquired - tStart;
    const queueMs = acquired - tQueue;
    // 通用上游（ADR-0023）：与 searxng 并发启动（在信号量之后、批次之前），
    // 每个 promise 用 catch 兜底成结构化失败，绝不抛裸异常。
    const generalTasks = activeUpstreams.map((p) => {
      const runtime = p.runtime as GatewayUpstreamRuntime;
      const fail = (err: unknown): GatewaySearchResult => ({
        ok: false,
        error: { kind: "network", message: err instanceof Error ? err.message : String(err) },
        latencyMs: 0,
      });
      let promise: Promise<GatewaySearchResult>;
      try {
        promise = runtime
          .search(
            effParams.query,
            {
              limit,
              minScore: params.minScore,
              language: effParams.language,
              safeSearch: effParams.safeSearch,
            },
            providerCtx,
          )
          .catch(fail);
      } catch (err) {
        // provider 同步抛错（不是 rejected promise）也按失败处理
        promise = Promise.resolve(fail(err));
      }
      promise.catch(() => undefined);
      return { provider: p, promise };
    });
    // 语义层：query 向量不依赖候选 → 先起 Promise，与上游 searxng 召回 overlap（省一次串行等待）。
    // provider/corpus 缺一即无语义层，无需发起；图片查询不走语义层（见 selectImageResults）；
    // catch 兜底避免未被消费时产生 unhandled rejection。
    let queryEmbed: Promise<EmbedResult> | undefined;
    if (provider && corpus && !imageQuery) {
      queryEmbed = provider.embed([params.query], "query");
      queryEmbed.catch(() => undefined);
    }
    // 反向图搜（ADR-0010/0012）：网关侧附加源与 searxng 并发。
    // 图有两个来源：query 里的图片 URL（URL 输入），或本地文件 image_path。
    // 本地文件走 multipart 直传（图不外流）；要让 searxng 的 tineye 参与，
    // 还得多一步「发布到公网图床」——TinEye 是从它自己的服务器拉图的。
    const tReverse = performance.now();
    const imageInput: ImageInput | undefined = localImage
      ? { kind: "bytes", bytes: localImage.bytes, filename: localImage.filename, mime: localImage.mime }
      : imageUrl
        ? { kind: "url", url: imageUrl }
        : undefined;
    // 按 sources 清单并发扇出；未知 / 未启用的源直接忽略，每个源内部都不抛裸异常
    const sourceTasks: Array<{ name: string; promise: Promise<SourceCall> }> = [];
    if (reverseImage && imageInput) {
      for (const name of search.reverse_image.sources) {
        const p = engineProvider("gateway.reverse_image", name);
        const runtime = p?.runtime;
        if (!p || !runtime || runtime.kind !== "reverse_image") continue;
        if (!p.available(providerCtx)) {
          logger.debug(`反向图搜：${name} 未配置/未启用，跳过该源`);
          continue;
        }
        sourceTasks.push({ name, promise: runtime.search(imageInput, providerCtx) });
      }
      for (const t of sourceTasks) t.promise.catch(() => undefined);
    }
    let publish: PublishResult | undefined;
    let publishMs = 0;
    if (localImage && search.reverse_image.publish.enabled) {
      const tPublish = performance.now();
      publish = await publishImage(search.reverse_image.publish.endpoint, search.reverse_image.publish.timeout_ms, localImage);
      publishMs = performance.now() - tPublish;
      logger.debug(`反向图搜：图床发布 ${publish.ok ? "成功" : `失败(${publish.error.kind})`} (${Math.round(publishMs)}ms)`);
    }
    // 发给 searxng 的 query：URL 输入用它自己；本地图用发布到的公网 URL；
    // 本地图且没发布成功 → 没有可给 TinEye 的公网 URL，searxng 这一半跳过。
    const upstreamQuery = localImage ? (publish?.ok ? publish.url : undefined) : effParams.query;
    if (upstreamQuery === undefined) {
      logger.debug("反向图搜：本地图未获得公网 URL，跳过 searxng（tineye 不参与）");
    }
    try {
      // 静默降级：按批次依次查询。**以「本批 rotating 候选是否产出结果」判定成功**：
      // resident 恒有结果，不能作为成功依据（否则会屏蔽 rotating 的换下一家）；
      // rotating 空/未贡献 → 继续下一批；resident 为空时 = 旧行为（非空即止）。
      // 全部批次都无 rotating 贡献时，回退到最后一个有结果的批次（resident 结果仍在）。
      let lastData: SearxngResponse | undefined;
      let lastError: SearchCallError | undefined;
      let latencyMs = 0;
      let upstreamMs = 0;
      let upstreamBatches = 0;
      const batchTimings: SearchMetrics["batchTimings"] = [];

      // 类别感知超时（D18）：science 等类别的引擎更慢，取该类别配置的超时
      const searxngTimeoutMs = resolveSearxngTimeout(effParams, { search, searxng });

      if (upstreamQuery !== undefined) {
        for (const batch of batches) {
          const req: SearchRequest = {
            query: upstreamQuery,
            language: effParams.language,
            safeSearch: effParams.safeSearch,
            categories: effParams.categories,
            engines: batch.engines || undefined,
          };

          upstreamBatches++;
          const tUp = performance.now();
          const result = await searchSearxng(searxng.url, searxngTimeoutMs, req);
          const ms = performance.now() - tUp;
          upstreamMs += ms;
          batchTimings.push({
            engines: batch.engines,
            ms,
            results: result.ok ? result.data.results.length : 0,
            error: result.ok ? undefined : result.error.kind,
          });
          if (!result.ok) {
            lastError = result.error;
            logger.debug(`search engine batch "${batch.engines}" failed (${result.error.kind}), trying next`);
            continue;
          }

          latencyMs += result.latencyMs;
          lastData = result.data;
          if (result.data.results.length === 0) continue;
          if (rotatingContributed(result.data.results, batch.rotating)) break;
          logger.debug(
            `rotating candidate "${batch.rotating.join(",")}" produced no results, trying next batch`,
          );
        }
      }

      // 通用上游（ADR-0023）：searxng 批次结束后统一等待（此前与批次并发）
      const tGeneralWait = performance.now();
      const generalResults = await Promise.all(
        generalTasks.map(async (t) => ({ ...t, result: await t.promise })),
      );
      const generalWaitMs = generalTasks.length ? performance.now() - tGeneralWait : 0;

      // 反向图搜：等所有附加源（与上面的 searxng 批次并发），逐源汇总提示
      const sourceResults = await Promise.all(
        sourceTasks.map(async (t) => ({ name: t.name, result: await t.promise })),
      );
      const reverseMs = performance.now() - tReverse;
      const reverseCount = sourceResults.reduce((n, s) => n + (s.result.ok ? s.result.results.length : 0), 0);
      const notes: string[] = [];
      if (reverseImage && localImage) {
        if (!search.reverse_image.publish.enabled) {
          notes.push(
            "反向图搜：publish 未启用，本地图只走直传的附加源 —— tineye 需要公网可达的图片 URL，未参与。",
          );
        } else if (publish && !publish.ok) {
          notes.push(
            `反向图搜：图床发布失败（${publish.error.kind}），tineye 未参与 —— ${publish.error.message}`,
          );
        } else if (publish?.ok) {
          notes.push(
            `反向图搜：本地图已发布到公网图床（${publish.url}，公网可见、到期由对方删除）。`,
          );
        }
      } else if (reverseImage && !imageUrl) {
        notes.push(
          "反向图搜：query 里没有图片 URL（http/https），且未提供 image_path，已跳过图源；searxng 也只在 query 含图片 URL 时触发 tineye。",
        );
      }
      for (const { name, result } of sourceResults) {
        if (!result.ok) {
          notes.push(`反向图搜：网关侧图源 ${name} 不可用（${result.error.kind}）——${result.error.message}`);
          continue;
        }
        if (result.results.length === 0) {
          const quota =
            result.quotaUsed !== undefined && result.quota !== undefined
              ? `（配额 ${result.quotaUsed}/${result.quota}）`
              : "";
          const rem = result.remaining;
          const remaining =
            rem && (rem.short !== undefined || rem.long !== undefined)
              ? `（剩余 ${rem.short ?? "?"}/30s、${rem.long ?? "?"}/天）`
              : "";
          notes.push(`反向图搜：网关侧图源 ${name} 无匹配${quota}${remaining}。`);
        }
      }

      // 已启用但不可用的源：先记提示，错误路径也能看到。
      for (const p of unavailableUpstreams) {
        logger.warn(`通用上游 ${p.id} 已启用但不可用（未配置 API key），已跳过`);
        notes.push(`${p.displayName} 上游已启用但不可用（未配置 API key）；已跳过。`);
      }

      const data: SearxngResponse = lastData ?? { query: upstreamQuery ?? effParams.query, results: [] };
      const tLocal = performance.now();
      const filter = resolveDomainFilter();
      const shouldBlock = filter.enabled
        ? (host: string) => isBlocked(host, filter.blocked, filter.allowlist)
        : undefined;

      // 通用上游结果先按源内规则清洗（provider 已处理 minScore），
      // 用它判断是否真正贡献候选：全部被过滤时回落单上游路径，保持 searxng 行为不变。
      const cleanedUpstreams: Array<{
        provider: EngineProvider;
        clean: CleanResult;
        latencyMs: number;
      }> = [];
      for (const { provider: p, result } of generalResults) {
        if (!result.ok) continue;
        cleanedUpstreams.push({
          provider: p,
          clean: cleanResults(result.results, {
            maxResultChars: search.max_result_chars,
            minScore: undefined,
            shouldBlock,
          }),
          latencyMs: result.latencyMs,
        });
      }
      const upstreamProvided = cleanedUpstreams.some((x) => x.clean.results.length > 0);

      if (!lastData && reverseCount === 0 && !upstreamProvided) {
        // 上游失败：没有可被清洗的 SearXNG 批次，清洗后条数确定为 0。
        metricsCtx.legacySearxngCleanedCount = 0;
        // 上游失败：报错但尽量附语料召回结果
        const e = lastError ?? { kind: "network" as const, message: "no engine available" };
        // 通用上游失败（ADR-0023）：auth 优先映射为 SEARCH_AUTH_REQUIRED
        const failedGeneral: Array<{ displayName: string; error: GatewaySearchError }> = [];
        for (const { provider: p, result } of generalResults) {
          if (!result.ok) failedGeneral.push({ displayName: p.displayName, error: result.error });
        }
        const searxKind: string | undefined = lastError?.kind;
        const anyAuth = searxKind === "auth" || failedGeneral.some((f) => f.error.kind === "auth");
        const code = anyAuth
          ? ErrorCodes.SEARCH_AUTH_REQUIRED
          : errorCodeForKind(lastError?.kind ?? failedGeneral[0]?.error.kind ?? e.kind);
        let errText = lastError
          ? `搜索失败（searxng ${e.kind}${e.status ? ` ${e.status}` : ""}）：${e.message}\n\n请稍后重试，或更换关键词。`
          : `搜索失败（${e.kind}${e.status ? ` ${e.status}` : ""}）：${e.message}\n\n请稍后重试，或更换关键词。`;
        if (generalTasks.length > 0) {
          // 多上游：错误文本同时点明 searxng 与各通用上游的原因
          const reasons: string[] = [];
          if (lastError) {
            reasons.push(
              `searxng（${lastError.kind}${lastError.status ? ` ${lastError.status}` : ""}）：${lastError.message}`,
            );
          } else {
            reasons.push("searxng：无可用引擎");
          }
          for (const { provider: p, result } of generalResults) {
            reasons.push(
              result.ok
                ? `${p.displayName}：无结果`
                : `${p.displayName}（${result.error.kind}）：${result.error.message}`,
            );
          }
          errText = `搜索失败：${reasons.join("；")}\n\n请稍后重试，或更换关键词。`;
        }
        const noteText = notes.length > 0 ? `\n\n${notes.map((n) => `> ${n}`).join("\n>\n")}` : "";

        metricsCtx.extra.preMs = preMs;
        metricsCtx.extra.queueMs = queueMs;
        metricsCtx.extra.routeMs = 0;
        metricsCtx.extra.filterMs = 0;
        metricsCtx.extra.fusionMs = 0;
        metricsCtx.extra.semanticMs = 0;
        metricsCtx.extra.semanticStatus = !provider || !corpus || imageQuery ? "disabled" : "failed";
        metricsCtx.extra.batchTimings = batchTimings;
        metricsCtx.extra.upstreamBatches = upstreamBatches;
        metricsCtx.extra.upstreamMs = upstreamMs;
        metricsCtx.extra.upstreamWaitMs = upstreamMs;
        metricsCtx.extra.upstreamRaw = 0;
        metricsCtx.extra.resultLimit = limit;
        metricsCtx.extra.cacheStatus = search.cache_ttl_ms <= 0 ? "disabled" : "miss";
        metricsCtx.extra.outcome = outcomeForCode(code);
        metricsCtx.extra.errorCode = code;
        metricsCtx.extra.incomplete = true;
        metricsCtx.extra.finalCount = 0;
        metricsCtx.extra.resultSources = [];
        metricsCtx.extra.generalUpstreams =
          generalTasks.length > 0
            ? generalResults.map(({ provider: p, result }) => ({
                id: p.id,
                ok: result.ok,
                results: result.ok ? result.results.length : 0,
                ms: result.latencyMs,
                error: result.ok ? undefined : result.error.kind,
              }))
            : undefined;

        let recalled: CleanedResult[] = [];
        // 图片查询不混文本语料（语料是文本库，召回条目对图片查询只算噪声）
        if (!imageQuery) {
          try {
            const r = await mergeAndRank(params.query, [], limit, { provider, corpus, recallK, diversity, authority, queryEmbed });
            recalled = r.results;
          } catch (err) {
            logger.warn(`语料召回失败: ${String(err)}`);
          }
        }
        if (recalled.length > 0) {
          metricsCtx.extra.localOnly = true;
          metricsCtx.extra.outcome = "local_only";
          metricsCtx.extra.resultSources = ["corpus"];
          metricsCtx.extra.finalCount = recalled.length;
          return {
            ok: false,
            code,
            text: withCode(code, `${errText}${noteText}\n\n## 结果（本地语料）\n\n${renderResults(recalled)}`),
          };
        }
        return { ok: false, code, text: withCode(code, `${errText}${noteText}`) };
      }

      // 通用上游（ADR-0023）：失败静默降级，逐条提示；已启用但缺 key 的源同样提示
      for (const { provider: p, result } of generalResults) {
        if (result.ok) continue;
        const hint = result.error.kind === "auth" && p.authHint ? ` 处理：${p.authHint}` : "";
        notes.push(
          `${p.displayName} 上游不可用（${result.error.kind}）——${result.error.message}；以下结果不含 ${p.displayName}。${hint}`,
        );
      }
      // searxng 失败但网关侧图源/通用上游有结果 → 降级为部分成功（不报错）
      if (!lastData && upstreamBatches > 0) {
        notes.push(
          upstreamProvided
            ? "searxng 未返回结果，以下结果来自通用上游。"
            : "searxng 未返回结果，以下仅来自网关侧图源。",
        );
      }

      let rawCount: number;
      let engineCounts: Record<string, number>;
      let cleaned: CleanedResult[];
      let blockedCount: number;

      if (upstreamProvided) {
        // 多上游（ADR-0023）：各源原始分不可比 → 源内名次归一化后合并，再按 score × engine_boost 排序。
        // 这里不再调用 rerankResults，避免二次 boost。
        const searxngOrdered = rerank.enabled ? sortByWeightedScore(data.results, {}) : data.results;
        const searxngClean = cleanResults(searxngOrdered, {
          maxResultChars: search.max_result_chars,
          minScore: params.minScore,
          shouldBlock,
        });
        metricsCtx.legacySearxngCleanedCount = searxngClean.results.length;
        const sourceLists: CleanedResult[][] = [rankNormalize(searxngClean.results)];
        blockedCount = searxngClean.blockedCount;

        for (const { clean } of cleanedUpstreams) {
          // provider 已按源内 minScore 过滤（harness 无原始分时不过滤），这里不再做全局 minScore
          blockedCount += clean.blockedCount;
          sourceLists.push(rankNormalize(clean.results));
        }

        const merged = mergeCleanedResults(sourceLists);
        cleaned = sortByWeightedScore(merged, rerank.engine_boost);
        rawCount = merged.length;
        engineCounts = {};
        for (const r of merged) {
          for (const e of resultEngines(r)) engineCounts[e] = (engineCounts[e] ?? 0) + 1;
        }
        // 并发启动：整体耗时取 searxng 与各通用上游的最大值
        latencyMs = Math.max(latencyMs, ...cleanedUpstreams.map((x) => x.latencyMs));
      } else {
        // 多源候选合并：按 URL 去重、引擎归属取并集（ADR-0010/0012）
        let candidates = data.results;
        for (const { result } of sourceResults) {
          if (result.ok && result.results.length > 0) candidates = unionResults(candidates, result.results);
        }
        rawCount = candidates.length;
        engineCounts = {};
        for (const r of candidates) {
          for (const e of resultEngines(r)) engineCounts[e] = (engineCounts[e] ?? 0) + 1;
        }

        const reranked = rerankResults(candidates, {
          enabled: rerank.enabled,
          engineBoost: rerank.engine_boost,
        });
        const cleanOut = cleanResults(reranked, {
          maxResultChars: search.max_result_chars,
          minScore: params.minScore,
          shouldBlock,
        });
        const reverseCandidateContributed = sourceResults.some(
          ({ result }) => result.ok && result.results.length > 0,
        );
        if (!reverseCandidateContributed) {
          metricsCtx.legacySearxngCleanedCount = cleanOut.results.length;
        } else if (data.results.length === 0) {
          // 合并候选全部来自网关侧附加源，SearXNG 洁净条数为 0。
          metricsCtx.legacySearxngCleanedCount = 0;
        } else {
          // SearXNG 与反向图搜附加源在同一批 cleanResults 中合并去重，无法拆分归属：标记缺失，不估算。
          metricsCtx.legacySearxngCleanedCount = undefined;
        }
        cleaned = cleanOut.results;
        blockedCount = cleanOut.blockedCount;
      }
      const localMs = performance.now() - tLocal;

      // 合并语料召回 + 纯语义排序；失败则回退引擎分顺序。
      // 图片查询例外：不 embedding / 不召回 / 不写语料（见 selectImageResults）。
      let ranked: CleanedResult[];
      let semanticTimings: SemanticTimings | null = null;
      let degraded = false;
      let semanticFailed = false;
      // 截断前的候选总数（默认=清洗后候选；语义层返回合并去重后的总数）
      let candidateCount = cleaned.length;
      const tMerge = performance.now();
      if (imageQuery) {
        ranked = selectImageResults(cleaned, limit, diversity);
      } else {
        ranked = cleaned;
        try {
          const merged = await mergeAndRank(params.query, cleaned, limit, { provider, corpus, recallK, diversity, authority, queryEmbed });
          ranked = merged.results;
          semanticTimings = merged.timings ?? null;
          degraded = merged.degraded;
          candidateCount = merged.total;
        } catch (err) {
          logger.warn(`语义重排失败，回退引擎分顺序: ${String(err)}`);
          ranked = cleaned.slice(0, limit);
          degraded = true;
          semanticFailed = true;
        }
      }
      const mergeMs = performance.now() - tMerge;

      const tRender = performance.now();
      // 本地图请求没有 query 文本，标题用文件名代替（避免渲染出空的 `# Search: `）
      const displayQuery = localImage ? `本地图片 ${localImage.filename}` : effParams.query;
      const rendered = renderSearchMarkdown({
        query: displayQuery,
        raw: data,
        results: ranked,
        latencyMs,
        skipped: blockedCount > 0 ? blockedCount : undefined,
        cappedAt: requested > limit ? limit : undefined,
        availableCount: candidateCount,
      });
      // 反向图搜 / 通用上游的降级与无匹配提示（只在这些路径下出现，正常搜索逐字不变）
      let text = notes.length > 0 ? `${rendered}\n\n${notes.map((n) => `> ${n}`).join("\n>\n")}` : rendered;
      // 显式过滤且最终 0 条：补一句说明，避免被误读成「确实没有匹配」
      const filterNote = ranked.length === 0 ? zeroResultFilterNote(effParams) : undefined;
      if (filterNote) text = `${text}\n\n${filterNote}`;
      const categoryNote = unknownCategoryNote(effParams, searxngConfig, gatewayCategories);
      if (categoryNote) text = `${text}\n\n${categoryNote}`;
      const renderMs = performance.now() - tRender;

      const totalMs = performance.now() - tStart;
      const legacySources = new Set<string>();
      const searxngCleanedCount = metricsCtx.legacySearxngCleanedCount;
      const searxngContributed =
        searxngCleanedCount !== undefined
          ? searxngCleanedCount > 0
          : lastData !== undefined && lastData.results.length > 0;
      if (upstreamBatches > 0 && searxngContributed) legacySources.add("searxng");
      if (upstreamProvided) {
        if (searxngContributed) legacySources.add("searxng");
        for (const item of cleanedUpstreams) {
          if (item.clean.results.length > 0) legacySources.add(item.provider.id);
        }
      }
      for (const { name, result } of sourceResults) {
        if (result.ok && result.results.length > 0) legacySources.add(name);
      }
      if (ranked.some((result) => result.origin === "corpus")) legacySources.add("corpus");
      metricsCtx.extra.routeMs = 0;
      metricsCtx.extra.filterMs = localMs;
      metricsCtx.extra.fusionMs = upstreamProvided ? localMs : 0;
      metricsCtx.extra.semanticMs = mergeMs;
      metricsCtx.extra.semanticStatus =
        imageQuery || !provider || !corpus
          ? "disabled"
          : semanticFailed
            ? "failed"
            : degraded
              ? "degraded"
              : "ok";
      metricsCtx.extra.resultLimit = limit;
      metricsCtx.extra.finalCount = ranked.length;
      const sortedLegacySources = [...legacySources].sort();
      metricsCtx.extra.resultSources = sortedLegacySources;
      metricsCtx.extra.cacheStatus = search.cache_ttl_ms <= 0 ? "disabled" : "miss";
      metricsCtx.extra.incomplete =
        unavailableUpstreams.length > 0 ||
        generalResults.some((r) => !r.result.ok) ||
        (generalTasks.length > 0 && lastData === undefined);
      const legacyAllFiltered =
        ranked.length === 0 &&
        cleaned.length === 0 &&
        (rawCount > 0 || blockedCount > 0);
      metricsCtx.extra.outcome =
        ranked.length > 0
          ? !legacySources.size || [...legacySources].every((item) => item === "corpus")
            ? "local_only"
            : "success"
          : legacyAllFiltered
            ? "filtered_empty"
            : metricsCtx.extra.incomplete
              ? "partial_empty"
              : "empty";
      if ([...legacySources].length > 0 && [...legacySources].every((item) => item === "corpus")) {
        metricsCtx.extra.localOnly = true;
      }
      emitMetrics(metricsCtx, {
        query: params.query,
        cacheHit: false,
        totalMs,
        preMs,
        queueMs,
        batchTimings,
        generalWaitMs,
        upstreamMs,
        upstreamBatches,
        upstreamRaw: rawCount,
        engineCounts,
        localMs,
        mergeMs,
        renderMs,
        residualMs: totalMs - preMs - upstreamMs - localMs - mergeMs - renderMs,
        semantic: imageQuery || !provider || !corpus ? null : semanticTimings,
        degraded,
        reverseImage:
          sourceResults.length > 0
            ? {
                sources: sourceResults.map(({ name, result }) => ({
                  name,
                  ok: result.ok,
                  results: result.ok ? result.results.length : 0,
                  ms: result.ok ? result.latencyMs : 0,
                  error: result.ok ? undefined : result.error.kind,
                })),
                ms: reverseMs,
                published: publish ? publish.ok : undefined,
                publishMs: localImage && search.reverse_image.publish.enabled ? publishMs : undefined,
              }
            : undefined,
        generalUpstreams:
          generalTasks.length > 0
            ? generalResults.map(({ provider: p, result }) => ({
                id: p.id,
                ok: result.ok,
                results: result.ok ? result.results.length : 0,
                ms: result.latencyMs,
                error: result.ok ? undefined : result.error.kind,
              }))
            : undefined,
      });

      // 通用上游降级（缺 key / 调用失败 / searxng 失败）时结果不完整，不写缓存。
      // 反向图搜等无通用上游的路径保持原有缓存行为。
      const upstreamDegraded =
        unavailableUpstreams.length > 0 ||
        generalResults.some((r) => !r.result.ok) ||
        (generalTasks.length > 0 && lastData === undefined);
      if (cacheable && !upstreamDegraded) {
        cache.setEntry<SearchCacheMeta>(key, text, {
          finalCount: ranked.length,
          resultSources: [...sortedLegacySources],
          localOnly:
            sortedLegacySources.length > 0 &&
            sortedLegacySources.every((source) => source === "corpus"),
        });
      }
      logger.debug(`search done: "${displayQuery}" (${ranked.length}/${rawCount} results, ${blockedCount} blocked)`);
      return { ok: true, text, cacheHit: false };
    } finally {
      release();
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
      outcome = await runLegacySearch(params, metricsCtx);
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
