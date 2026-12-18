/**
 * 插件公共 HTTP 请求与文件下载共用底层。
 *
 * 约束：
 * - 始终手动跟随重定向（最多 5 跳），每跳重新做协议、凭据与 SSRF 校验；
 * - 跨域重定向不得透传敏感头与请求体，303/301/302 按规范改写方法；
 * - 响应体按上限有界读取后再构造原生 Response，保留非 2xx、HEAD、204 等语义；
 * - 请求期限由 withRequestDeadline 统一持有，整个调用（含 DNS、重定向、读体）
 *   被同一个 signal 约束，并在结束时释放计时器与监听器；
 * - 对外错误脱敏，不回显 URL 路径或凭据，保留 AbortError/TimeoutError 与稳定 code。
 */

import type { FetchSettings } from "../settings/index.js";
import { formatBytes } from "../fetch/convert.js";
import {
  checkUrlAllowed,
  declaredContentLength,
  fetchWithDeadline,
  MAX_REDIRECTS,
  readBoundedResponse,
  resolveUserAgent,
} from "../fetch/direct.js";
import { cancelBody } from "../fetch/streams.js";
import { ErrorCodes } from "../utils/errors.js";
import {
  raceWithAbort,
  refreshDeadline,
  registerDeadlineCheck,
  startDeadline,
  type DeadlineHandle,
} from "../utils/timeout.js";
import { currentSignal, type ServiceSignal } from "./service-signal.js";

export interface PluginRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface PluginHttpOptions extends PluginRequestOptions {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit;
}

export interface PluginHttp {
  request(url: string, options?: PluginHttpOptions): Promise<Response>;
}

export interface RequestBytesResult {
  bytes: Buffer;
  url: string;
  status: number;
  statusText: string;
  headers: Headers;
  redirected: boolean;
}

/** 稳定错误码：请求参数不合法或请求头被拒绝时使用。 */
const INVALID_OPTIONS_CODE = "HTTP_INVALID_OPTIONS";
const INVALID_HEADER_CODE = "HTTP_INVALID_HEADER";

const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "trailer",
  "te",
  "proxy-connection",
  "proxy-authorization",
  "expect",
]);

/** 跨域重定向只允许透传确定安全的内容协商头，其余一律丢弃。 */
const CROSS_ORIGIN_SAFE_HEADERS = new Set([
  "accept",
  "accept-charset",
  "accept-encoding",
  "accept-language",
  "user-agent",
  "cache-control",
  "pragma",
  "range",
  "if-range",
]);

const TRUSTED_ERROR_CODES = new Set<string>([
  ErrorCodes.FETCH_TIMEOUT,
  ErrorCodes.FETCH_NETWORK,
  ErrorCodes.FETCH_INVALID_URL,
  ErrorCodes.FETCH_BLOCKED,
  ErrorCodes.FETCH_TOO_LARGE,
  ErrorCodes.FETCH_HTTP_STATUS,
  INVALID_OPTIONS_CODE,
  INVALID_HEADER_CODE,
]);

const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const POST_REDIRECT_STATUSES = new Set([301, 302]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const FORBIDDEN_METHODS = new Set(["CONNECT", "TRACE", "TRACK"]);

/** 插件 HTTP 错误：只携带脱敏后的消息与稳定 code。 */
export class HttpRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string, name = "HttpRequestError") {
    super(message);
    this.name = name;
    this.code = code;
  }
}

interface HopState {
  url: URL;
  method: string;
  headers: Headers;
  body: BodyInit | undefined;
}

interface CompletedRequest extends RequestBytesResult {
  bodyless: boolean;
}

type RedirectDecision =
  | { kind: "final" }
  | { kind: "follow"; url: URL }
  | { kind: "invalid" };

function invalidOptions(message: string): HttpRequestError {
  return new HttpRequestError(INVALID_OPTIONS_CODE, message);
}

function abortLikeError(name: "AbortError" | "TimeoutError", code: string, message: string): HttpRequestError {
  return new HttpRequestError(code, message, name);
}

function requestAbortError(): HttpRequestError {
  return abortLikeError("AbortError", ErrorCodes.FETCH_TIMEOUT, "请求已取消");
}

function requestTimeoutError(timeoutMs?: number): HttpRequestError {
  const message = timeoutMs === undefined ? "请求超时" : `请求超时（>${timeoutMs}ms）`;
  return abortLikeError("TimeoutError", ErrorCodes.FETCH_TIMEOUT, message);
}

function deadlineFailure(deadline: DeadlineHandle, timeoutMs?: number): HttpRequestError {
  return deadline.canceled() ? requestAbortError() : requestTimeoutError(timeoutMs);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return value as Record<string, unknown>;
}

function trustedCodeOf(value: unknown): string | undefined {
  const code = asRecord(value)?.code;
  if (typeof code !== "string" || !TRUSTED_ERROR_CODES.has(code)) return undefined;
  return code;
}

function trustedErrorCode(error: unknown): string | undefined {
  return trustedCodeOf(error) ?? trustedCodeOf(asRecord(error)?.cause);
}

function abortNamedError(error: unknown, code: string | undefined): HttpRequestError | undefined {
  const name = asRecord(error)?.name;
  if (name === "TimeoutError") {
    return abortLikeError("TimeoutError", code ?? ErrorCodes.FETCH_TIMEOUT, "请求超时");
  }
  if (name === "AbortError") {
    return abortLikeError("AbortError", code ?? ErrorCodes.FETCH_TIMEOUT, "请求已取消");
  }
  return undefined;
}

function sanitizeRequestError(
  error: unknown,
  deadline?: DeadlineHandle,
  timeoutMs?: number,
): HttpRequestError {
  if (deadline?.expired()) return deadlineFailure(deadline, timeoutMs);
  if (error instanceof HttpRequestError) return error;
  const code = trustedErrorCode(error);
  return abortNamedError(error, code)
    ?? new HttpRequestError(code ?? ErrorCodes.FETCH_NETWORK, "网络请求失败");
}

/** 统一探针：刷新上级惰性期限，过期立即抛出对应中止/超时错误。 */
function ensureActive(deadline: DeadlineHandle): void {
  if (deadline.expired()) throw deadlineFailure(deadline);
}

function effectiveTimeoutMs(settings: FetchSettings, requested: unknown): number {
  if (requested === undefined) return settings.timeout_ms;
  if (typeof requested !== "number" || !Number.isSafeInteger(requested) || requested <= 0) {
    throw invalidOptions("timeoutMs 必须是正安全整数");
  }
  return Math.min(requested, settings.timeout_ms);
}

function validatedSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) return undefined;
  if (!(value instanceof AbortSignal)) throw invalidOptions("signal 必须是 AbortSignal");
  return value;
}

/** 合并父信号与单次请求信号，并让派生子信号沿父链惰性刷新期限。 */
function combineSignals(parent: AbortSignal, extra: AbortSignal | undefined): AbortSignal {
  if (!extra || extra === parent) return parent;
  const merged = AbortSignal.any([parent, extra]);
  registerDeadlineCheck(merged, () => {
    refreshDeadline(parent);
    refreshDeadline(extra);
  });
  return merged;
}

/**
 * 在统一请求期限内执行一次代理操作：校验并截断 timeoutMs、合并调用方与请求信号、
 * 让整次执行与期限赛跑，并在 finally 释放期限资源。
 */
export async function withRequestDeadline<T>(
  settings: FetchSettings,
  signal: AbortSignal,
  options: PluginRequestOptions | undefined,
  run: (deadline: DeadlineHandle) => Promise<T>,
): Promise<T> {
  const timeoutMs = effectiveTimeoutMs(settings, options?.timeoutMs);
  const extraSignal = validatedSignal(options?.signal);
  const deadline = startDeadline(timeoutMs, combineSignals(signal, extraSignal));
  try {
    const task = Promise.resolve().then(() => {
      ensureActive(deadline);
      return run(deadline);
    });
    const result = await raceWithAbort(task, deadline.signal, deadline.timedOut);
    if (deadline.expired()) throw deadlineFailure(deadline, timeoutMs);
    return result;
  } catch (error) {
    throw sanitizeRequestError(error, deadline, timeoutMs);
  } finally {
    deadline.dispose();
  }
}

function normalizeMethod(value: unknown): string {
  if (value === undefined) return "GET";
  if (typeof value !== "string") throw invalidOptions("method 必须是字符串");
  const method = value.trim().toUpperCase();
  if (!TOKEN_RE.test(method) || FORBIDDEN_METHODS.has(method)) {
    throw invalidOptions("请求方法不合法");
  }
  return method;
}

function assertHeaderAllowed(name: string): void {
  if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
    throw new HttpRequestError(INVALID_HEADER_CODE, `不允许设置请求头 ${name}`);
  }
}

function buildHeaders(settings: FetchSettings, init: HeadersInit | undefined): Headers {
  let headers: Headers;
  try {
    headers = new Headers(init);
  } catch {
    throw new HttpRequestError(INVALID_HEADER_CODE, "请求头不合法");
  }
  for (const name of headers.keys()) assertHeaderAllowed(name);
  if (!headers.has("user-agent")) headers.set("User-Agent", resolveUserAgent(settings));
  return headers;
}

function normalizeBody(body: BodyInit | null | undefined, method: string): BodyInit | undefined {
  if (body === undefined || body === null) return undefined;
  if (method === "GET" || method === "HEAD") throw invalidOptions("GET/HEAD 请求不能包含请求体");
  return body;
}

function parseRequestUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new HttpRequestError(ErrorCodes.FETCH_INVALID_URL, "URL 不合法");
  }
}

function invalidUrlMessage(url: URL): string {
  if (url.username !== "" || url.password !== "") return "URL 不允许包含用户名或密码";
  if (url.protocol !== "http:" && url.protocol !== "https:") return "仅支持 http/https";
  return "URL 不合法";
}

function hopRejection(kind: "invalid_url" | "blocked_private_ip", url: URL): HttpRequestError {
  if (kind === "blocked_private_ip") {
    return new HttpRequestError(ErrorCodes.FETCH_BLOCKED, `SSRF 防护：拒绝内网地址 ${url.hostname}`);
  }
  return new HttpRequestError(ErrorCodes.FETCH_INVALID_URL, invalidUrlMessage(url));
}

async function ensureHopAllowed(
  settings: FetchSettings,
  url: URL,
  deadline: DeadlineHandle,
): Promise<void> {
  ensureActive(deadline);
  const check = await raceWithAbort(
    checkUrlAllowed(settings, url),
    deadline.signal,
    deadline.timedOut,
  );
  ensureActive(deadline);
  if (!check.ok) throw hopRejection(check.errorKind, url);
}

function isReadableStreamBody(body: BodyInit | undefined): boolean {
  return typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
}

type FetchInit = RequestInit & { duplex?: "half" };

function buildFetchInit(state: HopState, signal: AbortSignal): FetchInit {
  const init: FetchInit = {
    method: state.method,
    headers: state.headers,
    redirect: "manual",
    signal,
  };
  if (state.body !== undefined) {
    init.body = state.body;
    if (isReadableStreamBody(state.body)) init.duplex = "half";
  }
  return init;
}

function redirectDecision(res: Response, currentUrl: URL): RedirectDecision {
  if (!REDIRECT_STATUSES.has(res.status)) return { kind: "final" };
  const location = res.headers.get("location");
  if (location === null || location.trim() === "") return { kind: "final" };
  try {
    return { kind: "follow", url: new URL(location, currentUrl) };
  } catch {
    return { kind: "invalid" };
  }
}

function redirectedMethod(method: string, status: number): string {
  if (status === 303) return method === "GET" || method === "HEAD" ? method : "GET";
  if (POST_REDIRECT_STATUSES.has(status) && method === "POST") return "GET";
  return method;
}

function keepOnlySafeCrossOriginHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (!CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) headers.delete(name);
  }
}

function stripBodyHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (name.startsWith("content-")) headers.delete(name);
  }
}

function mayReplayBody(state: HopState, method: string, crossOrigin: boolean): boolean {
  const keepBody = !crossOrigin && method === state.method;
  if (keepBody && isReadableStreamBody(state.body)) {
    throw new HttpRequestError(ErrorCodes.FETCH_NETWORK, "重定向无法重放流式请求体");
  }
  return keepBody;
}

function transitionHop(state: HopState, nextUrl: URL, status: number): HopState {
  const method = redirectedMethod(state.method, status);
  const crossOrigin = nextUrl.origin !== state.url.origin;
  const keepBody = mayReplayBody(state, method, crossOrigin);
  const headers = new Headers(state.headers);
  if (crossOrigin) keepOnlySafeCrossOriginHeaders(headers);
  if (!keepBody) stripBodyHeaders(headers);
  return { url: nextUrl, method, headers, body: keepBody ? state.body : undefined };
}

function tooLargeError(limit: number): HttpRequestError {
  return new HttpRequestError(
    ErrorCodes.FETCH_TOO_LARGE,
    `响应体超过 ${formatBytes(limit)} 上限`,
  );
}

async function readResponseBytes(
  raw: Response,
  limit: number,
  deadline: DeadlineHandle,
): Promise<Buffer> {
  if (!raw.body) return Buffer.alloc(0);
  const reader = raw.body.getReader();
  const { buf } = await readBoundedResponse(reader, limit, deadline, () => tooLargeError(limit));
  return buf;
}

async function finalizeResponse(
  state: HopState,
  raw: Response,
  deadline: DeadlineHandle,
  limit: number,
  redirected: boolean,
): Promise<CompletedRequest> {
  const bodyless = state.method === "HEAD" || NULL_BODY_STATUSES.has(raw.status);
  if (bodyless) {
    cancelBody(raw.body);
  } else {
    const declared = declaredContentLength(raw.headers);
    if (declared !== undefined && declared > limit) {
      cancelBody(raw.body);
      throw tooLargeError(limit);
    }
  }
  const bytes = bodyless ? Buffer.alloc(0) : await readResponseBytes(raw, limit, deadline);
  ensureActive(deadline);
  return {
    bytes,
    url: state.url.toString(),
    status: raw.status,
    statusText: raw.statusText,
    headers: raw.headers,
    redirected,
    bodyless,
  };
}

async function executeRedirects(
  settings: FetchSettings,
  state: HopState,
  deadline: DeadlineHandle,
  limit: number,
): Promise<CompletedRequest> {
  let current = state;
  let redirects = 0;
  for (;;) {
    await ensureHopAllowed(settings, current.url, deadline);
    const raw = await fetchWithDeadline(
      current.url.toString(),
      buildFetchInit(current, deadline.signal),
      deadline,
    );
    const decision = redirectDecision(raw, current.url);
    if (decision.kind === "final") {
      return await finalizeResponse(current, raw, deadline, limit, redirects > 0);
    }
    cancelBody(raw.body);
    if (decision.kind === "invalid") {
      throw new HttpRequestError(ErrorCodes.FETCH_INVALID_URL, "重定向地址不合法");
    }
    if (redirects >= MAX_REDIRECTS) {
      throw new HttpRequestError(ErrorCodes.FETCH_HTTP_STATUS, "重定向次数超限");
    }
    current = transitionHop(current, decision.url, raw.status);
    redirects += 1;
  }
}

async function executeRequest(
  settings: FetchSettings,
  url: string,
  options: PluginHttpOptions | undefined,
  deadline: DeadlineHandle,
  limit: number,
): Promise<CompletedRequest> {
  const method = normalizeMethod(options?.method);
  const headers = buildHeaders(settings, options?.headers);
  const body = normalizeBody(options?.body, method);
  const initial: HopState = { url: parseRequestUrl(url), method, headers, body };
  return executeRedirects(settings, initial, deadline, limit);
}

function toPluginResponse(completed: CompletedRequest): Response {
  const body: BodyInit | null = completed.bodyless ? null : new Uint8Array(completed.bytes);
  const response = new Response(body, {
    status: completed.status,
    statusText: completed.statusText,
    headers: completed.headers,
  });
  Object.defineProperties(response, {
    url: { value: completed.url, configurable: true },
    redirected: { value: completed.redirected, configurable: true },
  });
  return response;
}

/** 绑定调用方请求信号，返回插件可见的 ctx.http 句柄。 */
export function bindHttp(settings: FetchSettings, signal: ServiceSignal): PluginHttp {
  return {
    request(url: string, options?: PluginHttpOptions): Promise<Response> {
      return withRequestDeadline(settings, currentSignal(signal), options, async (deadline) => {
        const completed = await executeRequest(settings, url, options, deadline, settings.max_bytes);
        return toPluginResponse(completed);
      });
    },
  };
}

/** 文件服务内部入口：在既有期限内读取完整响应体；错误由调用方统一脱敏映射。 */
export async function requestBytes(
  settings: FetchSettings,
  url: string,
  options: PluginHttpOptions,
  deadline: DeadlineHandle,
  limit: number,
): Promise<RequestBytesResult> {
  return executeRequest(settings, url, options, deadline, limit);
}
