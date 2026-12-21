/** Firecrawl 原生搜索客户端：POST https://api.firecrawl.dev/v2/search。 */

import type { GatewayBillingInfo } from "../provider.js";
import { webSearchResult, type WebHit } from "../web.js";
import {
  clampLimit,
  failure,
  hostnameOf,
  isRecord,
  normalizeSafeSearch,
  optionalString,
  parseJsonObject,
  parseRetryAfter,
  requestJson,
  sanitizeDetail,
  sanitizeUpstreamCode,
  type NativeSearchError,
  type NativeSearchFailure,
  type NativeSearchOptions,
  type NativeSearchResult,
} from "./shared.js";

const LABEL = "Firecrawl";
const ENDPOINT = "https://api.firecrawl.dev/v2/search";
const MAX_RESULTS = 100;

interface FirecrawlErrorInfo {
  code?: string;
  detail?: string;
}

type FirecrawlFailureFields = Pick<NativeSearchError, "kind" | "message" | "retryable" | "category"> & {
  quotaExhausted?: boolean;
};

type FirecrawlItemsResult =
  | { ok: true; items: unknown[] }
  | { ok: false; failure: NativeSearchFailure };

type FirecrawlPayloadResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; failure: NativeSearchFailure };

export function parseFirecrawlErrorText(text: string): FirecrawlErrorInfo {
  const parsed = parseJsonObject(text);
  if (!parsed) return { detail: optionalString(text) };
  return {
    code: optionalString(parsed.code),
    detail: optionalString(parsed.error) ?? optionalString(parsed.message) ?? optionalString(text),
  };
}

// 官方 SDK/真实响应：额度耗尽错误码为 `insufficient_credits`（402）。
// 不使用关键词子串匹配，避免把 payment/billing 等无关协议或策略失败判成额度耗尽。
const FIRECRAWL_QUOTA_CODES: ReadonlySet<string> = new Set(["insufficient_credits"]);

function isQuotaErrorCode(code: string | undefined): boolean {
  return code !== undefined && FIRECRAWL_QUOTA_CODES.has(code);
}

function isFirecrawlTimeoutStatus(status: number): boolean {
  return status === 408 || status === 504;
}

function firecrawlDefaultRetryable(status: number, code: string | undefined): boolean {
  return status >= 500 || code === "UNKNOWN_ERROR";
}

function firecrawlAuthFields(status: number, suffix: string): FirecrawlFailureFields {
  const permissionDenied = status === 403;
  return {
    kind: "auth",
    category: permissionDenied ? "permission_denied" : "authentication",
    message: `${LABEL} ${permissionDenied ? "权限不足" : "鉴权失败"}（HTTP ${status}）${suffix}`,
    retryable: false,
  };
}

function firecrawlDefaultFields(
  status: number,
  code: string | undefined,
  suffix: string,
): FirecrawlFailureFields {
  const unavailable = status === 500 || status === 502 || status === 503;
  return {
    kind: "api",
    category: unavailable ? "unavailable" : "unknown",
    message: `${LABEL} HTTP ${status}${suffix}`,
    retryable: firecrawlDefaultRetryable(status, code),
  };
}

function firecrawlStatusFields(
  status: number,
  code: string | undefined,
  suffix: string,
): FirecrawlFailureFields {
  if (isQuotaErrorCode(code)) {
    return {
      kind: "api",
      category: "quota_exhausted",
      message: `${LABEL} 额度受限（HTTP ${status}）${suffix}`,
      retryable: false,
      quotaExhausted: true,
    };
  }
  if (status === 401 || status === 403) return firecrawlAuthFields(status, suffix);
  if (status === 429) {
    return {
      kind: "api",
      category: "rate_limited",
      message: `${LABEL} 请求限流（HTTP 429）${suffix}`,
      retryable: true,
    };
  }
  if (isFirecrawlTimeoutStatus(status)) {
    return {
      kind: "timeout",
      category: "timeout",
      message: `${LABEL} 请求超时（HTTP ${status}）${suffix}`,
      retryable: true,
    };
  }
  return firecrawlDefaultFields(status, code, suffix);
}

export function firecrawlFailure(
  status: number,
  headers: Headers,
  info: FirecrawlErrorInfo,
  apiKey: string,
  started: number,
): NativeSearchFailure {
  const code = sanitizeUpstreamCode(info.code, apiKey);
  const suffix = info.detail ? `：${sanitizeDetail(info.detail, apiKey)}` : "";
  const retryAfterMs = parseRetryAfter(headers);
  return failure("firecrawl", started, {
    status,
    upstreamCode: code,
    retryAfterMs,
    ...firecrawlStatusFields(status, code, suffix),
  });
}

function firecrawlBilling(payload: Record<string, unknown>): GatewayBillingInfo | undefined {
  const credits = payload.creditsUsed;
  // 官方响应 schema：creditsUsed 为本次搜索消耗的整数 credits。
  if (typeof credits !== "number" || !Number.isInteger(credits) || credits < 0) return undefined;
  return { usage: [{ unit: "credits", amount: credits }] };
}

function buildFirecrawlBody(
  query: string,
  options: NativeSearchOptions,
  category: string,
  limit: number,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query,
    limit,
    sources: [category === "news" ? "news" : "web"],
  };
  const safeSearch = normalizeSafeSearch(options.safeSearch);
  if (safeSearch !== undefined) body.safe = safeSearch !== "0";
  return body;
}

function firecrawlPayloadResult(
  data: unknown,
  status: number,
  headers: Headers,
  apiKey: string,
  started: number,
): FirecrawlPayloadResult {
  if (!isRecord(data)) {
    return {
      ok: false,
      failure: failure("firecrawl", started, {
        kind: "invalid",
        category: "invalid_response",
        message: `${LABEL} 返回格式异常`,
        status,
        retryable: false,
      }),
    };
  }
  if (data.success === false) {
    const info: FirecrawlErrorInfo = {
      code: optionalString(data.code),
      detail: optionalString(data.error) ?? optionalString(data.message),
    };
    return {
      ok: false,
      failure: firecrawlFailure(status, headers, info, apiKey, started),
    };
  }
  return { ok: true, payload: data };
}

function firecrawlItems(
  payload: Record<string, unknown>,
  status: number,
  started: number,
  resultKey: string,
): FirecrawlItemsResult {
  const data = payload.data;
  if (!isRecord(data)) {
    return {
      ok: false,
      failure: failure("firecrawl", started, {
        kind: "invalid",
        category: "invalid_response",
        message: `${LABEL} 返回格式异常：data 不是对象`,
        status,
        retryable: false,
      }),
    };
  }
  const rawList = data[resultKey];
  if (rawList === undefined) return { ok: true, items: [] };
  if (!Array.isArray(rawList)) {
    return {
      ok: false,
      failure: failure("firecrawl", started, {
        kind: "invalid",
        category: "invalid_response",
        message: `${LABEL} 返回格式异常：data.${resultKey} 不是数组`,
        status,
        retryable: false,
      }),
    };
  }
  return { ok: true, items: rawList };
}

function firecrawlTitle(
  raw: Record<string, unknown>,
  metadata: Record<string, unknown>,
  url: string,
): string {
  return optionalString(raw.title) ?? optionalString(metadata.title) ?? hostnameOf(url) ?? url;
}

function firecrawlContent(
  raw: Record<string, unknown>,
  metadata: Record<string, unknown>,
): string {
  return (
    optionalString(raw.description) ??
    optionalString(raw.snippet) ??
    optionalString(raw.markdown) ??
    optionalString(metadata.description) ??
    ""
  );
}

function firecrawlDate(raw: Record<string, unknown>): string | undefined {
  return optionalString(raw.date) ?? optionalString(raw.publishedDate);
}

function firecrawlHit(raw: unknown): WebHit | undefined {
  if (!isRecord(raw)) return undefined;
  const metadata = isRecord(raw.metadata) ? raw.metadata : {};
  const url = optionalString(raw.url) ?? optionalString(metadata.sourceURL);
  if (!url) return undefined;

  const hit: WebHit = {
    url,
    title: firecrawlTitle(raw, metadata, url),
    content: firecrawlContent(raw, metadata),
    engine: "firecrawl",
  };
  const publishedDate = firecrawlDate(raw);
  if (publishedDate) hit.publishedDate = publishedDate;
  return hit;
}

function collectFirecrawlHits(rawItems: unknown[]): WebHit[] {
  const hits: WebHit[] = [];
  for (const raw of rawItems) {
    const hit = firecrawlHit(raw);
    if (hit) hits.push(hit);
  }
  return hits;
}

export async function searchFirecrawl(
  query: string,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchResult> {
  const category = options.category.trim().toLowerCase();
  const limit = clampLimit(options.limit, 1, MAX_RESULTS);
  const body = buildFirecrawlBody(query, options, category, limit);

  const outcome = await requestJson({
    source: "firecrawl",
    label: LABEL,
    url: ENDPOINT,
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body,
    apiKey: options.apiKey,
    timeoutMs,
    externalSignal: options.signal,
    started,
  });

  if (outcome.type === "error") return outcome.result;
  if (outcome.type === "http") {
    return firecrawlFailure(
      outcome.status,
      outcome.headers,
      parseFirecrawlErrorText(outcome.text),
      options.apiKey,
      started,
    );
  }

  const parsedPayload = firecrawlPayloadResult(
    outcome.data,
    outcome.status,
    outcome.headers,
    options.apiKey,
    started,
  );
  if (!parsedPayload.ok) return parsedPayload.failure;

  const resultKey = category === "news" ? "news" : "web";
  const parsedItems = firecrawlItems(parsedPayload.payload, outcome.status, started, resultKey);
  if (!parsedItems.ok) return parsedItems.failure;

  const hits = collectFirecrawlHits(parsedItems.items);
  const result = webSearchResult(hits.slice(0, limit), Math.max(0, Date.now() - started));
  const billing = firecrawlBilling(parsedPayload.payload);
  return billing === undefined ? result : { ...result, billing };
}
