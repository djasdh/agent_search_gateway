import { StringCache } from "./string-cache.js";

export type RenderMode = "direct" | "flaresolverr" | "playwright" | "auto";

/** 缓存正文附带的来源元信息；正文本身始终是未按 max_chars/offset 切片的全文。 */
export interface FetchCacheMeta {
  /** 成功抓取时的最终 URL（重定向/插件/渲染后）。 */
  url?: string;
  /** 上游响应体/结构本身已截断，offset 无法继续读取缺失部分。 */
  sourceTruncated?: boolean;
}

export interface FetchCacheHit extends FetchCacheMeta {
  text: string;
}

/** 规范化 URL 作缓存键：去 fragment + 跟踪参数 */
export function normalizeCacheUrl(url: string): string {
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

/**
 * fetch 结果缓存：按「URL + 渲染方式」分键隔离。
 * 不同渲染方式（direct/flaresolverr/playwright）结果不同，分开缓存避免污染。
 */
export class FetchCache {
  private caches: Record<RenderMode, StringCache<FetchCacheMeta>>;

  constructor(maxEntries: number, ttlMs: number) {
    this.caches = {
      direct: new StringCache(maxEntries, ttlMs),
      flaresolverr: new StringCache(maxEntries, ttlMs),
      playwright: new StringCache(maxEntries, ttlMs),
      auto: new StringCache(maxEntries, ttlMs),
    };
  }

  private key(url: string, maxChars?: number): string {
    return `${normalizeCacheUrl(url)}|chars:${maxChars ?? "default"}`;
  }

  get(mode: RenderMode, url: string, maxChars?: number): string | undefined {
    return this.caches[mode].get(this.key(url, maxChars));
  }

  set(mode: RenderMode, url: string, text: string, maxChars?: number): void {
    this.caches[mode].set(this.key(url, maxChars), text);
  }

  getEntry(mode: RenderMode, url: string, maxChars?: number): FetchCacheHit | undefined {
    const hit = this.caches[mode].getEntry(this.key(url, maxChars));
    if (!hit) return undefined;
    return { text: hit.value, ...hit.meta };
  }

  setEntry(
    mode: RenderMode,
    url: string,
    text: string,
    meta?: FetchCacheMeta,
    maxChars?: number,
  ): void {
    this.caches[mode].setEntry(this.key(url, maxChars), text, meta);
  }

  clear(): void {
    for (const c of Object.values(this.caches)) c.clear();
  }
}
