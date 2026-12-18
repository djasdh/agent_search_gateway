import { isAbortLikeError, startTimeout, type TimeoutHandle } from "../utils/timeout.js";
import { isRetiredCommercialSearxngEngine } from "../engines/searxng-policy.js";
import { normalizeRecallCount } from "./recall.js";

export interface SearxngResult {
  url?: string;
  title?: string;
  content?: string;
  engine?: string;
  engines?: string[];
  category?: string;
  publishedDate?: string | null;
  score?: number;
  /** 图片结果：图片本身的直链（searxng 图片类结果）。 */
  img_src?: string;
  /** 图片结果：缩略图直链。 */
  thumbnail_src?: string;
  /** 图片结果：分辨率，形如 `1920 x 1080`。 */
  resolution?: string;
  /** 图片结果：`img_src` 的格式（png/jpg/...）。 */
  img_format?: string;
  /** 图片结果：图片来源标注。 */
  source?: string;
  /** 部分图片引擎只提供数字宽高，适配时兜底为 resolution。 */
  width?: unknown;
  height?: unknown;
  /** 部分图片引擎只提供格式，适配时兜底为 img_format。 */
  format?: unknown;
  [key: string]: unknown;
}

export interface SearxngInfobox {
  infobox?: string;
  content?: string;
  urls?: Array<{ title?: string; url?: string }>;
  [key: string]: unknown;
}

export interface SearxngAnswer {
  answer: string;
  url?: string;
  template?: string;
  [key: string]: unknown;
}

export interface SearxngResponse {
  query?: string;
  results: SearxngResult[];
  answers?: SearxngAnswer[];
  corrections?: string[];
  suggestions?: string[];
  infoboxes?: SearxngInfobox[];
  unresponsive_engines?: Array<[string, string]>;
}

/** 分页源只按显式召回目标截取当前页，不向远端透传数量。 */
export interface SearchRequest {
  query: string;
  language?: string;
  safeSearch?: string;
  recallLimit?: number;
  categories?: string;
  engines?: string;
  pageno?: number;
  /** 适配器读取正文的字节上限；超出直接失败，不吞成空结果。 */
  maxBytes?: number;
}

export interface SearchCallError {
  kind: "timeout" | "http" | "network" | "invalid_json" | "invalid" | "invalid_response" | "too_large";
  status?: number;
  retryAfterMs?: number;
  message: string;
}

export type SearchCallResult =
  | { ok: true; data: SearxngResponse; latencyMs: number }
  | { ok: false; error: SearchCallError };

export function normalizeSafeSearch(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return ["0", "1", "2"].includes(value) ? value : undefined;
}

export function normalizeLanguage(value: string | undefined): string | undefined {
  if (!value || value === "all" || value.trim() === "") return undefined;
  return value.trim();
}

/** 解析 Retry-After（秒数或 HTTP-date），返回非负毫秒或 undefined。 */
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
  if (Number.isFinite(dateMs)) return Math.max(0, Math.round(dateMs - Date.now()));
  return undefined;
}

interface ExternalAbortBinding {
  isAborted: () => boolean;
  dispose: () => void;
}

interface SearxngRequestGuard {
  timeout: TimeoutHandle;
  controller: AbortController;
  external: ExternalAbortBinding;
  unlinkTimeout: () => void;
}

function hasRetiredCommercialEngine(req: SearchRequest): boolean {
  if (!req.engines) return false;
  return req.engines.split(",").some(isRetiredCommercialSearxngEngine);
}

function appendPageno(params: URLSearchParams, pageno: number | undefined): void {
  if (pageno !== undefined && pageno > 1) params.set("pageno", String(pageno));
}

function setOptionalParam(params: URLSearchParams, key: string, value: string | undefined): void {
  if (value) params.set(key, value);
}

function buildSearchUrl(baseUrl: string, req: SearchRequest): string {
  const params = new URLSearchParams();
  params.set("q", req.query);
  params.set("format", "json");
  appendPageno(params, req.pageno);
  setOptionalParam(params, "language", normalizeLanguage(req.language));
  setOptionalParam(params, "safesearch", normalizeSafeSearch(req.safeSearch));
  setOptionalParam(params, "categories", req.categories);
  setOptionalParam(params, "engines", req.engines);
  return `${baseUrl}/search?${params.toString()}`;
}

function abortControllerIfNeeded(controller: AbortController): void {
  if (!controller.signal.aborted) controller.abort();
}

function bindExternalAbort(
  controller: AbortController,
  externalSignal?: AbortSignal,
): ExternalAbortBinding {
  let externallyAborted = false;
  const onExternalAbort = (): void => {
    externallyAborted = true;
    abortControllerIfNeeded(controller);
  };
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  return {
    isAborted: () => externallyAborted,
    dispose: () => externalSignal?.removeEventListener("abort", onExternalAbort),
  };
}

function linkTimeoutAbort(controller: AbortController, signal: AbortSignal): () => void {
  const onTimeoutAbort = (): void => {
    abortControllerIfNeeded(controller);
  };
  signal.addEventListener("abort", onTimeoutAbort, { once: true });
  if (signal.aborted) onTimeoutAbort();
  return () => signal.removeEventListener("abort", onTimeoutAbort);
}

function createRequestGuard(timeoutMs: number, externalSignal?: AbortSignal): SearxngRequestGuard {
  const timeout = startTimeout(timeoutMs);
  const controller = new AbortController();
  const external = bindExternalAbort(controller, externalSignal);
  const unlinkTimeout = linkTimeoutAbort(controller, timeout.signal);
  return { timeout, controller, external, unlinkTimeout };
}

function cancelledResult(): SearchCallResult {
  return { ok: false, error: { kind: "timeout", message: `searxng 请求已取消/超时` } };
}

function invalidJsonResult(): SearchCallResult {
  return { ok: false, error: { kind: "invalid_json", message: "searxng 返回非 JSON" } };
}

function timeoutResult(externallyAborted: boolean, timeoutMs: number): SearchCallResult {
  return {
    ok: false,
    error: {
      kind: "timeout",
      message: externallyAborted
        ? "searxng 请求已取消/超时"
        : `searxng 请求超时 (>${timeoutMs}ms)`,
    },
  };
}

function isRequestAborted(err: unknown, guard: SearxngRequestGuard): boolean {
  return (
    guard.timeout.timedOut() ||
    guard.external.isAborted() ||
    isAbortLikeError(err) ||
    (guard.controller.signal.aborted && (guard.timeout.timedOut() || guard.external.isAborted()))
  );
}

function requestFailure(
  err: unknown,
  guard: SearxngRequestGuard,
  timeoutMs: number,
): SearchCallResult {
  if (isRequestAborted(err, guard)) {
    return timeoutResult(guard.external.isAborted(), timeoutMs);
  }
  return {
    ok: false,
    error: { kind: "network", message: err instanceof Error ? err.message : String(err) },
  };
}

async function cancelBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {});
}

async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel().catch(() => {});
  } catch {
    // 流可能已关闭或处于错误态。
  }
}

interface TextReadResult {
  ok: true;
  text: string;
}

interface TextReadFailure {
  ok: false;
  maxBytes: number;
  message: string;
}

function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock();
  } catch {
    // 锁可能随取消释放。
  }
}

function abortReadError(): Error {
  const err = new Error("searxng 响应读取已中止");
  err.name = "AbortError";
  return err;
}

function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) return Promise.reject(abortReadError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(abortReadError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function overLimitFailure(maxBytes: number): TextReadFailure {
  return {
    ok: false,
    maxBytes,
    message: `searxng 响应超过读取上限（>${maxBytes} 字节）`,
  };
}

async function collectLimitedText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<TextReadResult | TextReadFailure> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await readChunkWithAbort(reader, signal);
    if (done) return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) return overLimitFailure(maxBytes);
    chunks.push(value);
  }
}

async function readLimitedBody(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<TextReadResult | TextReadFailure> {
  if (signal.aborted) throw abortReadError();
  const body = res.body;
  if (!body) return { ok: true, text: await res.text() };
  const reader = body.getReader();
  const result = await collectLimitedText(reader, maxBytes, signal);
  if (!result.ok) void cancelReader(reader);
  else releaseReader(reader);
  return result;
}

async function readResponseText(
  res: Response,
  maxBytes: number | undefined,
  signal: AbortSignal,
): Promise<{ ok: true; text: string } | TextReadFailure> {
  if (maxBytes === undefined || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { ok: true, text: await res.text() };
  }
  return readLimitedBody(res, Math.floor(maxBytes), signal);
}

function parseJsonResponse(text: string): { ok: true; data: SearxngResponse } | { ok: false; kind: "invalid_json" | "invalid_response" } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, kind: "invalid_json" };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, kind: "invalid_json" };
  }
  const parsed = data as SearxngResponse;
  if (!Array.isArray(parsed.results)) return { ok: false, kind: "invalid_response" };
  return { ok: true, data: parsed };
}

async function parseResponse(
  res: Response,
  latencyMs: number,
  recallLimit: number | undefined,
  maxBytes: number | undefined,
  signal: AbortSignal,
): Promise<SearchCallResult> {
  const body = await readResponseText(res, maxBytes, signal);
  if (!body.ok) {
    return {
      ok: false,
      error: { kind: "too_large", message: body.message },
    };
  }
  const parsed = parseJsonResponse(body.text);
  if (!parsed.ok) {
    return parsed.kind === "invalid_json"
      ? invalidJsonResult()
      : {
          ok: false,
          error: { kind: "invalid_response", message: "searxng 返回结构非法：results 必须是数组" },
        };
  }
  const data = parsed.data;
  const limit = normalizeRecallCount(recallLimit);
  if (limit !== undefined) {
    // 仅截取本地单页候选：远端原始条数以 SearXNG 响应体为准，不向上游发送数量参数，
    // 不追加 pageno 请求；answers/corrections 等其余原始元数据保持不变。
    data.results = data.results.slice(0, limit);
  }
  return { ok: true, data, latencyMs };
}

async function fetchSearxng(
  url: string,
  signal: AbortSignal,
  start: number,
  recallLimit: number | undefined,
  maxBytes: number | undefined,
): Promise<SearchCallResult> {
  const res = await fetch(url, { signal, redirect: "follow" });
  const latencyMs = Date.now() - start;
  if (!res.ok) {
    const retryAfterMs = parseRetryAfter(res.headers);
    await cancelBody(res);
    return {
      ok: false,
      error: {
        kind: "http",
        status: res.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        message: `searxng HTTP ${res.status}`,
      },
    };
  }
  return parseResponse(res, latencyMs, recallLimit, maxBytes, signal);
}

/**
 * 调用 searxng JSON API。
 * 失败不抛裸异常，返回结构化错误（timeout/http/network/invalid_json/too_large）。
 */
export async function searchSearxng(
  baseUrl: string,
  timeoutMs: number,
  req: SearchRequest,
  externalSignal?: AbortSignal,
): Promise<SearchCallResult> {
  if (hasRetiredCommercialEngine(req)) {
    return { ok: false, error: { kind: "invalid", message: "商业引擎已退出 SearXNG，请改用网关原生搜索源" } };
  }
  const url = buildSearchUrl(baseUrl, req);
  const guard = createRequestGuard(timeoutMs, externalSignal);
  const start = Date.now();

  try {
    if (guard.controller.signal.aborted) return cancelledResult();
    return await fetchSearxng(
      url,
      guard.controller.signal,
      start,
      req.recallLimit,
      req.maxBytes,
    );
  } catch (err) {
    return requestFailure(err, guard, timeoutMs);
  } finally {
    guard.timeout.dispose();
    guard.external.dispose();
    guard.unlinkTimeout();
  }
}
