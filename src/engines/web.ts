import type { SearchCandidate, SearchDisplayItem, SearchPage } from "./provider.js";

/**
 * 内置网页源的构造参数；插件协议不要求网页字段。
 * imgSrc / thumbnailSrc 仅由内置源在确认结果为图片对象时提供，分别表示原图与缩略图链接；
 * 一般网页配图不应写入这两个字段。
 */
export interface WebHit extends Omit<SearchDisplayItem, "publishedDate"> {
  url?: string;
  score?: number;
  engine?: string;
  publishedDate?: string | null;
}

/** 仅网页源明确声明共享身份时使用，不修改实际读取地址。 */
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

/** 返回可公开读取的 http/https URL；拒绝凭据、非法协议与无法解析的地址。 */
function publicHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (!URL.canParse(value)) return undefined;
  const parsed = new URL(value);
  if (!/^https?:$/.test(parsed.protocol)) return undefined;
  return parsed.username || parsed.password ? undefined : value;
}

/** 图片对象身份：以可靠的原始图片直链规范化后放入独立命名空间，避免与同页网页冲突。 */
function imageIdentityKey(imageUrl: string): string {
  return `web@image:${normalizeUrlKey(imageUrl)}`;
}

function plainText(value: string | undefined): string {
  if (typeof value !== "string") return "";
  return value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

function identityFields(imageUrl: string | undefined, refUrl: string): { key?: string } {
  if (imageUrl !== undefined) return { key: imageIdentityKey(imageUrl) };
  const normalized = normalizeUrlKey(refUrl);
  return normalized === refUrl ? {} : { key: `web@${normalized}` };
}

interface WebFields {
  title: string;
  content: string;
  imgSrc: string | undefined;
  thumbnailSrc: string | undefined;
  imageUrl: string | undefined;
  refUrl: string;
}

function normalizeWebHit(hit: WebHit): WebFields | undefined {
  const title = plainText(hit.title);
  const content = plainText(hit.content);
  const imgSrc = publicHttpUrl(hit.imgSrc);
  const thumbnailSrc = publicHttpUrl(hit.thumbnailSrc);
  const imageUrl = imgSrc ?? thumbnailSrc;
  const refUrl = publicHttpUrl(hit.url) ?? imageUrl;
  if (refUrl === undefined) return undefined;
  if (!title && imageUrl === undefined) return undefined;
  return { title, content, imgSrc, thumbnailSrc, imageUrl, refUrl };
}

function buildResult(hit: WebHit, fields: WebFields): SearchCandidate {
  const { title, content, imageUrl, refUrl } = fields;
  const text = [title, content].filter(Boolean).join(" ");
  const result: SearchCandidate = {
    ref: `web@${refUrl}`,
    text: text || imageUrl || refUrl,
    ...identityFields(imageUrl, refUrl),
  };
  if (hit.score !== undefined) result.score = hit.score;
  return result;
}

function buildDisplay(hit: WebHit, { title, content, imgSrc, thumbnailSrc }: WebFields): SearchDisplayItem {
  const {
    url: _url,
    score: _score,
    engine,
    engines,
    imgSrc: _rawImgSrc,
    thumbnailSrc: _rawThumbnailSrc,
    publishedDate,
    ...view
  } = hit;
  const display: SearchDisplayItem = {
    ...view,
    title,
    content,
    engines: engines?.length ? [...engines] : engine ? [engine] : [],
    ...(publishedDate ? { publishedDate } : {}),
  };
  if (imgSrc !== undefined) display.imgSrc = imgSrc;
  if (thumbnailSrc !== undefined) display.thumbnailSrc = thumbnailSrc;
  return display;
}

/**
 * 把内置源命中转为候选与展示页；onValidHit 只接收通过校验的原始命中，
 * 供内置聚合适配器采集真实权重标签，不从展示数组回读。
 */
export function webSearchResult(
  hits: readonly WebHit[],
  latencyMs: number,
  onValidHit?: (hit: WebHit) => void,
): SearchPage {
  const results: SearchCandidate[] = [];
  const items: SearchDisplayItem[] = [];
  for (const hit of hits) {
    const fields = normalizeWebHit(hit);
    if (!fields) continue;
    results.push(buildResult(hit, fields));
    items.push(buildDisplay(hit, fields));
    onValidHit?.(hit);
  }
  return { ok: true, results, latencyMs, display: { items } };
}
