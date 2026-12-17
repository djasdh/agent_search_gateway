import type { SearchDisplayItem, SearchPage } from "../engines/provider.js";
import { parseRef } from "../engines/ref.js";
import { splitCandidate, unitIdentity, type SearchUnit } from "./candidate.js";

export interface CleanOptions {
  minScore?: number;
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

function blocked(url: string, opts: CleanOptions): boolean {
  const { hostname, pathname } = new URL(url);
  return Boolean(opts.shouldBlock?.(hostname.toLowerCase())) || /sitemap|\.(xml|xlsx?|csv)$/i.test(pathname);
}

/** 原始名次先于过滤确定。仅对网页应用域名策略，正文绝不在清洗阶段截断。 */
export function cleanResults(sourceId: string, page: SearchPage, opts: CleanOptions): CleanResult {
  const seen = new Set<string>();
  const results: CleanedResult[] = [];
  let blockedCount = 0;
  for (const [index, item] of page.results.entries()) {
    const ref = parseRef(item.ref)!;
    const url = ref.pluginId === "web" ? ref.address : undefined;
    if (url && blocked(url, opts)) {
      blockedCount++;
      continue;
    }
    if (opts.minScore !== undefined && item.score !== undefined && item.score < opts.minScore) continue;
    const origin: SearchOrigin = {
      sourceId, rank: index + 1, ref: item.ref,
      ...(item.score !== undefined ? { score: item.score } : {}),
      engines: opts.engines?.[index]?.length ? opts.engines[index] : [opts.sourceName ?? sourceId],
    };
    const display = page.display?.items?.[index];
    for (const unit of splitCandidate(item)) {
      const identity = unitIdentity(unit);
      if (seen.has(identity)) continue;
      seen.add(identity);
      results.push({
        ...unit, origins: [origin], ...(url ? { url } : {}),
        ...(display ? { display } : {}),
      });
    }
  }
  return { results, blockedCount };
}
