/** SearXNG 运行适配器：调用原生 HTTP 客户端，并把响应转换为网关搜索协议。 */

import type { EngineRuntime, GatewaySearchError, SearchDisplay } from "../provider.js";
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

function mapSearxngFailure(err: SearchCallError): GatewaySearchError {
  const message = /searxng/i.test(err.message) ? err.message : `SearXNG：${err.message}`;
  if (err.kind === "timeout") return { kind: "timeout", message, retryable: true };
  if (err.kind === "invalid_json" || err.kind === "invalid") {
    return { kind: "invalid", message, retryable: false };
  }
  if (err.kind === "http") {
    return {
      kind: "api",
      message,
      ...(err.status !== undefined ? { status: err.status } : {}),
      retryable: err.status === 429 || (err.status ?? 500) >= 500,
    };
  }
  return { kind: "network", message, retryable: true };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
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

/** 原生 SearXNG 结果 → WebHit（snake_case 转 camelCase，图片字段按原格式兜底）。 */
function resultToHit(item: Record<string, unknown>): WebHit {
  const imgSrc = nonEmptyString(item.img_src);
  const thumbnailSrc = nonEmptyString(item.thumbnail_src);
  const isImage = imgSrc !== undefined || thumbnailSrc !== undefined;
  const engine = nonEmptyString(item.engine);
  const engines = Array.isArray(item.engines)
    ? item.engines.filter((label): label is string => typeof label === "string" && label.length > 0)
    : engine
      ? [engine]
      : [];
  const hit: WebHit = {
    url: nonEmptyString(item.url),
    title: nonEmptyString(item.title),
    content: nonEmptyString(item.content),
    engines,
    score: typeof item.score === "number" && Number.isFinite(item.score) ? item.score : undefined,
    publishedDate:
      typeof item.publishedDate === "string" || item.publishedDate === null
        ? item.publishedDate
        : undefined,
  };
  if (imgSrc !== undefined) hit.imgSrc = imgSrc;
  if (thumbnailSrc !== undefined) hit.thumbnailSrc = thumbnailSrc;
  const resolution =
    nonEmptyString(item.resolution) ?? (isImage ? resolutionFrom(item.width, item.height) : undefined);
  if (resolution !== undefined) hit.resolution = resolution;
  const imgFormat =
    nonEmptyString(item.img_format) ?? (isImage ? nonEmptyString(item.format) : undefined);
  if (imgFormat !== undefined) hit.imgFormat = imgFormat;
  const imgSource = nonEmptyString(item.source);
  if (imgSource !== undefined) hit.imgSource = imgSource;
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

export function createSearxngRuntime(input: SearxngRuntimeInput): EngineRuntime {
  return {
    kind: "search",
    async search(query, options, ctx) {
      const req: SearchRequest = { query };
      if (input.language !== undefined) req.language = input.language;
      if (input.safeSearch !== undefined) req.safeSearch = input.safeSearch;
      if (input.engines !== undefined) req.engines = input.engines;
      if (input.categories !== undefined) req.categories = input.categories;
      if (options.recallLimit !== undefined) req.recallLimit = options.recallLimit;

      const res = await searchSearxng(input.url, input.timeoutMs, req, options.signal);
      if (!res.ok) {
        return { ok: false, error: mapSearxngFailure(res.error), latencyMs: 0 };
      }

      const data = asRecord(res.data) ?? {};
      const rawResults: unknown[] = Array.isArray(data.results) ? data.results : [];
      const kept: SearxngResult[] = [];
      let droppedRetired = false;
      for (const item of rawResults) {
        const record = asRecord(item);
        if (!record) continue;
        if (rawEngineLabels(record).some(isRetiredCommercialSearxngEngine)) {
          droppedRetired = true;
          continue;
        }
        kept.push(record as SearxngResult);
      }
      if (droppedRetired) {
        ctx?.logger?.warn("SearXNG 返回了已退出的商业引擎结果，请检查实例配置。");
      }

      const page = webSearchResult(kept.map((item) => resultToHit(item)), res.latencyMs);
      const result = { ...page, display: responseDisplay(data, page.display?.items) };
      input.onEngines(result.display?.items?.map((item) => item?.engines ?? []) ?? []);
      return result;
    },
  };
}
