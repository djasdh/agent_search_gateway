import type { SearxngResult } from "./searxng.js";

export interface CleanOptions {
  maxResultChars?: number;
  minScore?: number;
  /** 域名过滤器：(hostname) => boolean，返回 true 表示"丢弃" */
  shouldBlock?: (hostname: string) => boolean;
}

export interface CleanedResult {
  title: string;
  url: string;
  content: string;
  engines: string[];
  /** 网关侧贡献源标识（跨源合并后取并集）。 */
  sources?: string[];
  publishedDate?: string;
  score?: number;
  category?: string;
  /** 图片结果：图片直链（searxng `img_src`）。 */
  imgSrc?: string;
  /** 图片结果：缩略图直链（searxng `thumbnail_src`）。 */
  thumbnailSrc?: string;
  /** 图片结果：分辨率，形如 `1920 x 1080`。 */
  resolution?: string;
  /** 图片结果：图片格式（png/jpg/...）。 */
  imgFormat?: string;
  /** 图片结果：来源标注（searxng `source`）。 */
  imgSource?: string;
  /** 结果来源：上游或本地语料召回，由语义层标注。 */
  origin?: "upstream" | "corpus";
  /** 语料条目的抓取时间（corpus 来源才有）。 */
  fetchedAt?: number;
}

/** 取非空字符串字段（searxng 字段可能缺失或为其它类型）。 */
function optionalString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * 是否图片结果：searxng 图片类结果带 `img_src`/`thumbnail_src`（`category=images`）。
 * 图片结果没有可嵌入的正文，且只属于图片查询——判定用于排序与语料隔离。
 */
export function isImageResult(r: Pick<CleanedResult, "imgSrc" | "thumbnailSrc" | "category">): boolean {
  return !!r.imgSrc || !!r.thumbnailSrc || r.category === "images";
}

/** 取单条上游结果归属的引擎名（searxng 单引擎用 `engine`，多引擎合并用 `engines[]`）。 */
export function resultEngines(r: Pick<SearxngResult, "engine" | "engines">): string[] {
  const out: string[] = [];
  if (typeof r.engine === "string" && r.engine.length > 0) out.push(r.engine);
  if (Array.isArray(r.engines)) {
    for (const e of r.engines) if (typeof e === "string" && e.length > 0) out.push(e);
  }
  return out;
}

/** 规范化 URL 用于去重：去 fragment，去掉常见跟踪参数。 */
export function normalizeUrlKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    for (const p of ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]) {
      u.searchParams.delete(p);
    }
    return u.toString();
  } catch {
    return url;
  }
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function truncate(s: string, max: number): string {
  if (max <= 0 || s.length <= max) return s;
  return s.slice(0, max) + "…";
}

/**
 * 图片结果的分辨率兜底：部分图片源（searxng 的 tineye 引擎）只给 `width`/`height`
 * 数字，不给 `resolution` 字符串 → 组装成 searxng 同形的 `宽 x 高`。
 */
function resolutionFrom(width: unknown, height: unknown): string | undefined {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined;
  return `${w} x ${h}`;
}

/**
 * 文件型垃圾检测：sitemap/数据接口 XML/办公数据文件等非人类阅读页面。
 * 搜索引擎（尤其 google cse）常把这些塞进结果里，对一般查询都没用。
 * 刻意不挡 PDF/.doc/.ppt——论文、文档、演示在不少场景里是有价值结果。
 */
const FILE_JUNK_EXT = new Set([".xml", ".xlsx", ".xls", ".csv"]);
function isFileJunkUrl(u: URL): boolean {
  const path = u.pathname.toLowerCase();
  if (path.includes("sitemap")) return true;
  const m = path.match(/\.([a-z0-9]{2,6})$/);
  if (m && FILE_JUNK_EXT.has(m[0])) return true;
  return false;
}

export interface CleanResult {
  results: CleanedResult[];
  /** 因广告/垃圾域名过滤丢弃的数量（不含切片/去重） */
  blockedCount: number;
}

/**
 * 清洗链：
 *   过滤空字段/非法 URL → 域名黑名单（shouldBlock）→ 去重 → HTML 实体 → 截断
 *   → min_score 过滤。
 * 不再做 num_results 切片——切片由服务层在合并/排序之后统一负责。
 */
export function cleanResults(results: SearxngResult[], opts: CleanOptions): CleanResult {
  const seen = new Set<string>();
  const out: CleanedResult[] = [];
  let blockedCount = 0;

  for (const r of results) {
    const url = r.url ?? "";
    const title = (r.title ?? "").trim();
    const imgSrc = optionalString(r.img_src);
    // 图片结果可能无标题（有直链即可用）；网页结果仍要求标题
    if (!url || (!title && !imgSrc)) continue;

    let u: URL;
    let host: string | null;
    try {
      u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      host = u.hostname.toLowerCase();
    } catch {
      continue;
    }

    if (opts.shouldBlock && opts.shouldBlock(host)) {
      blockedCount += 1;
      continue;
    }

    if (isFileJunkUrl(u)) {
      blockedCount += 1;
      continue;
    }

    const key = normalizeUrlKey(url);
    if (seen.has(key)) continue;
    seen.add(key);

    const engines = Array.isArray(r.engines)
      ? r.engines
      : r.engine
        ? [r.engine]
        : [];
    const sources = Array.isArray(r.sources)
      ? r.sources.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];

    // 图片源字段名不统一：searxng 图片引擎给 `resolution`/`img_format`，
    // tineye（online_url_search）给 `width`/`height`/`format` → 只在图片结果上兜底。
    const thumbSrc = optionalString(r.thumbnail_src);
    const isImage = !!imgSrc || !!thumbSrc;

    out.push({
      title: decodeHtmlEntities(title),
      url,
      content: truncate(decodeHtmlEntities(r.content ?? "").replace(/\s+/g, " ").trim(), opts.maxResultChars ?? 500),
      engines,
      ...(sources.length > 0 ? { sources } : {}),
      publishedDate: r.publishedDate ?? undefined,
      score: r.score,
      category: r.category,
      imgSrc,
      thumbnailSrc: thumbSrc,
      resolution: optionalString(r.resolution) ?? (isImage ? resolutionFrom(r.width, r.height) : undefined),
      imgFormat: optionalString(r.img_format) ?? (isImage ? optionalString(r.format) : undefined),
      imgSource: optionalString(r.source),
    });
  }

  let filtered = out;
  if (opts.minScore !== undefined) {
    const floor = opts.minScore;
    // 无分候选（如 harness / 未提供相似度的插件）不参与 min_score 过滤，避免被当成 0 分误杀。
    filtered = filtered.filter((r) => r.score === undefined || r.score >= floor);
  }
  return { results: filtered, blockedCount };
}
