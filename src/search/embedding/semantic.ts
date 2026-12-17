import { dot } from "../../utils/vector.js";
import type { CleanedResult } from "../clean.js";
import { AUTHORITY_UNKNOWN, authorityScore, combineAuthority } from "./authority.js";
import { mmrSelect, registeredDomainOfUrl } from "./diversity.js";
import type { EmbeddingProvider } from "./provider.js";
import type { EmbedResult, Vector } from "./types.js";

/** 语义层依赖：未提供 provider（或其为 null）即降级为入参顺序。 */
export interface SemanticOptions {
  /** 当次候选的可选 embedding provider；与历史索引无关。 */
  provider?: EmbeddingProvider | null;
  signal?: AbortSignal;
  /** 多样性重排（MMR + 同域上限）；缺省/disabled 时行为严格等于纯 cosine 序。 */
  diversity?: {
    enabled: boolean;
    mmrLambda: number;
    maxPerDomain: number;
  };
  /** 权威信号：相关分（min-max 归一化后）叠加 `weight · authorityScore(url)`；缺省/disabled 时严格等于纯 cosine 序。 */
  authority?: {
    enabled: boolean;
    weight: number;
  };
  /**
   * 编排层**预先启动**的 query 嵌入，用于与上游 searxng 召回 overlap。
   * 提供时直接 await 复用（不再重复发起 query 嵌入）；缺省时本函数自行嵌入。
   * 契约不变：失败（或未提供且自身嵌入失败）只退回本批入参顺序。
   */
  queryEmbed?: Promise<EmbedResult>;
}

/** 候选内 min-max 归一化；非有限值（缺向量）记 0，全同分记 1。 */
function minMaxNormalize(scores: number[]): number[] {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const s of scores) {
    if (!Number.isFinite(s)) continue;
    if (s < min) min = s;
    if (s > max) max = s;
  }
  const span = max - min;
  return scores.map((s) => {
    if (!Number.isFinite(s)) return 0;
    if (!(span > 0)) return 1;
    return (s - min) / span;
  });
}

export interface SemanticResult {
  /** 排序、按 limit 截断后的结果（仅来自当前传入候选）。 */
  results: CleanedResult[];
  /** true = embedding 未配置/不可用/失败，结果保持入参顺序（已有融合顺序）。 */
  degraded: boolean;
  /** 分阶段耗时（毫秒）；仅用于打点观测，不影响结果。 */
  timings?: SemanticTimings;
  /** 截断前的候选总数（仅当次传入候选）。 */
  total: number;
}

/**
 * 语义重排内部的分阶段耗时，供编排层汇总成一条 metrics。
 * 单位均 ms；`totalMs` 为 mergeAndRank 整体墙钟。
 */
export interface SemanticTimings {
  /** query 向量生成。 */
  queryEmbedMs: number;
  /** query 向量维度。 */
  queryVecDim: number;
  /** 当次候选 passage 向量生成。 */
  passageEmbedMs: number;
  /** 本批需计算向量的 passage 条数。 */
  passageCount: number;
  /** passage 嵌入实际批次请求数。 */
  passageBatches: number;
  /** 综合排序（min-max 归一化 + 权威分 + 排序）。 */
  rankMs: number;
  /** 多样性选择（MMR + 同域上限）。 */
  mmrMs: number;
  /** 入参候选数。 */
  upstreamCount: number;
  /** 本批参与排序的候选总数（仅入参候选）。 */
  mergedCount: number;
  /** mergeAndRank 整体墙钟。 */
  totalMs: number;
}

function zeroTimings(): SemanticTimings {
  return {
    queryEmbedMs: 0,
    queryVecDim: 0,
    passageEmbedMs: 0,
    passageCount: 0,
    passageBatches: 0,
    rankMs: 0,
    mmrMs: 0,
    upstreamCount: 0,
    mergedCount: 0,
    totalMs: 0,
  };
}

/**
 * 对当次传入候选做纯语义重排（与历史向量索引相互独立）。
 *
 * 只使用传入候选与可选 embedding provider：为当前 query 和候选文本生成向量，
 * 按 cosine 降序（可选叠加 authority 与 MMR）。不读写任何历史语料/索引，也不混入历史命中。
 * provider 缺失或任一步 embedding 失败时，只退回本批入参顺序（已有融合顺序）。
 */
export async function mergeAndRank(
  query: string,
  upstream: CleanedResult[],
  limit: number,
  opts: SemanticOptions,
): Promise<SemanticResult> {
  const t0 = performance.now();
  const t = zeroTimings();
  t.upstreamCount = upstream.length;
  const finish = (r: Omit<SemanticResult, "timings">): SemanticResult => ({
    ...r,
    timings: { ...t, totalMs: performance.now() - t0 },
  });
  const fallback = (): SemanticResult =>
    finish({
      results: upstream.slice(0, limit).map((r) => ({ ...r })),
      degraded: true,
      total: upstream.length,
    });
  const provider = opts.provider;
  if (!provider || opts.signal?.aborted) return fallback();

  // 1) query 向量（编排层可预先启动 Promise 与上游召回 overlap）
  let p = performance.now();
  let q: EmbedResult;
  try {
    q = await (opts.queryEmbed ?? provider.embed([query], "query", opts.signal));
  } catch {
    t.queryEmbedMs = performance.now() - p;
    return fallback();
  }
  t.queryEmbedMs = performance.now() - p;
  if (!q.ok || opts.signal?.aborted) return fallback();
  const queryVec: Vector | undefined = q.vectors[0];
  t.queryVecDim = queryVec?.length ?? 0;
  if (!queryVec?.length || q.vectors.length !== 1) return fallback();

  // 2) 当次候选 passage 向量（仅本批，不读取/写回历史索引）
  let passageVecs: Vector[] = [];
  if (upstream.length > 0) {
    t.passageCount = upstream.length;
    p = performance.now();
    let e: EmbedResult;
    try {
      e = await provider.embed(upstream.map((item) => item.text), "passage", opts.signal);
    } catch {
      t.passageEmbedMs = performance.now() - p;
      return fallback();
    }
    t.passageEmbedMs = performance.now() - p;
    t.passageBatches = e.ok ? (e.batches ?? 0) : 0;
    if (!e.ok || e.vectors.length !== upstream.length || e.vectors.some((v) => v.length !== queryVec.length)) {
      return fallback();
    }
    passageVecs = e.vectors;
  }

  // 3) 仅对传入候选打分（同分稳定保持原顺序）
  const scored = upstream.map((item, order) => {
    const vec = passageVecs[order]!;
    return { item, score: dot(queryVec, vec), order, vec };
  });
  t.mergedCount = scored.length;

  // 4) 综合排序：默认纯语义（同分保持原顺序）；启用权威信号时叠加 w·auth
  const auth = opts.authority;
  let ranked = scored;
  p = performance.now();
  if (auth?.enabled) {
    const norms = minMaxNormalize(scored.map((s) => s.score));
    ranked = scored
      .map((s, i) => ({
        ...s,
        score: combineAuthority(norms[i], s.item.url ? authorityScore(s.item.url) : AUTHORITY_UNKNOWN, auth.weight),
      }))
      .sort((a, b) => b.score - a.score || a.order - b.order);
  } else {
    ranked = scored.slice().sort((a, b) => b.score - a.score || a.order - b.order);
  }
  t.rankMs = performance.now() - p;

  // 5) 多样性：MMR 去冗余 + 同注册域上限；关闭时严格等于综合分取前 k
  const div = opts.diversity;
  const selectedItem = (s: typeof scored[number]): CleanedResult => ({ ...s.item, rerankScore: s.score });
  if (div?.enabled) {
    p = performance.now();
    const chosen = mmrSelect(
      ranked,
      limit,
      { mmrLambda: div.mmrLambda, maxPerDomain: div.maxPerDomain },
      (s) => s.item.url ? registeredDomainOfUrl(s.item.url) : undefined,
    );
    t.mmrMs = performance.now() - p;
    return finish({ results: chosen.map(selectedItem), degraded: false, total: ranked.length });
  }

  return finish({
    results: ranked.slice(0, limit).map(selectedItem),
    degraded: false,
    total: ranked.length,
  });
}
