/**
 * 原生搜索源客户端共享契约：参数校验、超时/取消、HTTP 与 JSON 边界、
 * 错误脱敏和官方结果字段的小工具。
 *
 * 只负责把上游协议错误转换为现有 GatewaySearchError 结构，不引入新依赖。
 */

import type { GatewaySearchError, GatewaySearchResult } from "../provider.js";
import { isAbortLikeError } from "../../utils/timeout.js";
import { cancelBody, cancelReader } from "../../fetch/streams.js";

export type NativeSearchSource = "exa" | "tavily" | "firecrawl" | "zhihu" | "zhihu-web";
export type NativeSearchCategory = "general" | "news" | "finance";

export interface NativeSearchOptions {
  category: string;
  limit: number;
  apiKey: string;
  signal: AbortSignal;
  language?: string;
  safeSearch?: string;
  /** 可选的单次调用超时覆盖；未指定时使用 DEFAULT_NATIVE_TIMEOUT_MS。 */
  timeoutMs?: number;
}

export interface NativeSearchError extends GatewaySearchError {
  /** 产生错误的原生源标识。 */
  source?: NativeSearchSource;
  /** 上游 HTTP 状态（包含 HTTP 200 响应体内的业务错误）。 */
  status?: number;
  /** 上游 Retry-After 换算出的建议等待毫秒数。 */
  retryAfterMs?: number;
  /** 上游业务/协议错误码，例如 Exa tag、Firecrawl code、知乎 Code。 */
  upstreamCode?: string;
  /** 在相同条件下是否值得稍后重试。 */
  retryable?: boolean;
  /** 上游明确表达额度/支付耗尽；不得仅由 HTTP 429 推断。 */
  quotaExhausted?: boolean;
}

export type NativeSearchSuccess = Extract<GatewaySearchResult, { ok: true }>;

export interface NativeSearchFailure {
  ok: false;
  error: NativeSearchError;
  latencyMs: number;
}

export type NativeSearchResult = NativeSearchSuccess | NativeSearchFailure;

export const DEFAULT_NATIVE_TIMEOUT_MS = 15_000;

export const NATIVE_SOURCE_CATEGORIES: Record<NativeSearchSource, readonly NativeSearchCategory[]> = {
  exa: ["general", "news", "finance"],
  tavily: ["general", "news", "finance"],
  // Firecrawl v2 /search 的官方 sources 仅提供 web / news（以及 images/alexandria）。
  firecrawl: ["general", "news"],
  // 本地 SearXNG zhihu.py 契约：zhihu / global_search 都只属于 general 类别。
  zhihu: ["general"],
  "zhihu-web": ["general"],
};

export const NATIVE_SOURCE_LABELS: Record<NativeSearchSource, string> = {
  exa: "Exa",
  tavily: "Tavily",
  firecrawl: "Firecrawl",
  zhihu: "知乎",
  "zhihu-web": "知乎全网",
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? value : undefined;
}

export function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function normalizeSafeSearch(value: string | undefined): "0" | "1" | "2" | undefined {
  if (value === "0" || value === "1" || value === "2") return value;
  return undefined;
}

export function normalizeLanguage(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "all") return undefined;
  return trimmed;
}

/** 按官方范围夹取结果数；调用前已校验 limit 为 >=1 的有限数字。 */
export function clampLimit(limit: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(limit)));
}

export function resolveTimeoutMs(value: number | undefined): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return DEFAULT_NATIVE_TIMEOUT_MS;
}

/** 对字符串做密钥脱敏；同时兜底处理常见的 Bearer / 鉴权头形态。 */
export function redactSecrets(text: string, secret?: string): string {
  let out = text;
  if (secret && secret.length > 0) {
    out = out.split(secret).join("[REDACTED]");
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) out = out.split(encoded).join("[REDACTED]");
    } catch {
      /* 非法编码时忽略 */
    }
  }
  out = out.replace(/(Bearer\s+)[^\s"'`,;]+/gi, "$1[REDACTED]");
  out = out.replace(/(x-api-key\s*[:=]\s*)[^\s"',;}]+/gi, "$1[REDACTED]");
  out = out.replace(/(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s"',;}]+/gi, "$1[REDACTED]");
  return out;
}

function cleanDetail(raw: string, secret?: string): string {
  return redactSecrets(raw, secret)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function detailInput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = typeof value === "string" ? value : String(value);
  return raw.length === 0 ? undefined : raw;
}

/** 错误详情只保留单行、有限长度，并脱敏可能回显的密钥。 */
export function sanitizeDetail(value: unknown, secret?: string, maxLength = 200): string | undefined {
  const raw = detailInput(value);
  if (raw === undefined) return undefined;
  const clean = cleanDetail(raw, secret);
  if (clean.length === 0) return undefined;
  return clean.length > maxLength ? `${clean.slice(0, maxLength)}…` : clean;
}

export function sanitizeError(err: unknown, secret?: string): string {
  const message = err instanceof Error ? err.message : String(err);
  return sanitizeDetail(message, secret, 200) ?? "未知网络错误";
}

const UPSTREAM_CODE_RE = /^[A-Za-z0-9._:\-\[\]]{1,64}$/;

/** 上游业务码只保留安全有界标识，脱敏回显密钥并丢弃路径/空白/超长值。 */
export function sanitizeUpstreamCode(value: unknown, secret?: string): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const redacted = redactSecrets(String(value), secret).trim();
  return UPSTREAM_CODE_RE.test(redacted) ? redacted : undefined;
}

export function failure(
  source: NativeSearchSource,
  started: number,
  fields: Pick<NativeSearchError, "kind" | "message"> &
    Omit<Partial<NativeSearchError>, "kind" | "message" | "source">,
): NativeSearchFailure {
  const error: NativeSearchError = {
    retryable: fields.kind === "timeout" || fields.kind === "network",
    ...fields,
    source,
  };
  for (const key of ["category", "status", "retryAfterMs", "upstreamCode", "quotaExhausted"] as const) {
    if (error[key] === undefined) delete error[key];
  }
  return { ok: false, error, latencyMs: Math.max(0, Date.now() - started) };
}

export interface Deadline {
  signal: AbortSignal;
  timedOut: () => boolean;
  canceled: () => boolean;
  dispose: () => void;
}

function abortError(): Error {
  const err = new Error("This operation was aborted");
  err.name = "AbortError";
  return err;
}

/** 合并调用方 AbortSignal 与内部超时；调用方必须在 finally 中 dispose。 */
export function createDeadline(external: AbortSignal | undefined, timeoutMs: number): Deadline {
  const controller = new AbortController();
  let timedOut = false;
  let canceled = false;

  const onExternalAbort = (): void => {
    canceled = true;
    if (!controller.signal.aborted) controller.abort();
  };

  if (external?.aborted) {
    onExternalAbort();
  } else if (external) {
    external.addEventListener("abort", onExternalAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (!canceled) {
    timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        timedOut = true;
        controller.abort();
      }
    }, Math.max(1, Math.ceil(timeoutMs)));
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    canceled: () => canceled,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

/**
 * 与 signal 竞速，兼容忽略 fetch signal 的测试替代或运行时实现。
 * 原 promise 继续挂上拒绝处理，避免取消后产生未处理异常。
 */
export async function withAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError();
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** 解析 Retry-After：支持秒数和 HTTP-date 两种官方/常见形态。 */
export function parseRetryAfter(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.round(dateMs - Date.now()));
  }
  return undefined;
}

export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  if (text.trim().length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface JsonRequestSpec {
  source: NativeSearchSource;
  label: string;
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: unknown;
  apiKey: string;
  timeoutMs: number;
  externalSignal: AbortSignal | undefined;
  started: number;
  /** 可选响应体字节上限；超出即取消读取，避免无界 res.text()。 */
  maxResponseBytes?: number;
}

export type JsonRequestOutcome =
  | { type: "json"; status: number; headers: Headers; data: unknown }
  | { type: "http"; status: number; headers: Headers; text: string }
  | { type: "error"; result: NativeSearchFailure };

function abortedFailure(
  spec: JsonRequestSpec,
  deadline: Deadline,
  err: unknown,
): NativeSearchFailure {
  if (deadline.timedOut()) {
    return failure(spec.source, spec.started, {
      kind: "timeout",
      category: "timeout",
      message: `${spec.label} 请求超时（>${spec.timeoutMs}ms）`,
      retryable: true,
    });
  }
  if (deadline.canceled() || spec.externalSignal?.aborted) {
    return failure(spec.source, spec.started, {
      kind: "timeout",
      category: "cancelled",
      message: `${spec.label} 请求已取消`,
      retryable: false,
    });
  }
  if (isAbortLikeError(err)) {
    return failure(spec.source, spec.started, {
      kind: "timeout",
      category: "timeout",
      message: `${spec.label} 请求超时（>${spec.timeoutMs}ms）`,
      retryable: true,
    });
  }
  return failure(spec.source, spec.started, {
    kind: "network",
    category: "network",
    message: `${spec.label} 网络错误：${sanitizeError(err, spec.apiKey)}`,
    retryable: true,
  });
}

function initialAbortFailure(
  spec: JsonRequestSpec,
  deadline: Deadline,
): JsonRequestOutcome | undefined {
  if (spec.externalSignal?.aborted || deadline.canceled() || deadline.signal.aborted) {
    return {
      type: "error",
      result: abortedFailure(spec, deadline, abortError()),
    };
  }
  return undefined;
}

async function fetchWithDeadline(
  spec: JsonRequestSpec,
  deadline: Deadline,
): Promise<
  | { type: "response"; res: Response }
  | { type: "error"; result: NativeSearchFailure }
> {
  const init: RequestInit = {
    method: spec.method,
    headers: spec.headers,
    redirect: "error",
    signal: deadline.signal,
  };
  if (spec.body !== undefined) init.body = JSON.stringify(spec.body);
  try {
    const res = await withAbortSignal(fetch(spec.url, init), deadline.signal);
    return { type: "response", res };
  } catch (err) {
    return { type: "error", result: abortedFailure(spec, deadline, err) };
  }
}

type TextReadOutcome =
  | { type: "text"; text: string }
  | { type: "error"; result: NativeSearchFailure };

function responseTooLargeFailure(
  spec: JsonRequestSpec,
  status: number,
  limit: number,
): NativeSearchFailure {
  return failure(spec.source, spec.started, {
    kind: "invalid",
    category: "invalid_response",
    status,
    message: `${spec.label} 响应超过大小上限（>${limit} bytes）`,
    retryable: false,
    upstreamCode: "RESPONSE_TOO_LARGE",
  });
}

type ChunkRead =
  | { ok: true; buf: Buffer }
  | { ok: false; overflow: boolean; err?: unknown };

async function readBodyChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  deadline: Deadline,
): Promise<ChunkRead> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await withAbortSignal(reader.read(), deadline.signal);
      if (done) return { ok: true, buf: Buffer.concat(chunks) };
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) return { ok: false, overflow: true };
      chunks.push(value);
    }
  } catch (err) {
    return { ok: false, overflow: false, err };
  }
}

async function readFallbackText(
  spec: JsonRequestSpec,
  res: Response,
  deadline: Deadline,
  limit: number,
): Promise<TextReadOutcome> {
  try {
    const text = await withAbortSignal(res.text(), deadline.signal);
    if (Buffer.byteLength(text, "utf8") > limit) {
      return { type: "error", result: responseTooLargeFailure(spec, res.status, limit) };
    }
    return { type: "text", text };
  } catch (err) {
    return { type: "error", result: abortedFailure(spec, deadline, err) };
  }
}

async function readBoundedText(
  spec: JsonRequestSpec,
  res: Response,
  deadline: Deadline,
  limit: number,
): Promise<TextReadOutcome> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    cancelBody(res.body);
    return { type: "error", result: responseTooLargeFailure(spec, res.status, limit) };
  }
  const body = res.body;
  if (!body) return await readFallbackText(spec, res, deadline, limit);
  const reader = body.getReader();
  try {
    const chunks = await readBodyChunks(reader, limit, deadline);
    if (chunks.ok) return { type: "text", text: new TextDecoder().decode(chunks.buf) };
    const result = chunks.overflow
      ? responseTooLargeFailure(spec, res.status, limit)
      : abortedFailure(spec, deadline, chunks.err);
    return { type: "error", result };
  } finally {
    cancelReader(reader);
  }
}

async function readTextWithDeadline(
  spec: JsonRequestSpec,
  res: Response,
  deadline: Deadline,
): Promise<TextReadOutcome> {
  const limit = spec.maxResponseBytes;
  if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
    return await readBoundedText(spec, res, deadline, limit);
  }
  try {
    const text = await withAbortSignal(res.text(), deadline.signal);
    return { type: "text", text };
  } catch (err) {
    return { type: "error", result: abortedFailure(spec, deadline, err) };
  }
}

function parseSuccessJson(
  spec: JsonRequestSpec,
  res: Response,
  text: string,
): JsonRequestOutcome {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {
      type: "error",
      result: failure(spec.source, spec.started, {
        kind: "invalid",
        category: "protocol_error",
        message: `${spec.label} 返回非 JSON`,
        status: res.status,
        retryable: false,
      }),
    };
  }
  return { type: "json", status: res.status, headers: res.headers, data };
}

/**
 * 执行一次 JSON API 请求：统一 redirect:"error"、超时/取消、响应体读取和 JSON 解析。
 * 非 2xx 返回原始文本，由各源按自己的错误体结构解析。
 */
export async function requestJson(spec: JsonRequestSpec): Promise<JsonRequestOutcome> {
  const deadline = createDeadline(spec.externalSignal, spec.timeoutMs);
  try {
    const initial = initialAbortFailure(spec, deadline);
    if (initial) return initial;

    const fetched = await fetchWithDeadline(spec, deadline);
    if (fetched.type === "error") return fetched;

    const read = await readTextWithDeadline(spec, fetched.res, deadline);
    if (read.type === "error") return read;
    if (!fetched.res.ok) {
      return {
        type: "http",
        status: fetched.res.status,
        headers: fetched.res.headers,
        text: read.text,
      };
    }
    return parseSuccessJson(spec, fetched.res, read.text);
  } finally {
    deadline.dispose();
  }
}
