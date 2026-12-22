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

/** 仅保留公开候选字段；分页快照与 Python 桥接共用，不携带出处/展示等内部对象。 */
export function publicCandidate(item: SearchUnit): SearchUnit {
  const { ref, text, key, version, score, range } = item;
  return {
    ref,
    text,
    ...(key !== undefined ? { key } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(score !== undefined ? { score } : {}),
    range: [range[0], range[1]],
  };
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
