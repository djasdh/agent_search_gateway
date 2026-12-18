import { Readable } from "node:stream";
import type { EngineProviderContext } from "../engines/provider.js";
import {
  addNamedSearxngSource,
  buildSourceCatalog,
  lookupSource,
  type SourceCatalog,
  type SourceDescriptor,
} from "../engines/source-catalog.js";
import { isRetiredCommercialSearxngEngine } from "../engines/searxng-policy.js";
import { ErrorCodes } from "../utils/errors.js";
import { parseCategories, type ParsedCategories, type ParsedCategoryToken } from "./categories.js";
import { loadLocalImage, type LocalImage } from "./image-publish.js";
import { extractImageUrl } from "./reverse-image.js";
import {
  buildRoutePlan,
  formatRoutingIssues,
  type RoutePlan,
  type SearchRoutingConfig,
} from "./routing.js";
import {
  canonicalizeCategories,
  canceledOutcome,
  invalidSearchOutcome,
  isHttpUrl,
  isImageQuery,
  isReverseImageQuery,
  isSearchFailure,
  splitList,
  toRoutePlanMetric,
} from "./service-helpers.js";
import type {
  RequestScope,
  SearchFailure,
  SearchParams,
} from "./service-types.js";

// ---- 请求形态：类别、反图与图片输入 ----

interface RequestShape {
  parsed: ParsedCategories;
  category: string;
  categories: string[];
  reverseCategory: string;
  reverseIntent: boolean;
  reverseImage: boolean;
  effParams: SearchParams;
  imageQuery: boolean;
  fileRef?: string;
  imageUrl?: string;
  imagePath?: string;
}

interface RequestBase {
  catalog: SourceCatalog;
  providerCtx: EngineProviderContext;
  shape: RequestShape;
  localImage: LocalImage | undefined;
  query: string;
}

export interface PreparedSearch extends RequestBase {
  plan: RoutePlan;
  requested: number;
  limit: number;
  searxngCategories?: string;
}

function effectiveParams(
  params: SearchParams,
  reverseImage: boolean,
  reverseCategory: string,
): SearchParams {
  const categoriesRaw = reverseImage
    ? canonicalizeCategories(params.categories, reverseCategory)
    : params.categories;
  return categoriesRaw === params.categories ? params : { ...params, categories: categoriesRaw };
}

function reverseFileRef(reverseIntent: boolean, query: string): string | undefined {
  if (reverseIntent && query.startsWith("file@")) return query;
  return undefined;
}

function reverseImageUrl(
  reverseImage: boolean,
  fileRef: string | undefined,
  query: string,
): string | undefined {
  if (!reverseImage || fileRef) return undefined;
  return extractImageUrl(query);
}

function prepareRequestShape(
  params: SearchParams,
  scope: RequestScope,
  catalog: SourceCatalog,
): RequestShape {
  const search = scope.runtime.deps.search;
  const reverseCategory = search.reverse_image.category;
  const parsed = parseCategories(params.categories, catalog.sources.map((source) => source.id));
  const normalized = parsed.normalized.join(",");
  const reverseIntent = isReverseImageQuery(normalized, reverseCategory);
  const reverseImage = search.reverse_image.enabled && reverseIntent;
  const effParams = effectiveParams(params, reverseImage, reverseCategory);
  const categories = parsed.normalized.length > 0 ? parsed.normalized : ["general"];
  const fileRef = reverseFileRef(reverseIntent, effParams.query);
  const imageUrl = reverseImageUrl(reverseImage, fileRef, effParams.query);
  return {
    parsed,
    category: categories[0]!,
    categories,
    reverseCategory,
    reverseIntent,
    reverseImage,
    effParams,
    imageQuery: isImageQuery(normalized, reverseImage ? [reverseCategory] : []),
    fileRef,
    imageUrl,
    imagePath: reverseImage ? effParams.imagePath : undefined,
  };
}

function imageInputConflict(shape: RequestShape): SearchFailure | undefined {
  if (!(shape.imageUrl || shape.fileRef) || !shape.imagePath) return undefined;
  return invalidSearchOutcome("反向图搜：query 里的图片 URL 与 image_path 只能给一个。");
}

function misplacedImagePath(shape: RequestShape): SearchFailure | undefined {
  if (!shape.effParams.imagePath || shape.reverseImage) return undefined;
  const category = shape.reverseCategory || "search_by_image";
  return invalidSearchOutcome(
    `image_path 只在以图搜图时可用：请在 categories 里加上 ${category}（当前该能力可能未启用）。`,
  );
}

function needsReverseQueryValidation(shape: RequestShape): boolean {
  if (!shape.reverseIntent) return false;
  if (shape.imagePath) return false;
  if (shape.fileRef) return false;
  return true;
}

function missingReverseImageUrl(shape: RequestShape): SearchFailure | undefined {
  if (!needsReverseQueryValidation(shape)) return undefined;
  const queryText = (shape.effParams.query ?? "").trim();
  if (queryText === "") return undefined;
  if (isHttpUrl(shape.imageUrl ?? queryText)) return undefined;
  return invalidSearchOutcome(
    "以图搜图需要一个图片 URL 或 image_path（当前 query 不是图片 URL）。请把图片地址直接作为 query，或改用 categories=general 做普通网页搜索。",
  );
}

/** 反向图搜输入校验（顺序与文案保持既有契约）：图来自 query 里的 URL 或 image_path，互斥。 */
function validateReverseRequest(shape: RequestShape): SearchFailure | undefined {
  const conflict = imageInputConflict(shape);
  if (conflict) return conflict;
  const misplaced = misplacedImagePath(shape);
  if (misplaced) return misplaced;
  return missingReverseImageUrl(shape);
}

// ---- 本地图片读取与文件视图 ----

async function loadImageForPlan(
  scope: RequestScope,
  shape: RequestShape,
): Promise<LocalImage | undefined | SearchFailure> {
  if (!shape.imagePath) return undefined;
  const { runtime, metrics, budget } = scope;
  const loaded = await loadLocalImage(
    shape.imagePath,
    runtime.deps.search.reverse_image.local_max_bytes,
    budget.signal,
  );
  if (!loaded.ok) {
    if (budget.canceled) return canceledOutcome("cancelled", budget.totalMs, metrics.extra);
    if (budget.exhausted) return canceledOutcome("budget", budget.totalMs, metrics.extra);
    const errorText = `反向图搜：本地图片不可用（${loaded.error.kind}）——${loaded.error.message}`;
    runtime.logger.debug(errorText);
    return invalidSearchOutcome(errorText);
  }
  runtime.logger.debug(
    `反向图搜：本地图片 ${loaded.image.filename} ${loaded.image.mime} ${loaded.image.size}B`,
  );
  return loaded.image;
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

// ---- 单源入口：源标识解析 ----

function searxngEngineOf(sourceId: string): string | undefined {
  return /^searxng:([^:,]+)$/i.exec(sourceId)?.[1].trim();
}

function singleSourceNameInvalid(name: string, engine: string | undefined): boolean {
  if (name.includes(",")) return true;
  if (!engine) return false;
  return isRetiredCommercialSearxngEngine(engine);
}

function addSingleSearxngSource(catalog: SourceCatalog, engine: string | undefined): void {
  if (!engine) return;
  if (isRetiredCommercialSearxngEngine(engine)) return;
  addNamedSearxngSource(catalog, engine);
}

function singleSourceParams(params: SearchParams, source: SourceDescriptor): SearchParams {
  const category = source.isSearxng ? undefined : source.capabilities[0]?.category;
  return {
    ...params,
    engines: source.id,
    categories: params.categories ?? category,
  };
}

function singleInvalidOutcome(rawSourceId: string): SearchFailure {
  return {
    ok: false,
    code: ErrorCodes.SEARCH_INVALID,
    text: `无效或有歧义的单源标识：${rawSourceId}`,
  };
}

function resolveSinglePlan(
  scope: RequestScope,
  catalog: SourceCatalog,
  params: SearchParams,
): SearchParams | SearchFailure {
  const metric = scope.metrics.single;
  if (!metric) return params;
  const rawSourceId = metric.sourceId;
  const engine = searxngEngineOf(rawSourceId);
  addSingleSearxngSource(catalog, engine);
  const lookupKey = engine ? `searxng:${engine}` : rawSourceId;
  const found = lookupSource(catalog, lookupKey);
  if (!found.ok) return singleInvalidOutcome(rawSourceId);
  if (singleSourceNameInvalid(rawSourceId, engine)) return singleInvalidOutcome(rawSourceId);
  const { source } = found;
  metric.sourceId = source.id;
  metric.role = source.isSearxng ? "searxng" : "explicit";
  return singleSourceParams(params, source);
}

// ---- 源目录诊断与显式选源 ----

function logCatalogDiagnostics(scope: RequestScope, catalog: SourceCatalog): void {
  const { runtime } = scope;
  for (const warning of catalog.warnings) {
    if (runtime.loggedCatalogWarnings.has(warning)) continue;
    runtime.loggedCatalogWarnings.add(warning);
    runtime.logger.warn(`搜索源目录：${warning}`);
  }
  for (const conflict of catalog.conflicts) {
    const key = `${conflict.category}|${conflict.sources.join(",")}|${conflict.reason}`;
    if (runtime.loggedCatalogWarnings.has(key)) continue;
    runtime.loggedCatalogWarnings.add(key);
    runtime.logger.warn(`类别冲突（${conflict.category}）：${conflict.message}`);
  }
}

interface ExplicitAccumulator {
  sourceIds: string[];
  searxngEngines: Set<string>;
  invalidRefs: string[];
  hasExplicit: boolean;
}

function invalidCategoryRef(token: ParsedCategoryToken): string | undefined {
  if (token.sourceId && !token.category) return `限定类别缺少类别 ${token.raw}`;
  if (!token.sourceId && /^gateway\.[^:]+:/i.test(token.raw)) {
    return `限定类别指向未知源 ${token.raw}`;
  }
  if (token.sourceId && token.category.includes(":")) return `限定类别指向未知源 ${token.raw}`;
  return undefined;
}

function addExplicitRef(catalog: SourceCatalog, ref: string, acc: ExplicitAccumulator): void {
  const found = lookupSource(catalog, ref);
  if (found.ok) {
    // 已注册网关源（含别名/短名）一律按网关源解析，类别不符由路由直接报错，不改投同名 SearXNG。
    acc.sourceIds.push(found.source.id);
    return;
  }
  if (found.reason === "ambiguous") {
    acc.invalidRefs.push(`显式指定的源 ${ref} 有歧义：${found.matches.join(", ")}`);
    return;
  }
  if (/^gateway\.|^searxng:\s*$/i.test(ref)) {
    acc.invalidRefs.push(`显式指定了未知源 ${ref}`);
    return;
  }
  const engine = ref.replace(/^searxng:/i, "");
  const named = catalog.byId.get(`searxng:${engine}`);
  if (named?.searxngEngine) {
    acc.sourceIds.push(named.id);
    return;
  }
  acc.searxngEngines.add(engine);
}

/** 显式 engines 解析：已注册网关源直连，其余作为 SearXNG 引擎名校验/透传。 */
function resolveExplicitSelection(
  shape: RequestShape,
  catalog: SourceCatalog,
): ExplicitAccumulator {
  const rawEngineRefs = splitList(shape.effParams.engines);
  const acc: ExplicitAccumulator = {
    sourceIds: [],
    searxngEngines: new Set<string>(),
    invalidRefs: shape.parsed.tokens
      .map(invalidCategoryRef)
      .filter((item): item is string => item !== undefined),
    hasExplicit: rawEngineRefs.length > 0,
  };
  for (const ref of rawEngineRefs) addExplicitRef(catalog, ref, acc);
  return acc;
}

// ---- 路由计划与 SearXNG 透传参数 ----

function collectReverseImageSources(
  catalog: SourceCatalog,
  configured: readonly string[] | undefined,
  enabled: boolean,
): string[] {
  if (!enabled) return [];
  const out: string[] = [];
  for (const name of configured ?? []) {
    const source = catalog.byId.get(`gateway.reverse_image:${name}`);
    if (source && !out.includes(source.id)) out.push(source.id);
  }
  return out;
}

function sourceAllowsEmpty(
  source: SourceCatalog["sources"][number],
  category: string,
): boolean {
  return source.capabilities.some(
    (cap) => cap.category === category && cap.requiresQuery === false,
  );
}

/** 自有类别可声明无需关键词（如热榜）；其它类别保持关键词必填校验（C-02）。 */
function allowsEmptyQuery(catalog: SourceCatalog, categories: readonly string[]): boolean {
  return categories.some(
    (category) =>
      catalog.categoryByName.get(category)?.requiresQuery === false ||
      catalog.sources.some((source) => sourceAllowsEmpty(source, category)),
  );
}

function searxngTokenCategory(token: ParsedCategoryToken): string {
  if (token.sourceId !== "searxng") return token.raw;
  return token.raw.slice(token.sourceId.length + 1);
}

/** 限定名为 `${sourceId}:${category}`：转发给 SearXNG 时去掉源前缀，保留类别原始写法。 */
function searxngRawCategories(shape: RequestShape): string | undefined {
  if (shape.parsed.sourceFilters.length === 0) return shape.effParams.categories;
  const tokens = shape.parsed.tokens.filter(
    (token) => !token.sourceId || token.sourceId === "searxng",
  );
  const joined = tokens.map(searxngTokenCategory).join(",");
  return joined || undefined;
}

// ---- 请求计划主入口 ----

function createProviderContext(scope: RequestScope, params: SearchParams): EngineProviderContext {
  const { runtime } = scope;
  return {
    config: {
      search: runtime.deps.search,
      request: { language: params.language, safeSearch: params.safeSearch },
    },
    secrets: { search: runtime.deps.secrets.search },
    logger: runtime.logger,
  };
}

async function prepareInput(
  scope: RequestScope,
  catalog: SourceCatalog,
  providerCtx: EngineProviderContext,
  params: SearchParams,
): Promise<RequestBase | SearchFailure> {
  const shape = prepareRequestShape(params, scope, catalog);
  const reverseFailure = validateReverseRequest(shape);
  if (reverseFailure) return reverseFailure;
  const loaded = await loadImageForPlan(scope, shape);
  if (loaded !== undefined && isSearchFailure(loaded)) return loaded;
  const localImage = loaded;
  const query = localImage ? `file@${scope.metrics.requestId}` : shape.effParams.query;
  if (localImage || shape.fileRef) {
    providerCtx.files = requestFiles(
      query,
      localImage,
      scope.runtime.searchDeps.files,
      scope.budget.signal,
    );
  }
  logCatalogDiagnostics(scope, catalog);
  scope.metrics.extra.category = shape.category;
  scope.metrics.extra.categories = shape.categories;
  return { catalog, providerCtx, shape, localImage, query };
}

function setInvalidMetrics(scope: RequestScope): void {
  scope.metrics.extra.outcome = "invalid";
  scope.metrics.extra.errorCode = ErrorCodes.SEARCH_INVALID;
}

function selectionFailure(
  scope: RequestScope,
  selection: ExplicitAccumulator,
): SearchFailure | undefined {
  if (selection.invalidRefs.length === 0) return undefined;
  setInvalidMetrics(scope);
  return invalidSearchOutcome(`搜索参数或路由无效：${selection.invalidRefs.join("; ")}`);
}

function planIssuesFailure(scope: RequestScope, plan: RoutePlan): SearchFailure | undefined {
  if (plan.issues.length === 0) return undefined;
  setInvalidMetrics(scope);
  return invalidSearchOutcome(`搜索参数或路由无效：${formatRoutingIssues(plan.issues)}`);
}

function emptyQueryFailure(
  scope: RequestScope,
  catalog: SourceCatalog,
  shape: RequestShape,
  query: string,
): SearchFailure | undefined {
  if (query.trim().length > 0) return undefined;
  if (allowsEmptyQuery(catalog, shape.categories)) return undefined;
  setInvalidMetrics(scope);
  scope.metrics.extra.finalCount = 0;
  scope.metrics.extra.resultSources = [];
  return invalidSearchOutcome("搜索需要一个关键词。");
}

function explicitRouteParam(
  selection: ExplicitAccumulator,
): { explicit?: { sourceIds: string[]; searxngEngines?: string[] } } {
  if (!selection.hasExplicit) return {};
  return {
    explicit: {
      sourceIds: selection.sourceIds,
      ...(selection.searxngEngines.size
        ? { searxngEngines: [...selection.searxngEngines] }
        : {}),
    },
  };
}

function reverseSourcesFor(scope: RequestScope, base: RequestBase): string[] {
  const enabled = base.shape.reverseImage &&
    Boolean(base.localImage || base.shape.fileRef || base.shape.imageUrl);
  return collectReverseImageSources(
    base.catalog,
    scope.runtime.deps.search.reverse_image.sources,
    enabled,
  );
}

function planRoute(
  scope: RequestScope,
  base: RequestBase,
  selection: ExplicitAccumulator,
  reverseImageSources: string[],
): { plan: RoutePlan; routeMs: number } {
  const search = scope.runtime.deps.search;
  const routeInput = {
    categories: base.shape.categories,
    query: base.query,
    catalog: base.catalog,
    routing: search.routing as SearchRoutingConfig,
    ...explicitRouteParam(selection),
    ...(base.shape.parsed.sourceFilters.length > 0
      ? { sourceFilters: base.shape.parsed.sourceFilters }
      : {}),
    ...(reverseImageSources.length > 0 ? { reverseImageSources } : {}),
    fanout: base.shape.effParams.fanout,
    defaultFanout: search.fanout_default,
    allowUnknownPassthrough: true,
  };
  const tRoute = performance.now();
  const plan = buildRoutePlan(routeInput);
  return { plan, routeMs: performance.now() - tRoute };
}

function prepareRoute(
  scope: RequestScope,
  base: RequestBase,
  requested: number,
  limit: number,
): PreparedSearch | SearchFailure {
  const selection = resolveExplicitSelection(base.shape, base.catalog);
  const selectionError = selectionFailure(scope, selection);
  if (selectionError) return selectionError;
  const reverseImageSources = reverseSourcesFor(scope, base);
  const { plan, routeMs } = planRoute(scope, base, selection, reverseImageSources);
  scope.metrics.extra.routeMs = routeMs;
  scope.metrics.extra.routePlan = toRoutePlanMetric(plan);
  const issueError = planIssuesFailure(scope, plan);
  if (issueError) return issueError;
  const queryError = emptyQueryFailure(scope, base.catalog, base.shape, base.query);
  if (queryError) return queryError;
  return {
    ...base,
    plan,
    requested,
    limit,
    searxngCategories: searxngRawCategories(base.shape),
  };
}

export async function prepareSearchPlan(
  scope: RequestScope,
): Promise<PreparedSearch | SearchFailure> {
  const { runtime, metrics, budget } = scope;
  const params = metrics.params;
  const requested = params.numResults ?? runtime.deps.search.max_results;
  const limit = Math.min(requested, runtime.deps.search.max_results_cap);
  metrics.extra.resultLimit = limit;
  metrics.extra.totalBudgetMs = budget.totalMs;
  if (budget.canceled) return canceledOutcome("cancelled", budget.totalMs, metrics.extra);
  const providerCtx = createProviderContext(scope, params);
  const catalog = buildSourceCatalog(providerCtx, {
    reverseCategory: runtime.deps.search.reverse_image.category,
  });
  const singleParams = resolveSinglePlan(scope, catalog, params);
  if (isSearchFailure(singleParams)) return singleParams;
  const base = await prepareInput(scope, catalog, providerCtx, singleParams);
  if (isSearchFailure(base)) return base;
  return prepareRoute(scope, base, requested, limit);
}
