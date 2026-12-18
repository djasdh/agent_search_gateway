/** 向量索引运行层的输入校验、分段与命名空间规则。 */

import { createHash } from "node:crypto";
import type { SearchCandidate } from "../engines/provider.js";
import { candidateRefError, searchCandidateSchema, splitCandidate, type SearchUnit } from "../search/candidate.js";
import { resolvePrefixes } from "../search/embedding/profiles.js";
import type { EmbeddingProvider } from "../search/embedding/provider.js";
import type { IndexSegment } from "../search/embedding/store.js";
import type { Settings } from "../settings/index.js";
import { normalize } from "../utils/vector.js";
import type { IndexRuntimeOptions } from "./vector-index.js";

/** 正文分割规则版本；规则变化时命名空间随之变化，旧向量不再混用。 */
export const INDEX_TEXT_RULES_VERSION = "candidate-split-v1";

/** 向量索引对外统一的脱敏错误类型。 */
export class IndexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IndexError";
  }
}

export function indexError(message: string): IndexError {
  return new IndexError(message);
}

const UNPAIRED_SURROGATE_RE = /[\uD800-\uDFFF]/u;

/** 校验需要进入 SQLite 或对外使用的字符串，避免 NUL 截断与非法 Unicode。 */
export function requireIndexString(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== "string") throw indexError(`${field}必须是字符串`);
  if (!allowEmpty && value.trim().length === 0) throw indexError(`${field}不能为空`);
  if (value.includes("\0")) throw indexError(`${field}不能包含 NUL`);
  if (UNPAIRED_SURROGATE_RE.test(value)) throw indexError(`${field}必须是良构 Unicode`);
  return value;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function candidateSchemaError(issue: { path: readonly PropertyKey[]; message: string }): IndexError {
  const path = issue.path.join(".");
  return indexError(path ? `${path} ${issue.message}` : issue.message);
}

function validateRef(ref: string, objectPlugins?: ReadonlyMap<string, unknown>): void {
  const error = candidateRefError(ref, 0, objectPlugins);
  if (!error) return;
  throw indexError(error.replace(/^results\.0\.ref /, "索引引用"));
}

function validateCandidateStrings(candidate: SearchCandidate): void {
  requireIndexString(candidate.ref, "索引引用", false);
  requireIndexString(candidate.text, "索引正文", true);
  if (candidate.key !== undefined) requireIndexString(candidate.key, "索引 key", false);
  if (candidate.version !== undefined) requireIndexString(candidate.version, "索引版本", false);
}

function toIndexSegment(unit: SearchUnit): IndexSegment {
  const segment: IndexSegment = {
    ref: unit.ref,
    text: unit.text,
    range: [unit.range[0], unit.range[1]],
    hash: sha256Text(unit.text),
  };
  if (unit.key !== undefined) segment.key = unit.key;
  if (unit.version !== undefined) segment.version = unit.version;
  return segment;
}

export interface ParsedIndexCandidate {
  identity: string;
  segments: IndexSegment[];
}

/** 复用搜索候选 schema、引用规则与分段器，得到整对象提交所需元数据。 */
export function parseIndexCandidate(
  value: unknown,
  objectPlugins?: ReadonlyMap<string, unknown>,
): ParsedIndexCandidate {
  const parsed = searchCandidateSchema.safeParse(value);
  if (!parsed.success) throw candidateSchemaError(parsed.error.issues[0]!);
  const candidate = parsed.data;
  validateCandidateStrings(candidate);
  validateRef(candidate.ref, objectPlugins);
  const segments = Array.from(splitCandidate(candidate), toIndexSegment);
  return { identity: candidate.key ?? candidate.ref, segments };
}

export function validateIndexQuery(query: unknown): string {
  return requireIndexString(query, "查询文本", false);
}

export function validateIndexLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw indexError("检索条数必须是 1 到 1000 的整数");
  }
  return limit;
}

export function validateIndexIdentity(identity: unknown): string {
  return requireIndexString(identity, "索引身份", false);
}

function validatePositiveInteger(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw indexError(`${field}必须是正整数`);
  }
}

function validateProvider(provider: unknown): asserts provider is EmbeddingProvider {
  if (!isRecord(provider) || typeof provider.embed !== "function") {
    throw indexError("向量索引缺少有效的 embedding 客户端");
  }
  requireIndexString(provider.name, "embedding provider", false);
  requireIndexString(provider.model, "embedding 模型", false);
}

function validateEmbeddingConfig(embedding: unknown): asserts embedding is Settings["embedding"] {
  if (!isRecord(embedding)) throw indexError("向量索引缺少 embedding 配置");
  requireIndexString(embedding.base_url, "embedding 端点", false);
  validatePositiveInteger(embedding.max_input_chars, "embedding max_input_chars");
  requireIndexString(embedding.query_prefix, "embedding query_prefix", true);
  requireIndexString(embedding.passage_prefix, "embedding passage_prefix", true);
}

/** 校验运行期构造参数；不读取存储、不访问网络。 */
export function validateIndexRuntimeOptions(options: IndexRuntimeOptions): void {
  if (!isRecord(options)) throw indexError("向量索引参数无效");
  requireIndexString(options.path, "索引路径");
  validatePositiveInteger(options.dim, "向量维度");
  validateProvider(options.provider);
  validateEmbeddingConfig(options.embedding);
}

/** 将模型身份、端点摘要、实际维度、前缀、截断上限与文本规则版本归一为摘要命名空间。 */
export function buildIndexNamespace(
  provider: EmbeddingProvider,
  dim: number,
  embedding: Settings["embedding"],
): string {
  const prefixes = resolvePrefixes(provider.model, {
    queryPrefix: embedding.query_prefix,
    passagePrefix: embedding.passage_prefix,
  });
  return sha256Text(
    JSON.stringify({
      rules: INDEX_TEXT_RULES_VERSION,
      provider: provider.name,
      model: provider.model,
      endpoint: sha256Text(embedding.base_url),
      dim,
      queryPrefix: prefixes.queryPrefix,
      passagePrefix: prefixes.passagePrefix,
      maxInputChars: embedding.max_input_chars,
    }),
  );
}

/** 拒绝零向量、非有限值与错误维度。数据库中的向量已归一化，读取时只校验。 */
function validateIndexVector(value: unknown, dim: number): asserts value is Float32Array {
  if (!(value instanceof Float32Array) || value.length !== dim) {
    throw indexError("向量维度或类型无效");
  }
  let squareSum = 0;
  for (let i = 0; i < value.length; i += 1) {
    const component = value[i]!;
    if (!Number.isFinite(component)) throw indexError("向量包含非有限数值");
    squareSum += component * component;
  }
  if (!Number.isFinite(squareSum) || squareSum <= 0) {
    throw indexError("向量必须是非零有限向量");
  }
}

/** 读取已保存向量时容错：非法或维度不匹配视为缺失，触发重新生成。 */
export function validStoredVector(value: Float32Array, dim: number): boolean {
  try {
    validateIndexVector(value, dim);
    return true;
  } catch {
    return false;
  }
}

/** 校验 embedding 返回值并逐个归一化；顺序必须与输入文本一一对应。 */
export function readEmbeddingVectors(result: unknown, count: number, dim: number): Float32Array[] {
  if (!isRecord(result) || result.ok !== true) throw indexError("向量生成失败");
  if (result.dim !== undefined && result.dim !== dim) {
    throw indexError("向量生成维度不匹配");
  }
  const vectors = result.vectors;
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw indexError("向量生成结果数量无效");
  }
  return vectors.map((vector) => {
    validateIndexVector(vector, dim);
    return normalize(vector);
  });
}
