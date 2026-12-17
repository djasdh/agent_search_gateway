import type { Logger } from "../../logger.js";
import { normalize } from "../../utils/vector.js";
import { isAbortLikeError, startTimeout } from "../../utils/timeout.js";
import { resolvePrefixes } from "./profiles.js";
import type { EmbedError, EmbedKind, EmbedResult } from "./types.js";

/**
 * 文本向量来源（外部服务），独立于上游 searxng。
 *
 * 实现约定：
 * - `embed` 返回的向量顺序与入参 `texts` 严格一致；成功时维度恒定。
 * - 运行时方法不抛异常，失败以结构化结果返回。
 */
export interface EmbeddingProvider {
  /** provider 身份，进命名空间。 */
  readonly name: string;
  /** 模型标识，进命名空间。 */
  readonly model: string;

  /** 解析模型维度（供向量库建表）。可缓存首次结果。 */
  dim(): Promise<number>;

  /** 批量嵌入；空数组应返回空 vectors。 */
  embed(texts: string[], kind: EmbedKind, signal?: AbortSignal): Promise<EmbedResult>;

  /** 启动探针：可达性 + 维度；失败不抛异常。 */
  probe(): Promise<{ ok: boolean; dim?: number; detail?: string }>;
}

export interface EmbeddingProviderOptions {
  provider: "openai" | "ollama";
  /** 含版本路径，如 http://host:11434/v1 或 http://host:11434。 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** >0 直接采用；0 = 由首次调用解析。 */
  dim: number;
  timeoutMs: number;
  batchSize: number;
  /** 单次 embed 内并发批次数上限（≥1，内部再以批总数收口）；缺省 4。 */
  concurrency?: number;
  maxInputChars: number;
  /** 非空则覆盖内置 profile。 */
  queryPrefix?: string;
  passagePrefix?: string;
}

interface BatchResult {
  ok: true;
  vectors: Float32Array[];
}

function truncate(s: string, max: number): string {
  if (max <= 0 || s.length <= max) return s;
  return s.slice(0, max);
}

function toVec(raw: number[]): Float32Array {
  return normalize(Float32Array.from(raw));
}

/**
 * 创建 embedding provider。
 * baseUrl 去掉尾部斜杠；openai 走 `{baseUrl}/embeddings`，ollama 走 `{baseUrl}/api/embed`。
 */
export function createEmbeddingProvider(
  opts: EmbeddingProviderOptions,
  logger?: Logger,
): EmbeddingProvider {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const batchSize = Math.max(1, opts.batchSize);
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const prefixes = resolvePrefixes(opts.model, {
    queryPrefix: opts.queryPrefix,
    passagePrefix: opts.passagePrefix,
  });
  let resolvedDim = opts.dim > 0 ? opts.dim : 0;

  function withPrefix(text: string, kind: EmbedKind): string {
    const prefix = kind === "query" ? prefixes.queryPrefix : prefixes.passagePrefix;
    return prefix + truncate(text, opts.maxInputChars);
  }

  async function postJson(url: string, body: unknown, signal?: AbortSignal): Promise<
    { ok: true; json: unknown } | { ok: false; error: EmbedError }
  > {
    const timeout = startTimeout(opts.timeoutMs);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, error: { kind: "http", status: res.status, message: `embedding HTTP ${res.status}` } };
      }
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text) as unknown;
      } catch {
        return { ok: false, error: { kind: "invalid", message: "embedding 返回非 JSON" } };
      }
      return { ok: true, json };
    } catch (err) {
      const aborted = timeout.timedOut() || isAbortLikeError(err);
      return {
        ok: false,
        error: aborted
          ? { kind: "timeout", message: `embedding 超时 (>${opts.timeoutMs}ms)` }
          : { kind: "network", message: err instanceof Error ? err.message : String(err) },
      };
    } finally {
      timeout.dispose();
    }
  }

  /** 单批请求（≤ batchSize 条）。 */
  async function requestBatch(inputs: string[], signal?: AbortSignal): Promise<BatchResult | { ok: false; error: EmbedError }> {
    if (opts.provider === "ollama") {
      const r = await postJson(`${baseUrl}/api/embed`, { model: opts.model, input: inputs }, signal);
      if (!r.ok) return r;
      const embeddings = (r.json as { embeddings?: number[][] })?.embeddings;
      if (!Array.isArray(embeddings)) {
        return { ok: false, error: { kind: "invalid", message: "ollama 响应缺少 embeddings" } };
      }
      return { ok: true, vectors: embeddings.map(toVec) };
    }

    // openai 兼容
    const r = await postJson(`${baseUrl}/embeddings`, {
      model: opts.model,
      input: inputs,
      encoding_format: "float",
    }, signal);
    if (!r.ok) return r;
    const data = (r.json as { data?: Array<{ embedding?: number[]; index?: number }> })?.data;
    if (!Array.isArray(data)) {
      return { ok: false, error: { kind: "invalid", message: "openai 响应缺少 data" } };
    }
    const ordered = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const vectors: Float32Array[] = [];
    for (const d of ordered) {
      if (!Array.isArray(d.embedding)) {
        return { ok: false, error: { kind: "invalid", message: "openai 响应缺少 embedding" } };
      }
      vectors.push(toVec(d.embedding));
    }
    return { ok: true, vectors };
  }

  async function embed(texts: string[], kind: EmbedKind, signal?: AbortSignal): Promise<EmbedResult> {
    if (texts.length === 0) {
      return { ok: true, vectors: [], dim: resolvedDim };
    }
    const inputs = texts.map((t) => withPrefix(t, kind));
    const batchCount = Math.ceil(inputs.length / batchSize);
    const vectors: Float32Array[] = new Array(inputs.length);

    // 有限并发：同时最多 `concurrency` 批。每批结果按**批序号**回填到
    // `vectors[start + j]`，与完成先后无关，故顺序与入参严格一致。
    // 任一批失败即短路（后续批次不再发出），返回首个错误 → 调用方整体降级。
    let nextBatch = 0;
    let failure: { ok: false; error: EmbedError } | null = null;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (failure) return;
        if (signal?.aborted) {
          failure = { ok: false, error: { kind: "timeout", message: "向量请求已取消或超时" } };
          return;
        }
        const idx = nextBatch++;
        if (idx >= batchCount) return;
        const start = idx * batchSize;
        const batch = inputs.slice(start, start + batchSize);
        const r = await requestBatch(batch, signal);
        if (!r.ok) {
          if (!failure) {
            failure = r;
            logger?.debug(`embedding 失败: ${r.error.kind} ${r.error.message}`);
          }
          return;
        }
        if (r.vectors.length !== batch.length) {
          failure = { ok: false, error: { kind: "invalid", message: "返回向量数与输入文本数不一致" } };
          return;
        }
        for (let j = 0; j < r.vectors.length; j++) vectors[start + j] = r.vectors[j];
      }
    };
    const lanes = Math.min(concurrency, batchCount);
    await Promise.all(Array.from({ length: lanes }, () => worker()));
    if (failure) return failure;

    let dim = resolvedDim;
    for (const v of vectors) {
      if (dim === 0) dim = v.length;
      else if (v.length !== dim) {
        return {
          ok: false,
          error: { kind: "dim_mismatch", message: `embedding 维度 ${v.length} ≠ 期望 ${dim}` },
        };
      }
    }
    resolvedDim = dim;
    return { ok: true, vectors, dim: resolvedDim, batches: batchCount };
  }

  return {
    name: opts.provider,
    model: opts.model,
    async dim(): Promise<number> {
      if (resolvedDim > 0) return resolvedDim;
      const r = await embed(["dim probe"], "passage");
      if (!r.ok) throw new Error(r.error.message);
      return r.dim;
    },
    embed,
    async probe(): Promise<{ ok: boolean; dim?: number; detail?: string }> {
      const r = await embed(["probe"], "passage");
      return r.ok ? { ok: true, dim: r.dim } : { ok: false, detail: `${r.error.kind}: ${r.error.message}` };
    },
  };
}
