/** 原生商业抓取共享：统一 JSON 请求流程、URL 校验、错误映射与字节截断。 */

import type { GatewayBillingInfo, GatewaySearchError } from "../../engines/provider.js";
import {
  failure, parseJsonObject, requestJson, type NativeSearchError, type NativeSearchFailure,
} from "../../engines/native/shared.js";
import { ErrorCodes } from "../../utils/errors.js";

export type NativeFetchVendor = "tavily" | "firecrawl";

export type NativeFetchResult =
  | { ok: true; text: string; truncated?: boolean; billing?: GatewayBillingInfo }
  | { ok: false; code: string; message: string; error?: GatewaySearchError; billing?: GatewayBillingInfo };

export type NativeFetchProvider = {
  id: string;
  displayName: string;
  enabled: boolean;
  available: boolean;
  timeoutMs: number;
  fetch(url: URL, signal: AbortSignal): Promise<NativeFetchResult>;
};

export interface NativeFetchCallOptions {
  url: URL;
  apiKey: string;
  signal: AbortSignal;
  timeoutMs: number;
  maxBytes: number;
  started: number;
}

export type NativeFetchParseContext = Pick<NativeFetchCallOptions, "url" | "apiKey" | "started" | "maxBytes"> & {
  status: number;
  headers: Headers;
};

type HttpFailure = (status: number, headers: Headers, text: string, apiKey: string, started: number) => NativeSearchFailure;

export interface NativeFetchAdapter {
  vendor: NativeFetchVendor;
  label: string;
  endpoint: string;
  buildBody(url: URL): Record<string, unknown>;
  httpFailure: HttpFailure;
  parse(data: unknown, ctx: NativeFetchParseContext): NativeFetchResult;
}

export interface TruncatedUtf8 {
  text: string;
  truncated: boolean;
}

/** 只保留能完整编码进 maxBytes 的 UTF-8 字符，避免切断多字节字符；同时标记是否发生截断。 */
export function truncateUtf8Info(text: string, maxBytes: number): TruncatedUtf8 {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  let out = "";
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return { text: out, truncated: true };
}

export function truncateUtf8(text: string, maxBytes: number): string {
  return truncateUtf8Info(text, maxBytes).text;
}

/** 只在截断时附带 truncated: true，避免未截断结果多出字段。 */
export function truncatedFlag(truncated: boolean | undefined): { truncated?: true } {
  return truncated ? { truncated: true } : {};
}

function codeForError(error: GatewaySearchError): string {
  if (error.category === "timeout" || error.category === "cancelled") return ErrorCodes.FETCH_TIMEOUT;
  if (error.category === "network") return ErrorCodes.FETCH_NETWORK;
  if (error.upstreamCode === "RESPONSE_TOO_LARGE") return ErrorCodes.FETCH_TOO_LARGE;
  return ErrorCodes.FETCH_HTTP_STATUS;
}

export function toFetchResult(
  vendor: NativeFetchVendor,
  failed: NativeSearchFailure,
  billing?: GatewayBillingInfo,
): NativeFetchResult {
  const error: GatewaySearchError = { ...failed.error, source: `native:${vendor}` };
  return { ok: false, code: codeForError(error), message: error.message, error, ...(billing ? { billing } : {}) };
}

type FetchFailureFields = Pick<NativeSearchError, "kind" | "message"> &
  Omit<Partial<NativeSearchError>, "kind" | "message" | "source">;

export function fetchFailure(
  vendor: NativeFetchVendor,
  started: number,
  fields: FetchFailureFields,
  billing?: GatewayBillingInfo,
): NativeFetchResult {
  return toFetchResult(vendor, failure(vendor, started, fields), billing);
}

/** 抓取 URL 只允许无凭据的 http/https；错误文案不回显完整 URL 或用户信息。 */
function validateFetchUrl(vendor: NativeFetchVendor, url: URL): NativeFetchResult | undefined {
  const hasCreds = url.username !== "" || url.password !== "";
  const badProtocol = url.protocol !== "http:" && url.protocol !== "https:";
  if (!hasCreds && !badProtocol) return undefined;
  const message = hasCreds ? "URL 不允许包含用户名或密码" : "仅支持 http/https URL";
  const error: GatewaySearchError = {
    kind: "invalid", category: "invalid_request", message, source: `native:${vendor}`, retryable: false,
  };
  return { ok: false, code: ErrorCodes.FETCH_INVALID_URL, message, error };
}

export function missingApiKeyFailure(vendor: NativeFetchVendor, label: string): NativeFetchResult {
  const message = `${label} 缺少 API Key`;
  return fetchFailure(vendor, 0, { kind: "auth", category: "authentication", message, retryable: false });
}

export function invalidResponseFailure(
  vendor: NativeFetchVendor,
  ctx: NativeFetchParseContext,
  message: string,
): NativeFetchResult {
  return fetchFailure(vendor, ctx.started, {
    kind: "invalid", category: "invalid_response", status: ctx.status, message, retryable: false,
  });
}

/** JSON 封装与正文上限不同：预留 JSON 字段/元数据空间，同时给出硬上限。 */
function responseByteLimit(maxBytes: number): number {
  return maxBytes + Math.max(1_048_576, maxBytes);
}

/** 仅把 JSON 错误体交给上游解析器；非 JSON 原始 HTML/正文不进入用户错误。 */
function safeErrorBody(text: string): string {
  return parseJsonObject(text) ? text : "";
}

export async function runNativeFetch(
  options: NativeFetchCallOptions,
  adapter: NativeFetchAdapter,
): Promise<NativeFetchResult> {
  const invalid = validateFetchUrl(adapter.vendor, options.url);
  if (invalid) return invalid;

  const outcome = await requestJson({
    source: adapter.vendor,
    label: adapter.label,
    url: adapter.endpoint,
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: adapter.buildBody(options.url),
    apiKey: options.apiKey,
    timeoutMs: options.timeoutMs,
    externalSignal: options.signal,
    started: options.started,
    maxResponseBytes: responseByteLimit(options.maxBytes),
  });

  if (outcome.type === "error") return toFetchResult(adapter.vendor, outcome.result);
  if (outcome.type === "http") {
    const text = safeErrorBody(outcome.text);
    const failed = adapter.httpFailure(outcome.status, outcome.headers, text, options.apiKey, options.started);
    return toFetchResult(adapter.vendor, failed);
  }
  return adapter.parse(outcome.data, {
    url: options.url,
    apiKey: options.apiKey,
    started: options.started,
    maxBytes: options.maxBytes,
    status: outcome.status,
    headers: outcome.headers,
  });
}
