/** 有界 HTTPS 读取：仅 HTTPS、手动重定向校验、上限读取、总期限与取消传播。 */

import {
  abortError,
  raceWithAbort,
  startDeadline,
  type DeadlineHandle,
} from "../../utils/timeout.js";
import { HTTPS_REQUEST_TIMEOUT_MS } from "./constants.js";
import {
  assertActive,
  isCancellation,
} from "./errors.js";

export type TransportFailureKind = "network" | "redirect" | "protocol" | "too_large" | "timeout";

export interface TransportFailureOptions {
  timeoutMs?: number;
  elapsedMs?: number;
}

export class TransportError extends Error {
  readonly kind: TransportFailureKind;
  readonly timeoutMs?: number;
  readonly elapsedMs?: number;

  constructor(
    kind: TransportFailureKind,
    message: string,
    options: TransportFailureOptions = {},
  ) {
    super(message);
    this.name = "TransportError";
    this.kind = kind;
    this.timeoutMs = options.timeoutMs;
    this.elapsedMs = options.elapsedMs;
  }
}

export interface FetchHttpsOptions {
  headers?: HeadersInit;
  signal?: AbortSignal;
  limit: number;
  maxRedirects?: number;
}

export interface FetchHttpsResult {
  bytes: Buffer;
  finalUrl: string;
  status: number;
  headers: Headers;
}

const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = ["authorization", "cookie", "proxy-authorization"] as const;

function parseLengthHeader(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function cancelBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

function parseUrlInput(raw: string | URL): URL {
  if (typeof raw === "string" && /[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new TransportError("protocol", "URL 包含控制字符");
  }
  try {
    return typeof raw === "string" ? new URL(raw) : new URL(raw.toString());
  } catch {
    throw new TransportError("protocol", "URL 不合法");
  }
}

function assertHttpsOrigin(url: URL): void {
  if (url.protocol !== "https:") throw new TransportError("protocol", "只允许 HTTPS 地址");
  if (url.username !== "" || url.password !== "") {
    throw new TransportError("protocol", "URL 不允许包含用户名或密码");
  }
  if (!url.hostname) throw new TransportError("protocol", "URL 缺少主机名");
}

function safeUrl(raw: string | URL): URL {
  const url = parseUrlInput(raw);
  assertHttpsOrigin(url);
  return url;
}

function isRedirectStatus(status: number): boolean {
  return REDIRECT_STATUSES.has(status);
}

async function fetchOnce(
  url: URL,
  headers: Headers,
  deadline: DeadlineHandle,
): Promise<Response> {
  try {
    const task = fetch(url.toString(), {
      method: "GET",
      headers,
      redirect: "manual",
      signal: deadline.signal,
    });
    return await raceWithAbort(task, deadline.signal, deadline.timedOut);
  } catch (error) {
    if (isCancellation(error)) throw error;
    if (deadline.expired()) throw abortError(deadline.timedOut());
    throw new TransportError("network", "网络请求失败");
  }
}

function redirectTarget(
  response: Response,
  current: URL,
  redirects: number,
  maxRedirects: number,
): URL | undefined {
  if (!isRedirectStatus(response.status)) return undefined;
  const location = response.headers.get("location");
  cancelBody(response);
  if (location === null || location.trim() === "") {
    throw new TransportError("redirect", "重定向响应缺少 Location");
  }
  if (redirects >= maxRedirects) {
    throw new TransportError("redirect", "重定向次数超限");
  }
  let resolved: URL;
  try {
    resolved = new URL(location.trim(), current);
  } catch {
    throw new TransportError("redirect", "重定向地址不合法");
  }
  return safeUrl(resolved);
}

function stripSensitiveHeaders(headers: Headers): void {
  for (const name of SENSITIVE_HEADERS) headers.delete(name);
}

function assertDeclaredLength(response: Response, limit: number): void {
  const declared = parseLengthHeader(response.headers.get("content-length"));
  if (declared === undefined || declared <= limit) return;
  cancelBody(response);
  throw new TransportError("too_large", `响应体超过 ${limit} 字节上限`);
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void reader.cancel().catch(() => {});
}

function watchReaderAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): () => void {
  const onAbort = (): void => cancelReader(reader);
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

async function readReaderLimited(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  deadline: DeadlineHandle,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    assertActive(deadline.signal);
    const { done, value } = await raceWithAbort(
      reader.read(),
      deadline.signal,
      deadline.timedOut,
    );
    if (done) break;
    assertActive(deadline.signal);
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > limit) {
      cancelReader(reader);
      throw new TransportError("too_large", `响应体超过 ${limit} 字节上限`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

function responseReadFailure(error: unknown): never {
  if (error instanceof TransportError || isCancellation(error)) throw error;
  throw new TransportError("network", "读取响应体失败");
}

async function readResponseBytes(
  response: Response,
  limit: number,
  deadline: DeadlineHandle,
): Promise<Buffer> {
  assertDeclaredLength(response, limit);
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const unwatch = watchReaderAbort(reader, deadline.signal);
  try {
    return await readReaderLimited(reader, limit, deadline);
  } catch (error) {
    cancelReader(reader);
    return responseReadFailure(error);
  } finally {
    unwatch();
    try {
      reader.releaseLock();
    } catch {
      /* 已取消的读取器释放锁可能失败，忽略即可 */
    }
  }
}

async function fetchWithRedirects(
  initialUrl: string,
  options: FetchHttpsOptions,
  deadline: DeadlineHandle,
): Promise<FetchHttpsResult> {
  let current = safeUrl(initialUrl);
  const headers = new Headers(options.headers);
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let redirects = 0;
  for (;;) {
    assertActive(deadline.signal);
    const response = await fetchOnce(current, headers, deadline);
    const next = redirectTarget(response, current, redirects, maxRedirects);
    if (next === undefined) {
      const bytes = await readResponseBytes(response, options.limit, deadline);
      assertActive(deadline.signal);
      return {
        bytes,
        finalUrl: current.toString(),
        status: response.status,
        headers: response.headers,
      };
    }
    if (next.origin !== current.origin) stripSensitiveHeaders(headers);
    current = next;
    redirects += 1;
  }
}

function httpsFailure(
  error: unknown,
  externalSignal: AbortSignal | undefined,
  deadline: DeadlineHandle,
  started: number,
): never {
  // 外部取消优先于内部期限，避免把调用方主动中止误报为网络超时。
  if (externalSignal?.aborted) assertActive(externalSignal);
  if (deadline.timedOut()) {
    const elapsedMs = Math.max(0, Math.round(performance.now() - started));
    throw new TransportError(
      "timeout",
      `单个 HTTPS 资源超过 ${HTTPS_REQUEST_TIMEOUT_MS / 1000} 秒期限`,
      { timeoutMs: HTTPS_REQUEST_TIMEOUT_MS, elapsedMs },
    );
  }
  if (error instanceof TransportError) throw error;
  if (isCancellation(error)) throw abortError(false);
  throw new TransportError("network", "网络请求失败");
}

/** 以有界方式读取 HTTPS 资源：总期限覆盖全部重定向与响应体读取。 */
export async function fetchHttpsBytes(
  initialUrl: string,
  options: FetchHttpsOptions,
): Promise<FetchHttpsResult> {
  assertActive(options.signal);
  const started = performance.now();
  const deadline = startDeadline(HTTPS_REQUEST_TIMEOUT_MS, options.signal);
  try {
    return await fetchWithRedirects(initialUrl, options, deadline);
  } catch (error) {
    return httpsFailure(error, options.signal, deadline, started);
  } finally {
    deadline.dispose();
  }
}
