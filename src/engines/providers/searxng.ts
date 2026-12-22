/**
 * SearXNG 搜索源适配器：每个 `search.sources.<id>` 实例独立持有配置探测、
 * 具名引擎选择、范围约束、结果过滤与错误事实；网关核心只消费统一 Provider 协议。
 */

import type {
  EngineProvider,
  EngineProviderContext,
  EngineRuntime,
  GatewaySearchError,
  GatewaySearchResult,
  SearchDisplay,
  SearchPreparation,
  SourceCapability,
  SourceSearchOptions,
} from "../provider.js";
import type { SearxngSourceSettings } from "../../settings/index.js";
import {
  NATIVE_CATEGORIES,
  normalizeCategory,
} from "../../search/categories.js";
import {
  probeSearxngConfig,
  type SearxngConfigSnapshot,
  type SearxngConfigProbeOutcome,
} from "../../search/searxng-config.js";
import {
  isRetiredCommercialSearxngEngine,
  restrictSearxngRequest,
} from "../searxng-policy.js";
import type { SearchCallError, SearchRequest, SearxngResult } from "../../search/searxng.js";
import { searchSearxng } from "../../search/searxng.js";
import { webSearchResult, type WebHit } from "../web.js";
import { registerEngineLabels } from "../trusted-labels.js";
import { asObject, nonEmptyString, numberOr } from "../values.js";

/** 单次 SearXNG 搜索响应正文上限：5 MiB，超限按 invalid_response 失败。 */
export const SEARXNG_RESPONSE_MAX_BYTES = 5 * 1024 * 1024;

type ErrorCategory = NonNullable<GatewaySearchError["category"]>;

export interface SearxngRuntimeInput {
  url: string;
  timeoutMs: number;
  language?: string;
  safeSearch?: string;
  engines?: string;
  categories?: string;
  maxBytes?: number;
  onEngines?: (labels: string[][]) => void;
}

interface NormalizedSearxngSettings {
  url: string;
  timeoutMs: number;
  displayName?: string;
  description?: string;
  aliases: string[];
}

interface SearxngInstance {
  baseId: string;
  settings: NormalizedSearxngSettings;
  probes: WeakMap<object, Promise<SearxngConfigProbeOutcome>>;
}

const instancesByProvider = new WeakMap<EngineProvider, SearxngInstance>();

function normalizeSearxngSettings(raw: SearxngSourceSettings | Record<string, unknown>): NormalizedSearxngSettings {
  const settings = asObject(raw);
  const rawUrl = nonEmptyString(settings.url) ?? "";
  const timeout = numberOr(settings.timeout_ms, 5000);
  const displayName = nonEmptyString(settings.display_name);
  const description = nonEmptyString(settings.description);
  return {
    url: rawUrl.replace(/\/+$/, ""),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 5000,
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    aliases: Array.isArray(settings.aliases) ? (settings.aliases as string[]) : [],
  };
}

function failureMessage(err: SearchCallError): string {
  return /searxng/i.test(err.message) ? err.message : `SearXNG：${err.message}`;
}

function categorizedMessage(
  category: ErrorCategory,
  message: string,
  hint?: string,
): string {
  return `${message}（${category}${hint ? `；${hint}` : ""}）`;
}

interface FailureSpec {
  kind: GatewaySearchError["kind"];
  category: ErrorCategory;
  retryable: boolean;
  hint?: string;
  networkStage?: string;
}

const HTTP_FAILURE_SPECS: ReadonlyMap<number, FailureSpec> = new Map([
  [401, { kind: "auth", category: "authentication", retryable: false, hint: "请检查凭据或登录配置" }],
  [403, { kind: "api", category: "permission_denied", retryable: false, hint: "请检查权限或套餐" }],
  [408, { kind: "timeout", category: "timeout", retryable: true, hint: "请稍后重试" }],
  [429, { kind: "api", category: "rate_limited", retryable: true, hint: "请稍后重试" }],
  [500, { kind: "api", category: "unavailable", retryable: true, hint: "请稍后重试" }],
  [502, { kind: "api", category: "unavailable", retryable: true, hint: "请稍后重试" }],
  [503, { kind: "api", category: "unavailable", retryable: true, hint: "请稍后重试" }],
  [504, { kind: "timeout", category: "timeout", retryable: true, hint: "请稍后重试" }],
]);

const UNKNOWN_HTTP_SPEC: FailureSpec = {
  kind: "api",
  category: "unknown",
  retryable: false,
  hint: "请稍后重试",
};

const KIND_FAILURE_SPECS: Partial<Record<SearchCallError["kind"], FailureSpec>> = {
  timeout: { kind: "timeout", category: "timeout", retryable: true, hint: "请稍后重试" },
  invalid_json: {
    kind: "invalid",
    category: "protocol_error",
    retryable: false,
    hint: "请检查上游响应或稍后重试",
  },
  invalid_response: {
    kind: "invalid",
    category: "invalid_response",
    retryable: false,
    hint: "请检查上游响应或稍后重试",
  },
  too_large: {
    kind: "invalid",
    category: "invalid_response",
    retryable: false,
    hint: "请检查上游响应或稍后重试",
  },
  invalid: {
    kind: "invalid",
    category: "invalid_request",
    retryable: false,
    hint: "请检查显式引擎或源配置",
  },
  network: {
    kind: "network",
    category: "network",
    retryable: true,
    hint: "请稍后重试",
    networkStage: "request",
  },
};

function categoryForHttpStatus(status: number | undefined): FailureSpec {
  const known = status === undefined ? undefined : HTTP_FAILURE_SPECS.get(status);
  if (known) return known;
  return {
    ...UNKNOWN_HTTP_SPEC,
    retryable: status !== undefined && status >= 500,
  };
}

function buildFailure(base: string, spec: FailureSpec, extra?: Partial<GatewaySearchError>): GatewaySearchError {
  const error: GatewaySearchError = {
    kind: spec.kind,
    message: categorizedMessage(spec.category, base, spec.hint),
    category: spec.category,
    retryable: spec.retryable,
    ...(extra ?? {}),
  };
  if (spec.networkStage !== undefined) error.networkStage = spec.networkStage;
  return error;
}

function httpFailure(err: SearchCallError, base: string): GatewaySearchError {
  const fields = categoryForHttpStatus(err.status);
  const extra: Partial<GatewaySearchError> = {};
  if (err.status !== undefined) extra.status = err.status;
  if (err.retryAfterMs !== undefined) extra.retryAfterMs = err.retryAfterMs;
  return buildFailure(base, fields, extra);
}

function mapSearxngFailure(err: SearchCallError): GatewaySearchError {
  const base = failureMessage(err);
  if (err.kind === "http") return httpFailure(err, base);
  const spec = KIND_FAILURE_SPECS[err.kind] ?? KIND_FAILURE_SPECS.network!;
  return buildFailure(base, spec);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function nonEmptyStringValue(value: unknown): string | undefined {
  return isNonEmptyString(value) ? value : undefined;
}

/** 部分图片引擎只给 width/height 数字，不给 resolution 字符串。 */
function resolutionFrom(width: unknown, height: unknown): string | undefined {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined;
  return `${w} x ${h}`;
}

function rawEngineLabels(r: Record<string, unknown>): string[] {
  const out: string[] = [];
  const engine = nonEmptyStringValue(r.engine);
  if (engine) out.push(engine);
  if (Array.isArray(r.engines)) {
    for (const item of r.engines) {
      if (typeof item === "string" && item.length > 0) out.push(item);
    }
  }
  return out;
}

function itemEngines(item: Record<string, unknown>): string[] {
  if (Array.isArray(item.engines)) return item.engines.filter(isNonEmptyString);
  const engine = nonEmptyStringValue(item.engine);
  return engine ? [engine] : [];
}

function scoreOf(value: unknown): number | undefined {
  if (typeof value !== "number") return undefined;
  return Number.isFinite(value) ? value : undefined;
}

function publishedDateOf(value: unknown): string | null | undefined {
  if (typeof value === "string") return value;
  if (value === null) return null;
  return undefined;
}

function hitResolution(item: Record<string, unknown>, isImage: boolean): string | undefined {
  const explicit = nonEmptyStringValue(item.resolution);
  if (explicit !== undefined) return explicit;
  if (!isImage) return undefined;
  return resolutionFrom(item.width, item.height);
}

function hitImageFormat(item: Record<string, unknown>, isImage: boolean): string | undefined {
  const explicit = nonEmptyStringValue(item.img_format);
  if (explicit !== undefined) return explicit;
  if (!isImage) return undefined;
  return nonEmptyStringValue(item.format);
}

function applyImageMetadata(hit: WebHit, item: Record<string, unknown>, isImage: boolean): void {
  const resolution = hitResolution(item, isImage);
  if (resolution !== undefined) hit.resolution = resolution;
  const imgFormat = hitImageFormat(item, isImage);
  if (imgFormat !== undefined) hit.imgFormat = imgFormat;
  const imgSource = nonEmptyStringValue(item.source);
  if (imgSource !== undefined) hit.imgSource = imgSource;
}

function applyImageFields(hit: WebHit, item: Record<string, unknown>): void {
  const imgSrc = nonEmptyStringValue(item.img_src);
  const thumbnailSrc = nonEmptyStringValue(item.thumbnail_src);
  const isImage = imgSrc !== undefined || thumbnailSrc !== undefined;
  if (imgSrc !== undefined) hit.imgSrc = imgSrc;
  if (thumbnailSrc !== undefined) hit.thumbnailSrc = thumbnailSrc;
  applyImageMetadata(hit, item, isImage);
}

function normalizedToken(value: unknown): string | undefined {
  const token = nonEmptyStringValue(value)?.trim().toLowerCase();
  return token ? token : undefined;
}

function hasImageCategory(category: string | undefined, imageCategories: ReadonlySet<string>): boolean {
  if (!category) return false;
  return category
    .split(/[\s,]+/)
    .some((part) => imageCategories.has(part));
}

function isImageTemplate(template: string | undefined): boolean {
  if (!template) return false;
  return /(^|\/)images(\.html)?$/.test(template);
}

function rawImageMarker(
  item: Record<string, unknown>,
  imageCategories: ReadonlySet<string>,
): boolean | undefined {
  const template = normalizedToken(item.template);
  const category = normalizedToken(item.category);
  if (isImageTemplate(template) || hasImageCategory(category, imageCategories)) return true;
  if (template !== undefined || category !== undefined) return false;
  return undefined;
}

function configuredReverseCategory(ctx: EngineProviderContext): string | undefined {
  const config = asRecord(ctx.config);
  const search = asRecord(config?.search);
  const reverse = asRecord(search?.reverse_image);
  return normalizedToken(reverse?.category);
}

function imageSearchCategories(ctx: EngineProviderContext): Set<string> {
  const categories = new Set(["images", "search_by_image"]);
  const custom = configuredReverseCategory(ctx);
  if (custom) categories.add(custom);
  return categories;
}

function isImageSearchRequest(
  categories: readonly string[],
  imageCategories: ReadonlySet<string>,
): boolean {
  return categories.some((category) => imageCategories.has(category.trim().toLowerCase()));
}

/** 原生 SearXNG 结果 → WebHit（snake_case 转 camelCase，仅图片结果写入图片字段）。 */
function resultToHit(item: Record<string, unknown>, imageResult: boolean): WebHit {
  const hit: WebHit = {
    url: nonEmptyStringValue(item.url),
    title: nonEmptyStringValue(item.title),
    content: nonEmptyStringValue(item.content),
    engines: itemEngines(item),
    score: scoreOf(item.score),
    publishedDate: publishedDateOf(item.publishedDate),
  };
  if (imageResult) applyImageFields(hit, item);
  return hit;
}

/** 响应级元数据的白名单校验由 candidate.ts 承担，这里只保留原生数组字段。 */
function responseDisplay(
  data: Record<string, unknown>,
  items: SearchDisplay["items"],
): SearchDisplay {
  const display: SearchDisplay = { items: items ?? [] };
  if (Array.isArray(data.answers)) {
    display.answers = data.answers as NonNullable<SearchDisplay["answers"]>;
  }
  if (Array.isArray(data.corrections)) {
    display.corrections = data.corrections as string[];
  }
  if (Array.isArray(data.suggestions)) {
    display.suggestions = data.suggestions as string[];
  }
  if (Array.isArray(data.infoboxes)) {
    display.infoboxes = data.infoboxes as NonNullable<SearchDisplay["infoboxes"]>;
  }
  return display;
}

function buildSearchRequest(
  query: string,
  options: { recallLimit?: number },
  input: SearxngRuntimeInput,
): SearchRequest {
  const req: SearchRequest = { query };
  if (input.language !== undefined) req.language = input.language;
  if (input.safeSearch !== undefined) req.safeSearch = input.safeSearch;
  if (input.engines !== undefined) req.engines = input.engines;
  if (input.categories !== undefined) req.categories = input.categories;
  if (options.recallLimit !== undefined) req.recallLimit = options.recallLimit;
  if (input.maxBytes !== undefined) req.maxBytes = input.maxBytes;
  return req;
}

function hasRetiredEngine(record: Record<string, unknown>): boolean {
  return rawEngineLabels(record).some(isRetiredCommercialSearxngEngine);
}

function filterSearxngResults(rawResults: unknown[]): {
  kept: SearxngResult[];
  droppedRetired: boolean;
} {
  const kept: SearxngResult[] = [];
  let droppedRetired = false;
  for (const item of rawResults) {
    const record = asRecord(item);
    if (!record) continue;
    if (hasRetiredEngine(record)) {
      droppedRetired = true;
      continue;
    }
    kept.push(record as SearxngResult);
  }
  return { kept, droppedRetired };
}

function rawResultsOf(data: Record<string, unknown>): unknown[] {
  return Array.isArray(data.results) ? data.results : [];
}

/** 通用调用路径：旧测试与 Provider 共用同一份协议转换、过滤与错误事实映射。 */
export function createSearxngRuntime(input: SearxngRuntimeInput): EngineRuntime {
  return {
    kind: "search",
    async search(query, options, ctx) {
      const req = buildSearchRequest(query, options, input);
      const res = await searchSearxng(input.url, input.timeoutMs, req, options.signal);
      if (!res.ok) {
        return { ok: false, error: mapSearxngFailure(res.error), latencyMs: 0 };
      }

      const data = asRecord(res.data) ?? {};
      const { kept, droppedRetired } = filterSearxngResults(rawResultsOf(data));
      if (droppedRetired) ctx.logger?.warn("SearXNG 返回了已退出的商业引擎结果，请检查实例配置。");
      const imageCategories = imageSearchCategories(ctx);
      const imageRequest = isImageSearchRequest(options.categories, imageCategories);
      const hits = kept.map((item) => resultToHit(item, rawImageMarker(item, imageCategories) ?? imageRequest));
      const reported: string[][] = [];
      const page = webSearchResult(hits, res.latencyMs, (hit) => {
        reported.push([...(hit.engines ?? [])]);
      });
      input.onEngines?.(reported.map((row) => [...row]));
      const result = { ...page, display: responseDisplay(data, page.display?.items) };
      registerEngineLabels(result, reported);
      return result;
    },
  };
}

function searxngCapabilities(ctx: EngineProviderContext): SourceCapability[] {
  const search = asObject(asObject(ctx.config).search);
  const reverse = asObject(search.reverse_image);
  const reverseCategory = normalizeCategory(
    nonEmptyString(reverse.category) ?? "search_by_image",
  );
  const capabilities = new Map<string, SourceCapability>();
  for (const def of NATIVE_CATEGORIES) {
    capabilities.set(def.name, {
      category: def.name,
      requiresQuery: def.requiresQuery,
      multiCategory: true,
      recall: { mode: "page" },
    });
  }
  if (!capabilities.has(reverseCategory)) {
    capabilities.set(reverseCategory, {
      category: reverseCategory,
      requiresQuery: false,
      multiCategory: true,
      recall: { mode: "page" },
    });
  }
  return [...capabilities.values()];
}

function ownNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  if (!record || !Object.hasOwn(record, key)) return undefined;
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function normalizedCategoryTimeout(
  categoryTimeouts: Record<string, unknown>,
  category: string,
): number | undefined {
  const wanted = normalizeCategory(category);
  for (const [key, value] of Object.entries(categoryTimeouts)) {
    if (normalizeCategory(key) !== wanted) continue;
    const configured = positiveNumber(value);
    if (configured !== undefined) return configured;
  }
  return undefined;
}

function categoryTimeoutFor(
  categoryTimeouts: Record<string, unknown>,
  categories: readonly string[],
): number | undefined {
  for (const category of categories) {
    const exact = ownNumber(categoryTimeouts, category);
    if (exact !== undefined) return exact;
    const matched = normalizedCategoryTimeout(categoryTimeouts, category);
    if (matched !== undefined) return matched;
  }
  return undefined;
}

/** 类别优先的 SearXNG 实例超时；服务层再与本次请求预算取最小值。 */
export function searxngTimeoutForCategory(
  settings: { category_timeout_ms?: Record<string, unknown> },
  source: { timeout_ms: number },
  categories: readonly string[],
): number {
  return categoryTimeoutFor(asObject(settings.category_timeout_ms), categories) ?? source.timeout_ms;
}

function sourceTimeoutMs(
  settings: NormalizedSearxngSettings,
  ctx: EngineProviderContext,
  categories: readonly string[],
): number {
  const search = asObject(asObject(ctx.config).search);
  return searxngTimeoutForCategory(
    { category_timeout_ms: asObject(search.category_timeout_ms) },
    { timeout_ms: settings.timeoutMs },
    categories,
  );
}

function responseMaxBytes(ctx: EngineProviderContext): number {
  const fetchConfig = asObject(asObject(ctx.config).fetch);
  const configured = ownNumber(fetchConfig, "max_bytes");
  return configured !== undefined ? Math.floor(configured) : SEARXNG_RESPONSE_MAX_BYTES;
}

function firstStringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function rawCategoriesFor(
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
): string | undefined {
  const request = asObject(asObject(ctx.config).request);
  const fromRequest = firstStringField(request, ["categoriesRaw", "rawCategories", "categories"]);
  if (fromRequest !== undefined) return fromRequest;
  const rawOptions = options as unknown as Record<string, unknown>;
  const fromOptions = firstStringField(rawOptions, ["rawCategories", "categoriesRaw"]);
  if (fromOptions !== undefined) return fromOptions;
  return options.categories.length > 0 ? options.categories.join(",") : undefined;
}

function validateNamedEngine(
  config: SearxngConfigSnapshot | undefined,
  engineName: string,
): string | undefined {
  if (!config) return undefined;
  if (!config.hasEngineList && config.engines.size === 0) return undefined;
  if (config.engines.has(engineName)) return undefined;
  const available = [...config.engines].slice(0, 5).join(", ") || "无";
  return `指定引擎不可用：${engineName}。当前可用：${available}`;
}

interface SelectionResult {
  ok: true;
  engines?: string;
  categories?: string;
}

function selectionFromRestriction(
  restriction: NonNullable<ReturnType<typeof restrictSearxngRequest>>,
  fallbackEngines?: string,
): SelectionResult {
  const selection: SelectionResult = { ok: true };
  if (restriction.engines !== undefined || fallbackEngines !== undefined) {
    selection.engines = restriction.engines ?? fallbackEngines;
  }
  if (restriction.categories !== undefined) selection.categories = restriction.categories;
  return selection;
}

function runtimeInputFor(
  instance: SearxngInstance,
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  timeoutMs: number,
  selection: SelectionResult,
): SearxngRuntimeInput {
  const request = asObject(asObject(ctx.config).request);
  const input: SearxngRuntimeInput = {
    url: instance.settings.url,
    timeoutMs,
    maxBytes: responseMaxBytes(ctx),
  };
  const language = options.language ?? nonEmptyString(request.language);
  const safeSearch = options.safesearch ?? nonEmptyString(request.safeSearch);
  if (language !== undefined) input.language = language;
  if (safeSearch !== undefined) input.safeSearch = safeSearch;
  if (selection.engines !== undefined) input.engines = selection.engines;
  if (selection.categories !== undefined) input.categories = selection.categories;
  return input;
}

function probeFor(
  instance: SearxngInstance,
  ctx: EngineProviderContext,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<SearxngConfigProbeOutcome> {
  const key = ctx as object;
  const existing = instance.probes.get(key);
  if (existing) return existing;
  const pending = probeSearxngConfig(
    instance.settings.url,
    signal,
    timeoutMs,
    instance.baseId,
  );
  instance.probes.set(key, pending);
  return pending;
}

function elapsedSince(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

function probeTimeoutFailure(
  displayName: string,
  sourceId: string,
  timeoutMs: number,
  started: number,
): GatewaySearchResult {
  return {
    ok: false,
    latencyMs: elapsedSince(started),
    error: {
      kind: "timeout",
      message: categorizedMessage(
        "timeout",
        `${displayName} 配置探测超时（>${timeoutMs}ms）`,
        "请稍后重试",
      ),
      source: sourceId,
      category: "timeout",
      retryable: true,
    },
  };
}

function invalidNamedMessage(
  config: SearxngConfigSnapshot | undefined,
  engineName: string,
): string | undefined {
  if (isRetiredCommercialSearxngEngine(engineName)) {
    return "商业引擎已退出 SearXNG，请改用网关原生搜索源";
  }
  return validateNamedEngine(config, engineName);
}

function normalizedReverseCategory(ctx: EngineProviderContext): string {
  const search = asObject(asObject(ctx.config).search);
  const reverse = asObject(search.reverse_image);
  return normalizeCategory(nonEmptyString(reverse.category) ?? "search_by_image");
}

function unknownCategoryTokens(
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  config: SearxngConfigSnapshot,
  extraKnown: readonly string[] = [],
): string[] {
  const known = new Set([...config.categories].map((category) => normalizeCategory(category)));
  known.add(normalizedReverseCategory(ctx));
  for (const category of extraKnown) known.add(normalizeCategory(category));
  const unknown: string[] = [];
  const seen = new Set<string>();
  for (const token of options.categories) {
    const normalized = normalizeCategory(token);
    if (!normalized || known.has(normalized) || seen.has(normalized)) continue;
    seen.add(normalized);
    unknown.push(token.trim());
  }
  return unknown;
}

function categoryNoteFor(
  instance: SearxngInstance,
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  config: SearxngConfigSnapshot | undefined,
  extraKnown: readonly string[] = [],
): string | undefined {
  if (!config || config.categories.size === 0) return undefined;
  const unknown = unknownCategoryTokens(ctx, options, config, extraKnown);
  if (unknown.length === 0) return undefined;
  return `> 注：类别 ${unknown.join(", ")} 未被 ${instance.baseId} 声明，已按普通搜索处理；若为扩展类别，请先安装对应扩展。`;
}

function withCategoryNote(
  instance: SearxngInstance,
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  config: SearxngConfigSnapshot | undefined,
  prepared: SearchPreparation,
  extraKnown: readonly string[] = [],
): SearchPreparation {
  const note = categoryNoteFor(instance, ctx, options, config, extraKnown);
  return note ? { ...prepared, note } : prepared;
}

function normalizedCategorySet(categories: Iterable<string>): Set<string> {
  return new Set([...categories].map((category) => normalizeCategory(category)));
}

/** 按统一规则去重请求类别并收集不被 isSupported 接受的原始写法。 */
function unsupportedCategoryTokens(
  options: SourceSearchOptions,
  isSupported: (normalized: string) => boolean,
): string[] {
  const unsupported: string[] = [];
  const seen = new Set<string>();
  for (const token of options.categories) {
    const normalized = normalizeCategory(token);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (!isSupported(normalized)) unsupported.push(token.trim());
  }
  return unsupported;
}

function namedUnsupportedCategories(
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  config: SearxngConfigSnapshot,
  engineName: string,
): string[] {
  const engineDeclared = config.engineCategories?.get(engineName);
  if (engineDeclared !== undefined) {
    // /config 的 engines[].categories 是该具名引擎的真实支持类别；未声明类别直接拒绝。
    const supported = normalizedCategorySet(engineDeclared);
    return unsupportedCategoryTokens(options, (category) => supported.has(category));
  }
  const known = normalizedCategorySet(config.categories);
  if (known.size > 0) {
    const reverse = normalizedReverseCategory(ctx);
    return unsupportedCategoryTokens(
      options,
      (category) => category === reverse || known.has(category),
    );
  }
  return unsupportedCategoryTokens(options, isNativeCategoryCategory);
}

function isNativeCategoryCategory(category: string): boolean {
  return NATIVE_CATEGORIES.some((def) => def.name === category);
}

function categoriesRequestedExplicitly(ctx: EngineProviderContext): boolean {
  const request = asObject(asObject(ctx.config).request);
  return request.categoriesExplicit !== false;
}

function engineCategoryList(
  config: SearxngConfigSnapshot | undefined,
  engineName: string,
): readonly string[] | undefined {
  if (!config) return undefined;
  return config.engineCategories?.get(engineName);
}

function namedCategoryFailure(
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  config: SearxngConfigSnapshot | undefined,
  engineName: string,
  displayName: string,
): string | undefined {
  if (!config || !categoriesRequestedExplicitly(ctx)) return undefined;
  const unsupported = namedUnsupportedCategories(ctx, options, config, engineName);
  if (unsupported.length === 0) return undefined;
  return `${displayName}：不支持请求类别 ${unsupported.join(", ")}`;
}

function preparedRuntimeFromRestriction(
  instance: SearxngInstance,
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  timeoutMs: number,
  restriction: NonNullable<ReturnType<typeof restrictSearxngRequest>>,
  engineName?: string,
): SearchPreparation {
  const selection = selectionFromRestriction(restriction, engineName);
  const input = runtimeInputFor(instance, ctx, options, timeoutMs, selection);
  return { runtime: createSearxngRuntime(input) };
}

function withCategoryNoteWhenExplicit(
  instance: SearxngInstance,
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  config: SearxngConfigSnapshot | undefined,
  prepared: SearchPreparation,
  explicitCategories: boolean,
  extraKnown?: readonly string[],
): SearchPreparation {
  if (!explicitCategories) return prepared;
  return withCategoryNote(instance, ctx, options, config, prepared, extraKnown);
}

function namedRuntimePreparation(
  instance: SearxngInstance,
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  timeoutMs: number,
  config: SearxngConfigSnapshot | undefined,
  engineName: string,
  displayName: string,
  rawCategories: string | undefined,
): SearchPreparation {
  const invalid = invalidNamedMessage(config, engineName);
  if (invalid) return { invalid: `${displayName}：${invalid}` };
  const categoryFailure = namedCategoryFailure(ctx, options, config, engineName, displayName);
  if (categoryFailure) return { invalid: categoryFailure };
  const restriction = restrictSearxngRequest(config, engineName, rawCategories);
  if (!restriction) {
    return { invalid: `${displayName}：指定引擎不可用：${engineName}` };
  }
  const prepared = preparedRuntimeFromRestriction(
    instance,
    ctx,
    options,
    timeoutMs,
    restriction,
    engineName,
  );
  return withCategoryNoteWhenExplicit(
    instance,
    ctx,
    options,
    config,
    prepared,
    categoriesRequestedExplicitly(ctx),
    engineCategoryList(config, engineName),
  );
}

function aggregateRuntimePreparation(
  instance: SearxngInstance,
  ctx: EngineProviderContext,
  options: SourceSearchOptions,
  timeoutMs: number,
  config: SearxngConfigSnapshot | undefined,
  rawCategories: string | undefined,
): SearchPreparation {
  const restriction = restrictSearxngRequest(config, undefined, rawCategories);
  if (!restriction) return { skipReason: "no_free_engine" };
  const prepared = preparedRuntimeFromRestriction(instance, ctx, options, timeoutMs, restriction);
  return withCategoryNoteWhenExplicit(
    instance,
    ctx,
    options,
    config,
    prepared,
    categoriesRequestedExplicitly(ctx),
  );
}

function fixedRuntime(result: GatewaySearchResult): EngineRuntime {
  return { kind: "search", search: async () => result };
}

/** 单次源调用前预检：共享一次 /config、确认显式范围/免费源、生成范围绑定的 runtime 与未知类别 note。 */
async function prepareSearxngSearch(
  instance: SearxngInstance,
  sourceId: string,
  displayName: string,
  engineName: string | undefined,
  options: SourceSearchOptions,
  ctx: EngineProviderContext,
): Promise<SearchPreparation> {
  const started = performance.now();
  const timeoutMs = sourceTimeoutMs(instance.settings, ctx, options.categories);
  const probeTimeoutMs = timeoutMs > 1 ? timeoutMs - 1 : timeoutMs;
  const probe = await probeFor(instance, ctx, options.signal, probeTimeoutMs);
  if (probe.kind === "timeout") {
    return {
      runtime: fixedRuntime(probeTimeoutFailure(displayName, sourceId, timeoutMs, started)),
    };
  }
  const config = probe.kind === "ok" ? probe.config : undefined;
  const rawCategories = rawCategoriesFor(ctx, options);
  if (engineName !== undefined) {
    return namedRuntimePreparation(
      instance,
      ctx,
      options,
      timeoutMs,
      config,
      engineName,
      displayName,
      rawCategories,
    );
  }
  return aggregateRuntimePreparation(
    instance,
    ctx,
    options,
    timeoutMs,
    config,
    rawCategories,
  );
}

function invalidRuntimeResult(message: string, sourceId: string): GatewaySearchResult {
  return {
    ok: false,
    latencyMs: 0,
    error: {
      kind: "invalid",
      message: categorizedMessage("invalid_request", message, "请检查显式引擎或源配置"),
      source: sourceId,
      category: "invalid_request",
      retryable: false,
    },
  };
}

function noFreeEngineResult(displayName: string, sourceId: string): GatewaySearchResult {
  return {
    ok: false,
    latencyMs: 0,
    error: {
      kind: "api",
      message: categorizedMessage(
        "unavailable",
        `${displayName}：没有符合本次请求的非商业 SearXNG 引擎`,
        "请检查实例启用引擎或类别配置",
      ),
      source: sourceId,
      category: "unavailable",
      retryable: false,
    },
  };
}

async function searchViaProvider(
  instance: SearxngInstance,
  sourceId: string,
  displayName: string,
  engineName: string | undefined,
  query: string,
  options: SourceSearchOptions,
  ctx: EngineProviderContext,
): Promise<GatewaySearchResult> {
  const prepared = await prepareSearxngSearch(
    instance,
    sourceId,
    displayName,
    engineName,
    options,
    ctx,
  );
  if (prepared.runtime) return prepared.runtime.search(query, options, ctx);
  if (prepared.invalid) return invalidRuntimeResult(prepared.invalid, sourceId);
  return noFreeEngineResult(displayName, sourceId);
}

function createInstance(
  baseId: string,
  settings: NormalizedSearxngSettings,
): SearxngInstance {
  return { baseId, settings, probes: new WeakMap<object, Promise<SearxngConfigProbeOutcome>>() };
}

function makeProvider(
  instance: SearxngInstance,
  fullId: string,
  engineName: string | undefined,
): EngineProvider {
  const displayName = engineName
    ? `SearXNG ${engineName}`
    : (instance.settings.displayName ?? `SearXNG (${fullId})`);
  const description = instance.settings.description;
  const aliases = engineName ? [] : instance.settings.aliases;
  const provider: EngineProvider = {
    id: fullId,
    group: "searxng",
    name: fullId,
    kind: "searxng",
    displayName,
    ...(description ? { description } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    account: instance.baseId,
    capabilities: (ctx) => searxngCapabilities(ctx),
    available: () => instance.settings.url.length > 0,
    enabled: () => true,
    timeoutMs: () => instance.settings.timeoutMs,
    prepareSearch: (options, ctx) =>
      prepareSearxngSearch(instance, fullId, displayName, engineName, options, ctx),
    runtime: {
      kind: "search",
      search: (query, options, ctx) =>
        searchViaProvider(instance, fullId, displayName, engineName, query, options, ctx),
    },
  };
  instancesByProvider.set(provider, instance);
  return provider;
}

/** 为一个 `search.sources.<id>` 实例构造真正的 EngineProvider；实例之间完全隔离。 */
export function createSearxngProvider(
  id: string,
  settings: SearxngSourceSettings | Record<string, unknown>,
): EngineProvider {
  const instance = createInstance(id, normalizeSearxngSettings(settings));
  return makeProvider(instance, id, undefined);
}

/** 由已配置的 SearXNG 实例派生具名引擎 Provider（完整 ID 为 `<父源id>:<引擎名>`）。 */
export function createNamedSearxngProvider(
  parent: EngineProvider,
  fullId: string,
  engineName: string,
): EngineProvider | undefined {
  const instance = instancesByProvider.get(parent);
  if (!instance) return undefined;
  if (!engineName || isRetiredCommercialSearxngEngine(engineName)) return undefined;
  return makeProvider(instance, fullId, engineName);
}
