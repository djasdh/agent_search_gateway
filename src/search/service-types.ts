import type { DomainFilter } from "../filter/domain-filter.js";
import type { EngineProviderContext, SearchDisplay, SearchScope } from "../engines/provider.js";
import type { Logger } from "../logger.js";
import type { FetchSettings, RerankSettings, SearchSettings, Secrets, Settings } from "../settings/index.js";
import type { SourceState } from "../sources/state.js";
import { ErrorCodes } from "../utils/errors.js";
import type { Semaphore } from "../utils/semaphore.js";
import type { BillingSummary } from "./billing.js";
import type { RequestBudget } from "./budget.js";
import type { CleanedResult, PublicSearchCandidate } from "./clean.js";
import type { SearchPageStore } from "./page-store.js";
import type { EmbeddingProvider } from "./embedding/provider.js";
import type { SemanticTimings } from "./embedding/semantic.js";
import type { CriticalPathMetric, RoutePlanMetric, SourceExecutionMetric } from "./metrics.js";

export type { SearchScope } from "../engines/provider.js";

export type SearchResultCandidate = CleanedResult | PublicSearchCandidate;

export interface SearchParams {
  query: string;
  /** 显式指定页码时 query 是搜索 ID，不再执行上游搜索。 */
  page?: number;
  language?: string;
  safeSearch?: string;
  categories?: string;
  engines?: string;
  scope?: SearchScope;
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
  /** 可选匹配模式：省略/exact 保持精确；fuzzy 时按能力目录近似解析 engines/categories 并自动生成查询变体。 */
  match?: "fuzzy";
  /** 可选额外查询变体（最多 3 个非空字符串），与原 query 去重后真实多次检索。 */
  variants?: string[];
}

export interface SearchPagination {
  search_id: string;
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  /** 部分源失败/未完成或预算耗尽时为 true；完整结果与正常空命中为 false。 */
  partial?: boolean;
  /** 以下四项仅第一页携带已校验的返回级展示元数据；其它页均为空数组。 */
  answers?: NonNullable<SearchDisplay["answers"]>;
  corrections?: string[];
  suggestions?: string[];
  infoboxes?: NonNullable<SearchDisplay["infoboxes"]>;
}

export interface SearchOutcome<Result = CleanedResult> {
  ok: boolean;
  pagination?: SearchPagination;
  code?: (typeof ErrorCodes)[keyof typeof ErrorCodes];
  text: string;
  /** 与 metrics.incomplete 同口径：本次结果不完整；成功结果始终给出布尔值。 */
  partial?: boolean;
  /** 成功结果的必要提示（纯文本，不含 Markdown 前缀）；随分页快照保存并在翻页时读回。 */
  warnings?: string[];
  /** 普通搜索保留内部命中；显式 page 读取持久化公开候选。 */
  results?: Result[];
}

/** 内部阶段失败结果：ok=false 的 SearchOutcome，可直接作为对外结果返回。 */
export type SearchFailure<Result = CleanedResult> = SearchOutcome<Result> & { ok: false };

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

export type SearchServiceCall = (
  params: SearchParams,
) => Promise<SearchOutcome<SearchResultCandidate>>;

export interface SearchService {
  /** 显式 page 读取持久化公开候选。 */
  search(params: SearchParams & { page: number }): Promise<SearchOutcome<PublicSearchCandidate>>;
  search(params: SearchParams): Promise<SearchOutcome>;
  single(request: SingleSourceRequest): Promise<SingleSourceResult>;
}

/**
 * 广告过滤器来源：固定值（单测/独立使用），或每次搜索时现取。
 * 进程级共享时用 getter，adlist 刷新后所有会话的 searchService 都能看到新过滤器，
 * 不必重建服务和并发闸门。
 */
export type DomainFilterSource = DomainFilter | (() => DomainFilter);

/** 搜索只对本次候选使用向量计算。 */
export interface SearchDeps {
  pageStore?: SearchPageStore;
  embeddingProvider?: EmbeddingProvider | null;
  files?: EngineProviderContext["files"];
  objectPlugins?: ReadonlyMap<string, unknown>;
  /** 结构化耗时打点回调；缺省时仅落一条 debug 日志。 */
  metricsSink?: (metrics: SearchMetrics) => void;
  /** 来源配额/轮询共享状态；省略时由 createSearchService 创建独立内存实例。 */
  sourceState?: SourceState;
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
  billing?: BillingSummary;
}

/** createSearchService 所需设置切片 + 密钥。 */
export interface SearchSettingsDeps {
  search: SearchSettings;
  rerank: RerankSettings;
  secrets: Pick<Secrets, "search">;
  /** 仅供内置适配器读取的必要元数据，不透传整份 fetch 配置给外部插件。 */
  fetch?: Pick<FetchSettings, "max_bytes"> &
    Partial<Pick<FetchSettings, "tavily" | "firecrawl">>;
  /** 仅供 sourcePolicy 读取的扩展配额切片；不得包含扩展私有 config/secrets。 */
  extensions?: Record<string, { quota?: NonNullable<Settings["extensions"][string]["quota"]> }>;
}

/** 单次请求的观测上下文；由 service 创建，随阶段填充。 */
export interface RequestMetricContext {
  requestId: string;
  tStart: number;
  params: SearchParams;
  extra: Partial<SearchMetrics>;
  /** 指定时仅诊断该源，执行到最终单源选择为止。 */
  single?: SourceExecutionMetric;
  singleResultCount?: number;
}

/** 服务级共享运行时（不含请求进度）。 */
export interface SearchRuntime {
  deps: SearchSettingsDeps;
  searchDeps: SearchDeps;
  logger: Logger;
  sem: Semaphore;
  resolveDomainFilter: () => DomainFilter;
  provider: EmbeddingProvider | null;
  diversity: { enabled: boolean; mmrLambda: number; maxPerDomain: number };
  authority: { enabled: boolean; weight: number };
  sourceSemaphores: Map<string, Semaphore>;
  loggedCatalogWarnings: Set<string>;
  metricsSink?: SearchDeps["metricsSink"];
  sourceState: SourceState;
}

/** 一次请求的统一上下文：共享运行时 + 观测指标 + 时间预算。 */
export interface RequestScope {
  runtime: SearchRuntime;
  metrics: RequestMetricContext;
  budget: RequestBudget;
}
