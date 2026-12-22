import { Readable } from "node:stream";
import type { EngineProviderContext } from "../engines/provider.js";
import {
  addNamedSource,
  buildSourceCatalog,
  lookupSource,
  type SourceCatalog,
  type SourceDescriptor,
} from "../engines/source-catalog.js";
import { ErrorCodes } from "../utils/errors.js";
import {
  parseCategories,
  requestedCategoryNames,
  type ParsedCategories,
  type ParsedCategoryToken,
} from "./categories.js";
import { loadLocalImage, type LocalImage } from "./image-publish.js";
import { extractImageUrl } from "./reverse-image.js";
import { resolveFuzzySelection } from "./fuzzy-selection.js";
import {
  bindObjectSearchScope,
  confirmObjectSearchScope,
  scopeSelectionError,
  type ObjectSearchBinding,
} from "./object-scope.js";
import { resolveQueryVariants, validateVariants } from "./query-variants.js";
import { rotatingOrderFor } from "./source-quota.js";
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
  SearchScope,
} from "./service-types.js";

// ---- 请求形态：类别、反图与图片输入 ----

interface RequestShape {
  parsed: ParsedCategories;
  category: string;
  /** 面向源的类别参数（保留原始写法，已去掉源限定前缀）。 */
  categories: string[];
  normalizedCategories: string[];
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
  /** 实际执行的上游查询序列：原文优先，已去重且最多 3 个额外变体。 */
  queries: string[];
  /** 已校验的对象范围；执行时透传为上游 options.scope。 */
  scope?: SearchScope;
}

const INVALID_ADVICE = "请检查请求参数或搜索源配置。";

function invalidRequestMessage(detail: string): string {
  return `${detail}（invalid_request）\n\n${INVALID_ADVICE}`;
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
  const normalizedCategories = parsed.normalized.length > 0 ? parsed.normalized : ["general"];
  const normalized = normalizedCategories.join(",");
  const reverseIntent = isReverseImageQuery(normalized, reverseCategory);
  const reverseImage = search.reverse_image.enabled && reverseIntent;
  const effParams = effectiveParams(params, reverseImage, reverseCategory);
  const rawCategories = requestedCategoryNames(parsed);
  const categories = rawCategories.length > 0 ? rawCategories : normalizedCategories;
  const fileRef = reverseFileRef(reverseIntent, effParams.query);
  const imageUrl = reverseImageUrl(reverseImage, fileRef, effParams.query);
  return {
    parsed,
    category: normalizedCategories[0]!,
    categories,
    normalizedCategories,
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
  if (!isHttpUrl(shape.imageUrl ?? queryText)) {
    return invalidSearchOutcome(
      "以图搜图需要一个图片 URL 或 image_path（当前 query 不是图片 URL）。请把图片地址直接作为 query，或改用 categories=general 做普通网页搜索。",
    );
  }
  return undefined;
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

function singleSourceParams(params: SearchParams, source: SourceDescriptor): SearchParams {
  const category = source.capabilities[0]?.category;
  return {
    ...params,
    engines: source.id,
    categories: params.categories ?? category,
  };
}

function singleInvalidOutcome(rawSourceId: string): SearchFailure {
  return invalidSearchOutcome(
    invalidRequestMessage(`无效或有歧义的单源标识：${rawSourceId}`),
  );
}

function resolveSinglePlan(
  scope: RequestScope,
  catalog: SourceCatalog,
  params: SearchParams,
): SearchParams | SearchFailure {
  const metric = scope.metrics.single;
  if (!metric) return params;
  const rawSourceId = metric.sourceId;
  if (rawSourceId.includes(",")) return singleInvalidOutcome(rawSourceId);
  registerNamedRef(catalog, rawSourceId);
  const found = lookupSource(catalog, rawSourceId);
  if (!found.ok) return singleInvalidOutcome(rawSourceId);
  const { source } = found;
  metric.sourceId = source.id;
  metric.role = "explicit";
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

function registerNamedRef(catalog: SourceCatalog, ref: string): void {
  if (!catalog.byId.has(ref)) addNamedSource(catalog, ref);
}

function addExplicitRef(catalog: SourceCatalog, ref: string, acc: ExplicitAccumulator): void {
  registerNamedRef(catalog, ref);
  const found = lookupSource(catalog, ref);
  if (found.ok) {
    acc.sourceIds.push(found.source.id);
    return;
  }
  if (found.reason === "ambiguous") {
    acc.invalidRefs.push(`显式指定的源 ${ref} 有歧义：${found.matches.join(", ")}`);
    return;
  }
  acc.invalidRefs.push(`显式指定了未知源 ${ref}`);
}

/** 显式 engines 解析：只接受目录中的已注册源或父源支持的具名源。 */
function resolveExplicitSelection(
  shape: RequestShape,
  catalog: SourceCatalog,
): ExplicitAccumulator {
  const rawEngineRefs = splitList(shape.effParams.engines);
  const acc: ExplicitAccumulator = {
    sourceIds: [],
    invalidRefs: shape.parsed.tokens
      .map(invalidCategoryRef)
      .filter((item): item is string => item !== undefined),
    hasExplicit: rawEngineRefs.length > 0,
  };
  for (const ref of rawEngineRefs) addExplicitRef(catalog, ref, acc);
  return acc;
}

// ---- 路由计划与反向图搜源 ----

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

// ---- 请求计划主入口 ----

function createProviderContext(scope: RequestScope, params: SearchParams): EngineProviderContext {
  const { runtime } = scope;
  const fetchMetadata = runtime.deps.fetch
    ? { fetch: { max_bytes: runtime.deps.fetch.max_bytes } }
    : {};
  return {
    config: {
      search: runtime.deps.search,
      request: {
        language: params.language,
        safeSearch: params.safeSearch,
        categoriesExplicit: typeof params.categories === "string" &&
          params.categories.trim().length > 0,
      },
      ...fetchMetadata,
    },
    secrets: { search: runtime.deps.secrets.search },
    logger: runtime.logger,
  };
}

function registerNamedEngineSources(catalog: SourceCatalog, engines: string | undefined): void {
  for (const ref of splitList(engines)) registerNamedRef(catalog, ref);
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
  scope.metrics.extra.categories = shape.normalizedCategories;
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
  return invalidSearchOutcome(
    invalidRequestMessage(`搜索参数或路由无效：${selection.invalidRefs.join("; ")}`),
  );
}

function planIssuesFailure(scope: RequestScope, plan: RoutePlan): SearchFailure | undefined {
  if (plan.issues.length === 0) return undefined;
  setInvalidMetrics(scope);
  return invalidSearchOutcome(
    invalidRequestMessage(`搜索参数或路由无效：${formatRoutingIssues(plan.issues)}`),
  );
}

function emptyQueryFailure(
  scope: RequestScope,
  catalog: SourceCatalog,
  shape: RequestShape,
  query: string,
): SearchFailure | undefined {
  if (query.trim().length > 0) return undefined;
  if (allowsEmptyQuery(catalog, shape.normalizedCategories)) return undefined;
  setInvalidMetrics(scope);
  scope.metrics.extra.finalCount = 0;
  scope.metrics.extra.resultSources = [];
  return invalidSearchOutcome(invalidRequestMessage("搜索需要一个关键词。"));
}

function explicitRouteParam(
  selection: ExplicitAccumulator,
): { explicit?: { sourceIds: string[] } } {
  if (!selection.hasExplicit) return {};
  return { explicit: { sourceIds: selection.sourceIds } };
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
    categories: base.shape.normalizedCategories,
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
    orderRotating: rotatingOrderFor(scope.runtime, base.shape.effParams.recallLimit),
  };
  const tRoute = performance.now();
  const plan = buildRoutePlan(routeInput);
  return { plan, routeMs: performance.now() - tRoute };
}

function queriesFor(base: RequestBase, explicit: readonly string[]): string[] {
  const { shape } = base;
  const allowAuto = !base.localImage && !shape.imageQuery && !shape.reverseImage;
  return resolveQueryVariants({
    query: base.query,
    explicit,
    fuzzy: shape.effParams.match === "fuzzy",
    allowAuto,
  });
}

function scopeSelectionFailure(
  scope: RequestScope,
  base: RequestBase,
  selection: ExplicitAccumulator,
  binding: ObjectSearchBinding | undefined,
): SearchFailure | undefined {
  if (!binding) return undefined;
  const message = scopeSelectionError(
    selection.sourceIds,
    base.shape.parsed.sourceFilters,
    binding,
  );
  if (!message) return undefined;
  setInvalidMetrics(scope);
  return invalidSearchOutcome(invalidRequestMessage(`搜索参数或路由无效：${message}`));
}

function routeSelectionFor(
  selection: ExplicitAccumulator,
  binding: ObjectSearchBinding | undefined,
): ExplicitAccumulator {
  if (!binding) return selection;
  return { sourceIds: [binding.sourceId], invalidRefs: [], hasExplicit: true };
}

function resolveRouteSelection(
  scope: RequestScope,
  base: RequestBase,
  binding: ObjectSearchBinding | undefined,
): { selection: ExplicitAccumulator; failure?: SearchFailure } {
  const selection = resolveExplicitSelection(base.shape, base.catalog);
  const failure =
    selectionFailure(scope, selection) ??
    scopeSelectionFailure(scope, base, selection, binding);
  return { selection, ...(failure ? { failure } : {}) };
}

async function prepareRoute(
  scope: RequestScope,
  base: RequestBase,
  requested: number,
  limit: number,
  explicitVariants: readonly string[],
  binding?: ObjectSearchBinding,
): Promise<PreparedSearch | SearchFailure> {
  const route = resolveRouteSelection(scope, base, binding);
  if (route.failure) return route.failure;
  const routeSelection = routeSelectionFor(route.selection, binding);
  const reverseImageSources = reverseSourcesFor(scope, base);
  const { plan, routeMs } = planRoute(scope, base, routeSelection, reverseImageSources);
  scope.metrics.extra.routeMs = routeMs;
  scope.metrics.extra.routePlan = toRoutePlanMetric(plan);
  const issueError = planIssuesFailure(scope, plan);
  if (issueError) return issueError;
  const queryError = emptyQueryFailure(scope, base.catalog, base.shape, base.query);
  if (queryError) return queryError;
  const scopeFailure = binding ? await confirmObjectSearchScope(scope, binding) : undefined;
  if (scopeFailure) return scopeFailure;
  return {
    ...base,
    plan,
    requested,
    limit,
    queries: queriesFor(base, explicitVariants),
    ...(binding ? { scope: binding.scope } : {}),
  };
}

type Precheck =
  | { ok: true; variants: string[] }
  | { ok: false; failure: SearchFailure };

function precheckRequest(scope: RequestScope, params: SearchParams): Precheck {
  const { budget, metrics } = scope;
  if (budget.canceled) {
    return { ok: false, failure: canceledOutcome("cancelled", budget.totalMs, metrics.extra) };
  }
  const validated = validateVariants(params.variants);
  if (!validated.ok) {
    setInvalidMetrics(scope);
    const failure = invalidSearchOutcome(
      invalidRequestMessage(`搜索参数或路由无效：${validated.message}`),
    );
    return { ok: false, failure };
  }
  return { ok: true, variants: validated.variants };
}

function fuzzySelectionFailure(scope: RequestScope, message: string): SearchFailure {
  setInvalidMetrics(scope);
  return invalidSearchOutcome(
    invalidRequestMessage(`搜索参数或路由无效：${message}`),
  );
}

interface PreparedBasePlan {
  base: RequestBase;
  binding?: ObjectSearchBinding;
}

async function prepareBasePlan(
  scope: RequestScope,
  catalog: SourceCatalog,
  providerCtx: EngineProviderContext,
  params: SearchParams,
): Promise<PreparedBasePlan | SearchFailure> {
  const bound = params.scope === undefined
    ? undefined
    : bindObjectSearchScope(scope, catalog, params.scope);
  if (bound && isSearchFailure(bound)) return bound;
  const base = await prepareInput(scope, catalog, providerCtx, params);
  if (isSearchFailure(base)) return base;
  return { base, ...(bound ? { binding: bound } : {}) };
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
  const precheck = precheckRequest(scope, params);
  if (!precheck.ok) return precheck.failure;
  const providerCtx = createProviderContext(scope, params);
  const catalog = buildSourceCatalog(providerCtx, {
    reverseCategory: runtime.deps.search.reverse_image.category,
  });
  registerNamedEngineSources(catalog, params.engines);
  let effectiveParams = params;
  if (params.match === "fuzzy") {
    const resolved = resolveFuzzySelection(catalog, params);
    if (!resolved.ok) return fuzzySelectionFailure(scope, resolved.message);
    effectiveParams = resolved.params;
  }
  const singleParams = resolveSinglePlan(scope, catalog, effectiveParams);
  if (isSearchFailure(singleParams)) return singleParams;
  const prepared = await prepareBasePlan(scope, catalog, providerCtx, singleParams);
  if (isSearchFailure(prepared)) return prepared;
  return prepareRoute(
    scope,
    prepared.base,
    requested,
    limit,
    precheck.variants,
    prepared.binding,
  );
}
