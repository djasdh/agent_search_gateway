import type { SearchDisplayItem } from "../engines/provider.js";
import { unitIdentity } from "./candidate.js";
import type { CleanedResult } from "./clean.js";

/** 归一化只写融合分，保留每个来源报告的名次和分数。 */
export function rankNormalize(results: readonly CleanedResult[]): CleanedResult[] {
  const n = results.length;
  return results.map((item, index) => ({ ...item, fusionScore: (n - index) / n }));
}

function mergedImageFields(a: SearchDisplayItem, b: SearchDisplayItem): SearchDisplayItem {
  return {
    imgSrc: a.imgSrc || b.imgSrc,
    thumbnailSrc: a.thumbnailSrc || b.thumbnailSrc,
    resolution: a.resolution || b.resolution,
    imgFormat: a.imgFormat || b.imgFormat,
    imgSource: a.imgSource || b.imgSource,
  };
}

function displayImage(a: SearchDisplayItem, b: SearchDisplayItem): SearchDisplayItem {
  // 图片不是同一个资源时，不能把第二张图的尺寸等信息补到第一张图上。
  const imageA = a.imgSrc ?? a.thumbnailSrc;
  const imageB = b.imgSrc ?? b.thumbnailSrc;
  return imageA && imageB && imageA !== imageB ? a : mergedImageFields(a, b);
}

function mergeEngines(a: SearchDisplayItem, b: SearchDisplayItem): string[] {
  return [...new Set([...(a.engines ?? []), ...(b.engines ?? [])])];
}

function mergeDisplay(a?: SearchDisplayItem, b?: SearchDisplayItem): SearchDisplayItem | undefined {
  if (!a || !b) return a ?? b;
  return {
    ...displayImage(a, b), title: a.title || b.title, content: a.content || b.content,
    publishedDate: a.publishedDate || b.publishedDate,
    engines: mergeEngines(a, b),
  };
}

function mergeExisting(existing: CleanedResult, item: CleanedResult): void {
  existing.origins.push(...item.origins);
  existing.display = mergeDisplay(existing.display, item.display);
  const score = item.fusionScore ?? item.score;
  if (score !== undefined) existing.fusionScore = Math.max(existing.fusionScore ?? existing.score ?? score, score);
}

function addCleanedResult(byKey: Map<string, CleanedResult>, item: CleanedResult): void {
  const key = unitIdentity(item);
  const existing = byKey.get(key);
  if (!existing) {
    byKey.set(key, { ...item, origins: [...item.origins] });
    return;
  }
  mergeExisting(existing, item);
}

/** 同一对象的不同版本、不同分段独立命中。输入已按计划顺序排列。 */
export function mergeCleanedResults(lists: readonly CleanedResult[][]): CleanedResult[] {
  const byKey = new Map<string, CleanedResult>();
  for (const list of lists) {
    for (const item of list) addCleanedResult(byKey, item);
  }
  return [...byKey.values()];
}

export function resultEngines(item: CleanedResult): string[] {
  return [...new Set(item.origins.flatMap((origin) => origin.engines))];
}

interface WeightedEntry {
  item: CleanedResult;
  weighted?: number;
  index: number;
}

function originWeightKeys(origin: CleanedResult["origins"][number], engineBoost: Record<string, number>): string[] {
  return Object.hasOwn(engineBoost, origin.sourceId) ? [origin.sourceId] : origin.engines;
}

function weightForOrigins(origins: CleanedResult["origins"], engineBoost: Record<string, number>): number {
  let weight = 1;
  const used = new Set<string>();
  for (const origin of origins) {
    for (const key of originWeightKeys(origin, engineBoost)) {
      if (!used.has(key) && Object.hasOwn(engineBoost, key)) weight *= engineBoost[key];
      used.add(key);
    }
  }
  return weight;
}

function weightedEntry(item: CleanedResult, index: number, engineBoost: Record<string, number>): WeightedEntry {
  const score = item.fusionScore ?? item.score;
  if (score === undefined) return { item, index };
  const weighted = score * weightForOrigins(item.origins, engineBoost);
  return { item: { ...item, rerankScore: weighted }, weighted, index };
}

function compareWeighted(a: WeightedEntry & { weighted: number }, b: WeightedEntry & { weighted: number }): number {
  return b.weighted - a.weighted || a.index - b.index;
}

function isWeighted(entry: WeightedEntry): entry is WeightedEntry & { weighted: number } {
  return entry.weighted !== undefined;
}

function restoreUnscoredPositions(entries: WeightedEntry[], scored: (WeightedEntry & { weighted: number })[]): CleanedResult[] {
  let nextScored = 0;
  return entries.map((entry) => entry.weighted === undefined ? entry.item : scored[nextScored++].item);
}

/**
 * 权重来自已注册源或聚合源内部的真实引擎；同分保持计划和源内顺序。
 * 缺失分不是零：无分候选不参与数值比较，保留在原位；有分候选之间按加权分排序。
 */
export function sortByWeightedScore(results: readonly CleanedResult[], engineBoost: Record<string, number>): CleanedResult[] {
  const entries = results.map((item, index) => weightedEntry(item, index, engineBoost));
  const scored = entries.filter(isWeighted).sort(compareWeighted);
  return restoreUnscoredPositions(entries, scored);
}
