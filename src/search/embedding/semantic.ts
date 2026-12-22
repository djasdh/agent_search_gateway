import { dot } from "../../utils/vector.js";
import type { CleanedResult } from "../clean.js";
import { AUTHORITY_UNKNOWN, authorityScore, combineAuthority } from "./authority.js";
import { mmrSelect, mmrSelectWithTail, registeredDomainOfUrl } from "./diversity.js";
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
  /** 额外返回完整可遍历排序结果（不增加嵌入调用；结果前缀与缺省模式一致）。 */
  includeAll?: boolean;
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
  /** 完整可遍历排序结果；仅 includeAll=true 时提供，results 为其前 limit 条。 */
  allRanked?: CleanedResult[];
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

interface ScoredCandidate {
  item: CleanedResult;
  score: number;
  order: number;
  vec: Vector;
}

async function embedQueryVector(
  query: string,
  provider: EmbeddingProvider,
  opts: SemanticOptions,
  timings: SemanticTimings,
): Promise<Vector | undefined> {
  const started = performance.now();
  let result: EmbedResult;
  try {
    result = await (opts.queryEmbed ?? provider.embed([query], "query", opts.signal));
  } catch {
    return undefined;
  } finally {
    timings.queryEmbedMs = performance.now() - started;
  }
  return extractQueryVector(result, opts.signal, timings);
}

function extractQueryVector(
  result: EmbedResult,
  signal: AbortSignal | undefined,
  timings: SemanticTimings,
): Vector | undefined {
  if (!result.ok || signal?.aborted) return undefined;
  const queryVec = result.vectors[0];
  timings.queryVecDim = queryVec ? queryVec.length : 0;
  if (!timings.queryVecDim || result.vectors.length !== 1) return undefined;
  return queryVec;
}

function validPassageVectors(result: EmbedResult, count: number, dim: number): Vector[] | undefined {
  if (!result.ok) return undefined;
  if (result.vectors.length !== count) return undefined;
  if (result.vectors.some((vector) => vector.length !== dim)) return undefined;
  return result.vectors;
}

async function embedPassageVectors(
  upstream: CleanedResult[],
  provider: EmbeddingProvider,
  opts: SemanticOptions,
  timings: SemanticTimings,
  queryVec: Vector,
): Promise<Vector[] | undefined> {
  if (upstream.length === 0) return [];
  timings.passageCount = upstream.length;
  const started = performance.now();
  let result: EmbedResult;
  try {
    result = await provider.embed(upstream.map((item) => item.text), "passage", opts.signal);
  } catch {
    return undefined;
  } finally {
    timings.passageEmbedMs = performance.now() - started;
  }
  timings.passageBatches = result.ok ? (result.batches ?? 0) : 0;
  return validPassageVectors(result, upstream.length, queryVec.length);
}

function scoreCandidates(upstream: CleanedResult[], passageVecs: Vector[], queryVec: Vector): ScoredCandidate[] {
  return upstream.map((item, order) => {
    const vec = passageVecs[order]!;
    return { item, score: dot(queryVec, vec), order, vec };
  });
}

function byScoreDesc(a: ScoredCandidate, b: ScoredCandidate): number {
  return b.score - a.score || a.order - b.order;
}

function applyAuthority(
  candidate: ScoredCandidate,
  norm: number,
  auth: NonNullable<SemanticOptions["authority"]>,
): ScoredCandidate {
  const authValue = candidate.item.url ? authorityScore(candidate.item.url) : AUTHORITY_UNKNOWN;
  return { ...candidate, score: combineAuthority(norm, authValue, auth.weight) };
}

// 综合排序：默认纯语义（同分保持原顺序）；启用权威信号时叠加 w·auth
function rankCandidates(candidates: ScoredCandidate[], auth: SemanticOptions["authority"]): ScoredCandidate[] {
  if (!auth?.enabled) return candidates.slice().sort(byScoreDesc);
  const norms = minMaxNormalize(candidates.map((candidate) => candidate.score));
  return candidates
    .map((candidate, order) => applyAuthority(candidate, norms[order], auth))
    .sort(byScoreDesc);
}

const domainOfCandidate = (candidate: ScoredCandidate): string | undefined =>
  candidate.item.url ? registeredDomainOfUrl(candidate.item.url) : undefined;

function toReranked(candidate: ScoredCandidate): CleanedResult {
  return { ...candidate.item, rerankScore: candidate.score };
}

function canStart(
  provider: SemanticOptions["provider"],
  signal: AbortSignal | undefined,
): provider is EmbeddingProvider {
  return provider !== undefined && provider !== null && signal?.aborted !== true;
}

function isDiversityEnabled(
  diversity: SemanticOptions["diversity"],
): diversity is NonNullable<SemanticOptions["diversity"]> {
  return diversity?.enabled === true;
}

// 多样性：MMR 去冗余 + 同注册域上限
function selectWithDiversity(
  ranked: ScoredCandidate[],
  limit: number,
  diversity: NonNullable<SemanticOptions["diversity"]>,
  timings: SemanticTimings,
): CleanedResult[] {
  const started = performance.now();
  const chosen = mmrSelect(
    ranked,
    limit,
    { mmrLambda: diversity.mmrLambda, maxPerDomain: diversity.maxPerDomain },
    domainOfCandidate,
  );
  timings.mmrMs = performance.now() - started;
  return chosen.map(toReranked);
}

function selectWithDiversityAndTail(
  ranked: ScoredCandidate[],
  limit: number,
  diversity: NonNullable<SemanticOptions["diversity"]>,
  timings: SemanticTimings,
): CleanedResult[] {
  const started = performance.now();
  const { ordered } = mmrSelectWithTail(
    ranked,
    limit,
    { mmrLambda: diversity.mmrLambda, maxPerDomain: diversity.maxPerDomain },
    domainOfCandidate,
  );
  timings.mmrMs = performance.now() - started;
  return ordered.map(toReranked);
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
  const fallback = (): SemanticResult => {
    if (opts.includeAll) {
      const allRanked = upstream.map((r) => ({ ...r }));
      return finish({
        results: allRanked.slice(0, limit),
        allRanked,
        degraded: true,
        total: upstream.length,
      });
    }
    return finish({
      results: upstream.slice(0, limit).map((r) => ({ ...r })),
      degraded: true,
      total: upstream.length,
    });
  };
  const provider = opts.provider;
  if (!canStart(provider, opts.signal)) return fallback();

  // 1) query 向量（编排层可预先启动 Promise 与上游召回 overlap）
  const queryVec = await embedQueryVector(query, provider, opts, t);
  if (!queryVec) return fallback();

  // 2) 当次候选 passage 向量（仅本批，不读取/写回历史索引）
  const passageVecs = await embedPassageVectors(upstream, provider, opts, t, queryVec);
  if (!passageVecs) return fallback();

  // 3) 仅对传入候选打分（同分稳定保持原顺序）
  const scored = scoreCandidates(upstream, passageVecs, queryVec);
  t.mergedCount = scored.length;

  // 4) 综合排序
  const rankStart = performance.now();
  const ranked = rankCandidates(scored, opts.authority);
  t.rankMs = performance.now() - rankStart;

  // 5) 多样性；关闭时严格等于综合分取前 k
  const diversity = opts.diversity;
  if (isDiversityEnabled(diversity)) {
    if (opts.includeAll) {
      const allRanked = selectWithDiversityAndTail(ranked, limit, diversity, t);
      return finish({
        results: allRanked.slice(0, limit),
        allRanked,
        degraded: false,
        total: ranked.length,
      });
    }
    return finish({
      results: selectWithDiversity(ranked, limit, diversity, t),
      degraded: false,
      total: ranked.length,
    });
  }
  if (opts.includeAll) {
    const allRanked = ranked.map(toReranked);
    return finish({
      results: allRanked.slice(0, limit),
      allRanked,
      degraded: false,
      total: ranked.length,
    });
  }
  return finish({
    results: ranked.slice(0, limit).map(toReranked),
    degraded: false,
    total: ranked.length,
  });
}
