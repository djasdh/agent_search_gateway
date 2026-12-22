import type { SearchDisplayItem, SearchPage } from "../engines/provider.js";
import { parseRef } from "../engines/ref.js";
import { splitCandidate, unitIdentity, type SearchUnit } from "./candidate.js";

export interface CleanOptions {
  shouldBlock?: (hostname: string) => boolean;
  sourceName?: string;
  /** 仅内置聚合适配器提供真实子引擎，外部展示标签不参与加权。 */
  engines?: string[][];
}

export interface SearchOrigin {
  sourceId: string;
  rank: number;
  ref: string;
  score?: number;
  engines: string[];
}

export interface CleanedResult extends SearchUnit {
  origins: SearchOrigin[];
  /** 仅 web@ 有 URL；私有地址不进入域名策略。 */
  url?: string;
  display?: SearchDisplayItem;
  fusionScore?: number;
  rerankScore?: number;
}

export interface CleanResult {
  results: CleanedResult[];
  blockedCount: number;
}

export interface PublicSearchCandidate {
  ref: string;
  title: string | null;
  url: string | null;
  text: string | null;
  sources: string[];
  engines: string[];
  score: number | null;
  published_at: string | null;
  range?: [number, number];
  version: string | null;
  key: string | null;
  image_url?: string;
  thumbnail_url?: string;
  resolution?: string;
  image_format?: string;
  image_source?: string;
}

function nonEmptyPublicText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function publicScore(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isLineNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function hasUsefulRange(start: number, end: number): boolean {
  return start <= end && (start !== 0 || end !== 0);
}

function publicRange(value: unknown): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [start, end] = value;
  if (!isLineNumber(start) || !isLineNumber(end) || !hasUsefulRange(start, end)) return undefined;
  return [start, end];
}

function stableUniqueStrings(values: Iterable<unknown>): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.trim().length === 0 || seen.has(value)) continue;
    seen.add(value);
    labels.push(value);
  }
  return labels;
}

function uniqueLabels(values: unknown): string[] {
  return Array.isArray(values) ? stableUniqueStrings(values) : [];
}

function sourceIdOf(origin: unknown): string[] {
  if (!origin || typeof origin !== "object") return [];
  const sourceId = (origin as { sourceId?: unknown }).sourceId;
  return typeof sourceId === "string" && sourceId.trim().length > 0 ? [sourceId] : [];
}

function originSources(origins: unknown): string[] {
  return Array.isArray(origins) ? stableUniqueStrings(origins.flatMap(sourceIdOf)) : [];
}

function candidateEngines(origins: unknown): string[] {
  if (!Array.isArray(origins)) return [];
  return uniqueLabels(origins.flatMap((origin) => (
    origin && typeof origin === "object" && Array.isArray((origin as { engines?: unknown }).engines)
      ? (origin as { engines: unknown[] }).engines
      : []
  )));
}

type ImageFieldKey = "image_url" | "thumbnail_url" | "resolution" | "image_format" | "image_source";

function imageFields(entries: readonly (readonly [ImageFieldKey, unknown])[]): Partial<Pick<PublicSearchCandidate, ImageFieldKey>> {
  const fields: Partial<Pick<PublicSearchCandidate, ImageFieldKey>> = {};
  for (const [key, value] of entries) {
    const text = nonEmptyPublicText(value);
    if (text !== null) fields[key] = text;
  }
  return fields;
}

function rawImageFields(display: SearchDisplayItem | undefined): Partial<Pick<PublicSearchCandidate, ImageFieldKey>> {
  if (!display) return {};
  return imageFields([
    ["image_url", display.imgSrc],
    ["thumbnail_url", display.thumbnailSrc],
    ["resolution", display.resolution],
    ["image_format", display.imgFormat],
    ["image_source", display.imgSource],
  ]);
}

function storedImageFields(item: PublicSearchCandidate): Partial<Pick<PublicSearchCandidate, ImageFieldKey>> {
  return imageFields([
    ["image_url", item.image_url],
    ["thumbnail_url", item.thumbnail_url],
    ["resolution", item.resolution],
    ["image_format", item.image_format],
    ["image_source", item.image_source],
  ]);
}

function projectRawCandidate(item: CleanedResult): PublicSearchCandidate {
  const display = item.display;
  const url = nonEmptyPublicText(item.url);
  const range = publicRange(item.range);
  return {
    ref: item.ref,
    title: nonEmptyPublicText(display?.title),
    url,
    text: url !== null ? nonEmptyPublicText(display?.content) : nullableText(item.text),
    sources: originSources(item.origins),
    engines: candidateEngines(item.origins),
    score: publicScore(item.fusionScore ?? item.score),
    published_at: nonEmptyPublicText(display?.publishedDate),
    ...(range ? { range } : {}),
    version: nonEmptyPublicText(item.version),
    key: nonEmptyPublicText(item.key),
    ...rawImageFields(display),
  };
}

function projectStoredCandidate(item: PublicSearchCandidate): PublicSearchCandidate {
  const range = publicRange(item.range);
  return {
    ref: typeof item.ref === "string" ? item.ref : "",
    title: nullableText(item.title),
    url: nullableText(item.url),
    text: nullableText(item.text),
    sources: uniqueLabels(item.sources),
    engines: uniqueLabels(item.engines),
    score: publicScore(item.score),
    published_at: nullableText(item.published_at),
    ...(range ? { range } : {}),
    version: nullableText(item.version),
    key: nullableText(item.key),
    ...storedImageFields(item),
  };
}

function isRawCandidate(item: CleanedResult | PublicSearchCandidate): item is CleanedResult {
  return "origins" in item && Array.isArray(item.origins);
}

/** 仅保留公开候选字段；分页快照与 Python 桥接共用，已投影候选再次投影时保持幂等。 */
export function publicCandidate(item: CleanedResult | PublicSearchCandidate): PublicSearchCandidate {
  return isRawCandidate(item) ? projectRawCandidate(item) : projectStoredCandidate(item);
}

function blocked(url: string, opts: CleanOptions): boolean {
  const { hostname, pathname } = new URL(url);
  return Boolean(opts.shouldBlock?.(hostname.toLowerCase())) || /sitemap|\.(xml|xlsx?|csv)$/i.test(pathname);
}

function webUrl(rawRef: string): string | undefined {
  const ref = parseRef(rawRef)!;
  return ref.pluginId === "web" ? ref.address : undefined;
}

function originEngines(sourceId: string, opts: CleanOptions, index: number): string[] {
  const engines = opts.engines?.[index];
  return engines?.length ? engines : [opts.sourceName ?? sourceId];
}

function makeOrigin(sourceId: string, index: number, item: SearchPage["results"][number], opts: CleanOptions): SearchOrigin {
  return {
    sourceId,
    rank: index + 1,
    ref: item.ref,
    ...(item.score !== undefined ? { score: item.score } : {}),
    engines: originEngines(sourceId, opts, index),
  };
}

function appendUnits(
  results: CleanedResult[],
  seen: Set<string>,
  item: SearchPage["results"][number],
  origin: SearchOrigin,
  url: string | undefined,
  display: SearchDisplayItem | null | undefined,
): void {
  for (const unit of splitCandidate(item)) {
    const identity = unitIdentity(unit);
    if (seen.has(identity)) continue;
    seen.add(identity);
    results.push({
      ...unit,
      origins: [origin],
      ...(url ? { url } : {}),
      ...(display ? { display } : {}),
    });
  }
}

/** 原始名次先于过滤确定。仅对网页应用域名策略，正文绝不在清洗阶段截断。 */
export function cleanResults(sourceId: string, page: SearchPage, opts: CleanOptions): CleanResult {
  const seen = new Set<string>();
  const results: CleanedResult[] = [];
  let blockedCount = 0;
  for (const [index, item] of page.results.entries()) {
    const url = webUrl(item.ref);
    if (url && blocked(url, opts)) {
      blockedCount++;
      continue;
    }
    appendUnits(results, seen, item, makeOrigin(sourceId, index, item, opts), url, page.display?.items?.[index]);
  }
  return { results, blockedCount };
}
