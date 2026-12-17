import type { SearchDisplayItem } from "../engines/provider.js";
import { unitIdentity } from "./candidate.js";
import type { CleanedResult } from "./clean.js";

/** 归一化只写融合分，保留每个来源报告的名次和分数。 */
export function rankNormalize(results: readonly CleanedResult[]): CleanedResult[] {
  const n = results.length;
  return results.map((item, index) => ({ ...item, fusionScore: (n - index) / n }));
}

function mergeDisplay(a?: SearchDisplayItem, b?: SearchDisplayItem): SearchDisplayItem | undefined {
  if (!a || !b) return a ?? b;
  const imageA = a.imgSrc ?? a.thumbnailSrc;
  const imageB = b.imgSrc ?? b.thumbnailSrc;
  // 图片不是同一个资源时，不能把第二张图的尺寸等信息补到第一张图上。
  const image = imageA && imageB && imageA !== imageB ? a : {
    imgSrc: a.imgSrc || b.imgSrc, thumbnailSrc: a.thumbnailSrc || b.thumbnailSrc,
    resolution: a.resolution || b.resolution, imgFormat: a.imgFormat || b.imgFormat,
    imgSource: a.imgSource || b.imgSource,
  };
  return {
    ...image, title: a.title || b.title, content: a.content || b.content,
    publishedDate: a.publishedDate || b.publishedDate,
    engines: [...new Set([...(a.engines ?? []), ...(b.engines ?? [])])],
  };
}

/** 同一对象的不同版本、不同分段独立命中。输入已按计划顺序排列。 */
export function mergeCleanedResults(lists: readonly CleanedResult[][]): CleanedResult[] {
  const byKey = new Map<string, CleanedResult>();
  for (const list of lists) {
    for (const item of list) {
      const key = unitIdentity(item);
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...item, origins: [...item.origins] });
        continue;
      }
      existing.origins.push(...item.origins);
      existing.display = mergeDisplay(existing.display, item.display);
      const score = item.fusionScore ?? item.score;
      if (score !== undefined) existing.fusionScore = Math.max(existing.fusionScore ?? existing.score ?? score, score);
    }
  }
  return [...byKey.values()];
}

export function resultEngines(item: CleanedResult): string[] {
  return [...new Set(item.origins.flatMap((origin) => origin.engines))];
}

/**
 * 权重来自已注册源或聚合源内部的真实引擎；同分保持计划和源内顺序。
 * 缺失分不是零：无分候选不参与数值比较，保留在原位；有分候选之间按加权分排序。
 */
export function sortByWeightedScore(results: readonly CleanedResult[], engineBoost: Record<string, number>): CleanedResult[] {
  const entries = results.map((item, index) => {
    let weight = 1;
    const used = new Set<string>();
    for (const origin of item.origins) {
      const keys = Object.hasOwn(engineBoost, origin.sourceId) ? [origin.sourceId] : origin.engines;
      for (const key of keys) {
        if (!used.has(key) && Object.hasOwn(engineBoost, key)) weight *= engineBoost[key];
        used.add(key);
      }
    }
    const score = item.fusionScore ?? item.score;
    return score === undefined
      ? { item, weighted: undefined, index }
      : { item: { ...item, rerankScore: score * weight }, weighted: score * weight, index };
  });
  const scored = entries
    .filter((entry): entry is typeof entry & { weighted: number } => entry.weighted !== undefined)
    .sort((a, b) => b.weighted - a.weighted || a.index - b.index);
  let nextScored = 0;
  return entries.map((entry) => entry.weighted === undefined ? entry.item : scored[nextScored++].item);
}
