import type { EmbeddingProvider } from "../search/embedding/provider.js";
import type { EmbedKind, Vector } from "../search/embedding/types.js";
import { raceWithAbort, refreshDeadline } from "../utils/timeout.js";
import { dot, normalize } from "../utils/vector.js";

const MAX_DOCUMENTS = 2048;
const MIN_SIMILARITY = 0.4;

interface Batch {
  result: Promise<Map<string, Vector>>;
  users: number;
  cancel(): void;
}

class Index {
  readonly query = new Map<string, Batch>();
  readonly passage = new Map<string, Batch>();
  readonly documents = new Map<string, Vector>();

  remember(text: string, vector: Vector): void {
    this.documents.delete(text);
    this.documents.set(text, vector);
    if (this.documents.size > MAX_DOCUMENTS) {
      this.documents.delete(this.documents.keys().next().value!);
    }
  }
}

// 同名模型也可能有不同端点或前缀。实例释放后，其索引也可回收。
const indexes = new WeakMap<EmbeddingProvider, Index>();

function indexFor(provider: EmbeddingProvider): Index {
  const cached = indexes.get(provider);
  if (cached) return cached;
  const index = new Index();
  indexes.set(provider, index);
  return index;
}

function unitVector(vector: Vector, dim: number): Vector {
  if (vector.length !== dim) throw new Error("向量维度不一致");
  const normSquared = dot(vector, vector);
  if (!Number.isFinite(normSquared) || normSquared === 0) throw new Error("无效向量");
  return Math.abs(normSquared - 1) < 1e-6 ? vector : normalize(vector);
}

async function embed(
  provider: EmbeddingProvider, texts: string[], kind: EmbedKind, signal: AbortSignal,
): Promise<Map<string, Vector>> {
  const result = await provider.embed(texts, kind, signal);
  signal.throwIfAborted();
  if (!result.ok || result.vectors.length !== texts.length) throw new Error("向量批次不可用");
  return new Map(texts.map((text, i) => [text, unitVector(result.vectors[i], result.dim)]));
}

function startBatch(provider: EmbeddingProvider, index: Index, kind: EmbedKind, texts: string[]): Batch {
  const pending = index[kind];
  const controller = new AbortController();
  function remove(): void {
    // 取消后可以立即重试，迟到的旧请求不能删除新批次。
    for (const text of texts) if (pending.get(text) === batch) pending.delete(text);
  }
  const batch: Batch = {
    users: 0,
    result: embed(provider, texts, kind, controller.signal).then((vectors) => {
      if (kind === "passage" && !controller.signal.aborted) {
        for (const [text, vector] of vectors) index.remember(text, vector);
      }
      return vectors;
    }).finally(remove),
    cancel() {
      if (pending.get(texts[0]) !== batch) return;
      remove();
      controller.abort();
    },
  };
  for (const text of texts) pending.set(text, batch);
  return batch;
}

async function vectorsFor(
  provider: EmbeddingProvider, index: Index, kind: EmbedKind, texts: Set<string>, leases: Batch[],
): Promise<Map<string, Vector>> {
  const vectors = new Map<string, Vector>();
  const missing: string[] = [];
  const batches = new Set<Batch>();
  for (const text of texts) {
    const cached = kind === "passage" && index.documents.get(text);
    if (cached) {
      index.remember(text, cached);
      vectors.set(text, cached);
      continue;
    }
    const pending = index[kind].get(text);
    if (pending) batches.add(pending);
    else missing.push(text);
  }
  if (missing.length) batches.add(startBatch(provider, index, kind, missing));
  await Promise.all(Array.from(batches, async (batch) => {
    batch.users++;
    leases.push(batch);
    for (const [text, vector] of await batch.result) {
      if (texts.has(text)) vectors.set(text, vector);
    }
  }));
  return vectors;
}

function rank(query: Vector, documents: readonly string[], vectors: Map<string, Vector>, index: Index): number[] {
  const scores = new Map<string, number>();
  let sum = 0, squared = 0, best = -Infinity;
  for (const [text, vector] of vectors) {
    if (vector.length !== query.length) {
      index.documents.clear();
      return [];
    }
    const score = dot(query, vector);
    scores.set(text, score);
    sum += score;
    squared += score * score;
    best = Math.max(best, score);
  }
  // 有些模型的背景相似度普遍偏高。按去重文本估计背景，避免在平坦分布中硬选第一名。
  const mean = sum / scores.size;
  const deviation = Math.sqrt(Math.max(0, squared / scores.size - mean * mean));
  // 大目录中不相关问题也常有高分近邻；整路都缺少突出候选时仅保留词法结果。
  if (scores.size >= 50 && best < mean + Math.max(0.04, 2.25 * deviation) && best < 0.95) return [];
  const background = scores.size > 1 ? mean + 0.025 : 0;
  const threshold = Math.max(MIN_SIMILARITY, Math.min(0.95, background));
  return documents.map((text, i) => ({ i, score: scores.get(text) ?? -1 }))
    .filter(({ score }) => score >= threshold)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(({ i }) => i);
}

function canceled(signal?: AbortSignal): boolean {
  if (signal) refreshDeadline(signal);
  return signal?.aborted === true;
}

function release(leases: Batch[]): void {
  // 只有最后一位等待者退出才可终止底层请求。
  for (const batch of leases) if (--batch.users === 0) batch.cancel();
}

/** 返回原文档下标；语义层不可用或取消时，交由目录按原有规则匹配。 */
export async function semanticRanks(
  query: string, documents: readonly string[], provider: EmbeddingProvider, signal?: AbortSignal,
): Promise<number[]> {
  const leases: Batch[] = [];
  try {
    if (canceled(signal) || !query.trim()) return [];
    const texts = new Set(documents.filter((text) => text.trim()));
    if (!texts.size) return [];
    const index = indexFor(provider);
    const pending = Promise.all([
      vectorsFor(provider, index, "query", new Set([query]), leases),
      vectorsFor(provider, index, "passage", texts, leases),
    ]);
    const [questions, passages] = await (signal ? raceWithAbort(pending, signal) : pending);
    return canceled(signal) ? [] : rank(questions.get(query)!, documents, passages, index);
  } catch {
    return [];
  } finally {
    release(leases);
  }
}
