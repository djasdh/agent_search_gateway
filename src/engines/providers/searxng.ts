/** SearXNG 运行适配器：调用原生 HTTP 客户端，并把响应转换为网关搜索协议。 */

import type {
  EngineProviderContext,
  EngineRuntime,
  GatewaySearchError,
  SearchDisplay,
  SearchPage,
} from "../provider.js";
import type { SearchCallError, SearchRequest, SearxngResult } from "../../search/searxng.js";
import { searchSearxng } from "../../search/searxng.js";
import { isRetiredCommercialSearxngEngine } from "../searxng-policy.js";
import { webSearchResult, type WebHit } from "../web.js";

export interface SearxngRuntimeInput {
  url: string;
  timeoutMs: number;
  language?: string;
  safeSearch?: string;
  engines?: string;
  categories?: string;
  onEngines: (labels: string[][]) => void;
}

function failureMessage(err: SearchCallError): string {
  return /searxng/i.test(err.message) ? err.message : `SearXNG：${err.message}`;
}

function retryableHttpStatus(status: number | undefined): boolean {
  return status === 429 || (status ?? 500) >= 500;
}

function httpFailure(err: SearchCallError, message: string): GatewaySearchError {
  return {
    kind: "api",
    message,
    ...(err.status !== undefined ? { status: err.status } : {}),
    retryable: retryableHttpStatus(err.status),
  };
}

function isInvalidFailure(kind: SearchCallError["kind"]): boolean {
  return kind === "invalid_json" || kind === "invalid";
}

function mapSearxngFailure(err: SearchCallError): GatewaySearchError {
  const message = failureMessage(err);
  if (err.kind === "timeout") return { kind: "timeout", message, retryable: true };
  if (isInvalidFailure(err.kind)) return { kind: "invalid", message, retryable: false };
  if (err.kind === "http") return httpFailure(err, message);
  return { kind: "network", message, retryable: true };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function nonEmptyString(value: unknown): string | undefined {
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
  const engine = nonEmptyString(r.engine);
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
  const engine = nonEmptyString(item.engine);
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
  const explicit = nonEmptyString(item.resolution);
  if (explicit !== undefined) return explicit;
  if (!isImage) return undefined;
  return resolutionFrom(item.width, item.height);
}

function hitImageFormat(item: Record<string, unknown>, isImage: boolean): string | undefined {
  const explicit = nonEmptyString(item.img_format);
  if (explicit !== undefined) return explicit;
  if (!isImage) return undefined;
  return nonEmptyString(item.format);
}

function applyImageMetadata(hit: WebHit, item: Record<string, unknown>, isImage: boolean): void {
  const resolution = hitResolution(item, isImage);
  if (resolution !== undefined) hit.resolution = resolution;
  const imgFormat = hitImageFormat(item, isImage);
  if (imgFormat !== undefined) hit.imgFormat = imgFormat;
  const imgSource = nonEmptyString(item.source);
  if (imgSource !== undefined) hit.imgSource = imgSource;
}

function applyImageFields(hit: WebHit, item: Record<string, unknown>): void {
  const imgSrc = nonEmptyString(item.img_src);
  const thumbnailSrc = nonEmptyString(item.thumbnail_src);
  const isImage = imgSrc !== undefined || thumbnailSrc !== undefined;
  if (imgSrc !== undefined) hit.imgSrc = imgSrc;
  if (thumbnailSrc !== undefined) hit.thumbnailSrc = thumbnailSrc;
  applyImageMetadata(hit, item, isImage);
}

function normalizedToken(value: unknown): string | undefined {
  const token = nonEmptyString(value)?.trim().toLowerCase();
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

function configuredReverseCategory(ctx: EngineProviderContext | undefined): string | undefined {
  const config = asRecord(ctx?.config);
  const search = asRecord(config?.search);
  const reverse = asRecord(search?.reverse_image);
  return normalizedToken(reverse?.category);
}

function imageSearchCategories(ctx: EngineProviderContext | undefined): Set<string> {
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
function resultToHit(
  item: Record<string, unknown>,
  imageResult: boolean,
): WebHit {
  const hit: WebHit = {
    url: nonEmptyString(item.url),
    title: nonEmptyString(item.title),
    content: nonEmptyString(item.content),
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
        reported.push(hit.engines ?? []);
      });
      input.onEngines(reported);
      return { ...page, display: responseDisplay(data, page.display?.items) };
    },
  };
}
