import type { Logger } from "../../logger.js";
import { cancelBody, cancelReader } from "../../fetch/streams.js";
import { normalize } from "../../utils/vector.js";
import {
  abortError,
  isAbortLikeError,
  raceWithAbort,
  refreshDeadline,
  startTimeout,
  type TimeoutHandle,
} from "../../utils/timeout.js";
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

type Failure = { ok: false; error: EmbedError };

function invalid(message: string): Failure {
  return { ok: false, error: { kind: "invalid", message } };
}

function truncate(s: string, max: number): string {
  if (max <= 0 || s.length <= max) return s;
  return s.slice(0, max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseFiniteVec(raw: unknown): Float32Array | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const vec = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const value = raw[i];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    vec[i] = value;
    if (!Number.isFinite(vec[i])) return null;
  }
  return vec;
}

function hasNonZero(vec: Float32Array): boolean {
  for (let i = 0; i < vec.length; i++) {
    if (vec[i] !== 0) return true;
  }
  return false;
}

/** 严格解析向量：拒绝空向量、非数值、非有限值、Float32 溢出及转换后全零，不静默转换。 */
function toVec(raw: unknown): Float32Array | null {
  const vec = parseFiniteVec(raw);
  // 在 Float32Array 上判断，-0 与浮点下溢归零都会被拒收。
  if (!vec || !hasNonZero(vec)) return null;
  return normalize(vec);
}

function parseVectorList(raw: unknown[]): Float32Array[] | null {
  const vectors: Float32Array[] = [];
  for (const item of raw) {
    const vec = toVec(item);
    if (!vec) return null;
    vectors.push(vec);
  }
  return vectors;
}

function validIndex(value: unknown, expected: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < expected;
}

/** 带 index 的 OpenAI 响应：items 已与 expected 等长，限范围且不重复即保证全覆盖。 */
function parseIndexedData(items: Record<string, unknown>[], expected: number): Float32Array[] | null {
  const vectors: Float32Array[] = new Array(expected);
  for (const item of items) {
    const index = item.index;
    if (!validIndex(index, expected) || vectors[index]) return null;
    const vec = toVec(item.embedding);
    if (!vec) return null;
    vectors[index] = vec;
  }
  return vectors;
}

/** 用自有 reader 逐块读取并受信号约束；中止时取消 reader 而非已锁定的 body。 */
async function readStreamText(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  timeout: TimeoutHandle,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const chunk = await raceWithAbort(reader.read(), signal, timeout.timedOut);
      if (signal.aborted) throw abortError(timeout.timedOut());
      if (chunk.done) return text + decoder.decode();
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    cancelReader(reader);
  }
}

/** 兼容合法按输入顺序返回且完全不带 index 的响应；混用带/不带 index 视为非法。 */
function parseOpenaiData(data: unknown, expected: number): Float32Array[] | null {
  if (!Array.isArray(data) || data.length !== expected) return null;
  if (!data.every(isRecord)) return null;
  const items = data as Record<string, unknown>[];
  const indexed = items.filter((item) => item.index !== undefined).length;
  if (indexed === 0) return parseVectorList(items.map((item) => item.embedding));
  if (indexed !== items.length) return null;
  return parseIndexedData(items, expected);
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

  function buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
    return headers;
  }

  function parseJsonBody(text: string): { ok: true; json: unknown } | Failure {
    try {
      return { ok: true, json: JSON.parse(text) as unknown };
    } catch {
      return invalid("embedding 返回非 JSON");
    }
  }

  function requestError(err: unknown, timeout: TimeoutHandle): EmbedError {
    const aborted = timeout.timedOut() || isAbortLikeError(err);
    if (aborted) return { kind: "timeout", message: `embedding 超时 (>${opts.timeoutMs}ms)` };
    return { kind: "network", message: "embedding 网络请求失败" };
  }

  async function fetchResponse(
    url: string,
    body: unknown,
    reqSignal: AbortSignal,
    timeout: TimeoutHandle,
  ): Promise<Response> {
    const pending = Promise.resolve(fetch(url, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify(body),
      redirect: "error",
      signal: reqSignal,
    }));
    const guarded = pending.then((res) => {
      if (reqSignal.aborted) {
        cancelBody(res.body);
        throw abortError(timeout.timedOut());
      }
      return res;
    });
    const res = await raceWithAbort(guarded, reqSignal, timeout.timedOut);
    if (reqSignal.aborted) {
      cancelBody(res.body);
      throw abortError(timeout.timedOut());
    }
    return res;
  }

  async function readBodyText(
    res: Response,
    reqSignal: AbortSignal,
    timeout: TimeoutHandle,
  ): Promise<string> {
    if (res.body && typeof res.body.getReader === "function") {
      return await readStreamText(res.body, reqSignal, timeout);
    }
    try {
      const text = await raceWithAbort(Promise.resolve(res.text()), reqSignal, timeout.timedOut);
      if (reqSignal.aborted) throw abortError(timeout.timedOut());
      return text;
    } catch (err) {
      cancelBody(res.body);
      throw err;
    }
  }

  async function postJson(url: string, body: unknown, signal?: AbortSignal): Promise<
    { ok: true; json: unknown } | Failure
  > {
    const timeout = startTimeout(opts.timeoutMs);
    const reqSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    try {
      const res = await fetchResponse(url, body, reqSignal, timeout);
      if (!res.ok) {
        cancelBody(res.body);
        return { ok: false, error: { kind: "http", status: res.status, message: `embedding HTTP ${res.status}` } };
      }
      return parseJsonBody(await readBodyText(res, reqSignal, timeout));
    } catch (err) {
      return { ok: false, error: requestError(err, timeout) };
    } finally {
      timeout.dispose();
    }
  }

  async function requestOllama(inputs: string[], signal?: AbortSignal): Promise<BatchResult | Failure> {
    const r = await postJson(`${baseUrl}/api/embed`, { model: opts.model, input: inputs }, signal);
    if (!r.ok) return r;
    const embeddings = isRecord(r.json) ? r.json.embeddings : undefined;
    if (!Array.isArray(embeddings)) return invalid("ollama 响应缺少 embeddings");
    const vectors = parseVectorList(embeddings);
    if (!vectors) return invalid("ollama 响应包含非法向量");
    return { ok: true, vectors };
  }

  async function requestOpenai(inputs: string[], signal?: AbortSignal): Promise<BatchResult | Failure> {
    const r = await postJson(`${baseUrl}/embeddings`, {
      model: opts.model,
      input: inputs,
      encoding_format: "float",
    }, signal);
    if (!r.ok) return r;
    const data = isRecord(r.json) ? r.json.data : undefined;
    if (!Array.isArray(data)) return invalid("openai 响应缺少 data");
    const vectors = parseOpenaiData(data, inputs.length);
    if (!vectors) return invalid("openai 响应向量非法或不完整");
    return { ok: true, vectors };
  }

  /** 单批请求（≤ batchSize 条）。 */
  async function requestBatch(inputs: string[], signal?: AbortSignal): Promise<BatchResult | Failure> {
    return opts.provider === "ollama" ? requestOllama(inputs, signal) : requestOpenai(inputs, signal);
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
    let failure: Failure | null = null;
    const recordRequestFailure = (r: Failure): void => {
      if (failure) return;
      failure = r;
      logger?.debug(`embedding 失败: ${r.error.kind} ${r.error.message}`);
    };
    const applyBatch = async (idx: number): Promise<boolean> => {
      const start = idx * batchSize;
      const batch = inputs.slice(start, start + batchSize);
      const r = await requestBatch(batch, signal);
      if (signal?.aborted) {
        recordRequestFailure({ ok: false, error: { kind: "timeout", message: "向量请求已取消或超时" } });
        return false;
      }
      if (!r.ok) {
        recordRequestFailure(r);
        return false;
      }
      if (r.vectors.length !== batch.length) {
        recordRequestFailure(invalid("返回向量数与输入文本数不一致"));
        return false;
      }
      for (let j = 0; j < r.vectors.length; j++) vectors[start + j] = r.vectors[j];
      return true;
    };
    const workOnce = async (): Promise<boolean> => {
      if (failure) return false;
      if (signal) refreshDeadline(signal);
      if (signal?.aborted) {
        failure = { ok: false, error: { kind: "timeout", message: "向量请求已取消或超时" } };
        return false;
      }
      const idx = nextBatch++;
      if (idx >= batchCount) return false;
      return applyBatch(idx);
    };
    const worker = async (): Promise<void> => {
      while (await workOnce()) {
        // 继续领取下一批，直到没有剩余批次或发生失败。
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
      if (!r.ok) return { ok: false, detail: `${r.error.kind}: ${r.error.message}` };
      if (!Number.isInteger(r.dim) || r.dim <= 0) {
        return { ok: false, detail: "invalid: embedding 维度非法" };
      }
      return { ok: true, dim: r.dim };
    },
  };
}
