import type { SearchCandidate, SearchDisplayItem, SearchPage } from "./provider.js";

/** 内置网页源的构造参数；插件协议不要求网页字段。 */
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

function plainText(value: string | undefined): string {
  if (typeof value !== "string") return "";
  return value.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

export function webSearchResult(hits: readonly WebHit[], latencyMs: number): SearchPage {
  const results: SearchCandidate[] = [];
  const items: SearchDisplayItem[] = [];
  for (const hit of hits) {
    const { url, engine, engines, publishedDate, score, ...view } = hit;
    const title = plainText(hit.title);
    const content = plainText(hit.content);
    if (!url || !URL.canParse(url)) continue;
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) continue;
    if (!title && !hit.imgSrc && !hit.thumbnailSrc) continue;
    const ref = `web@${url}`;
    const key = `web@${normalizeUrlKey(url)}`;
    results.push({
      ref, text: [title, content].filter(Boolean).join(" ") || hit.imgSrc || hit.thumbnailSrc || url,
      ...(ref === key ? {} : { key }),
      ...(score !== undefined ? { score } : {}),
    });
    items.push({
      ...view, title, content,
      engines: engines?.length ? engines : engine ? [engine] : [],
      ...(publishedDate ? { publishedDate } : {}),
    });
  }
  return { ok: true, results, latencyMs, display: { items } };
}
