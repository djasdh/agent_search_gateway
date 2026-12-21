/**
 * 知乎开放平台原生搜索客户端（站内 zhihu_search / 全网 global_search）。
 *
 * 请求与响应字段契约以官方 Bearer 鉴权说明和本地 SearXNG zhihu.py 适配器为准：
 * GET + Authorization Bearer + X-Request-Timestamp（秒级 Unix 时间戳），参数 Query/Count，
 * 全网搜索额外带 SearchDB=all；响应 Data.Items[]。
 */

import type { GatewayBillingInfo } from "../provider.js";
import { webSearchResult, type WebHit } from "../web.js";
import {
  clampLimit,
  failure,
  isRecord,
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
  type NativeSearchSource,
} from "./shared.js";

const BASE_URL = "https://developer.zhihu.com";
const ENDPOINTS = {
  zhihu: "/api/v1/content/zhihu_search",
  "zhihu-web": "/api/v1/content/global_search",
} as const;
const MAX_RESULTS = { zhihu: 10, "zhihu-web": 20 } as const;
const QUOTA_API_IDS = { zhihu: "zhihu_search", "zhihu-web": "global_search" } as const;
const CONTENT_MAX_CHARS = 500;

const NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["hellip", "…"],
  ["mdash", "—"],
  ["ndash", "–"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
]);

function numericCodepoint(body: string): number {
  const isHex = body[1]?.toLowerCase() === "x";
  const radix = isHex ? 16 : 10;
  const digits = isHex ? body.slice(2) : body.slice(1);
  return Number.parseInt(digits, radix);
}

function isValidCodepoint(code: number): boolean {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff;
}

function decodeNumericEntity(match: string, body: string): string {
  const code = numericCodepoint(body);
  if (!isValidCodepoint(code)) return match;
  try {
    return String.fromCodePoint(code);
  } catch {
    return match;
  }
}

function decodeEntity(match: string, body: string): string {
  if (body.startsWith("#")) return decodeNumericEntity(match, body);
  return NAMED_ENTITIES.get(body) ?? NAMED_ENTITIES.get(body.toLowerCase()) ?? match;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, decodeEntity);
}

function htmlToText(value: string): string {
  return decodeEntities(
    value
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]*>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function stripUtm(rawUrl: string): string {
  const hashIndex = rawUrl.indexOf("#");
  const beforeHash = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
  const hash = hashIndex >= 0 ? rawUrl.slice(hashIndex) : "";
  const queryIndex = beforeHash.indexOf("?");
  if (queryIndex < 0) return rawUrl;

  const base = beforeHash.slice(0, queryIndex);
  const query = beforeHash.slice(queryIndex + 1);
  if (query.length === 0) return rawUrl;
  const parts = query.split("&");
  const kept = parts.filter((part) => {
    const rawKey = part.split("=", 1)[0] ?? "";
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
    } catch {
      /* 非法百分号编码时按原文判断 */
    }
    return !key.toLowerCase().startsWith("utm_");
  });
  if (kept.length === parts.length) return rawUrl;
  return `${base}${kept.length > 0 ? `?${kept.join("&")}` : ""}${hash}`;
}

function publishedDateFromEditTime(value: unknown): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const seconds = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(seconds)) return undefined;
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

function truncateContent(value: string): string {
  const chars = Array.from(value);
  if (chars.length <= CONTENT_MAX_CHARS) return value;
  const head = chars.slice(0, CONTENT_MAX_CHARS).join("").replace(/\s+$/u, "");
  return `${head}…`;
}

function pickZhihuMessage(parsed: Record<string, unknown>): string | undefined {
  for (const key of ["Message", "Msg", "Error", "message", "msg", "error"]) {
    const value = optionalString(parsed[key]);
    if (value) return value;
  }
  return undefined;
}

function zhihuDetail(parsed: Record<string, unknown> | undefined, text: string): string | undefined {
  if (parsed) {
    const msg = pickZhihuMessage(parsed);
    if (msg) return msg;
  }
  return optionalString(text);
}

type ZhihuCategory = NonNullable<NativeSearchError["category"]>;

interface ZhihuCodeSpec {
  kind: NativeSearchError["kind"];
  category: ZhihuCategory;
  text: string;
  retryable: boolean;
  quotaExhausted?: boolean;
}

const ZHIHU_CODE_SPECS = new Map<string, ZhihuCodeSpec>([
  ["10001", { kind: "invalid", category: "unknown", text: "请求参数错误", retryable: false }],
  ["20001", { kind: "auth", category: "authentication", text: "鉴权失败", retryable: false }],
  ["30001", { kind: "api", category: "rate_limited", text: "请求限流", retryable: true }],
  ["30002", {
    kind: "api", category: "quota_exhausted", text: "额度已耗尽", retryable: false, quotaExhausted: true,
  }],
  ["30003", { kind: "api", category: "unknown", text: "请求被风控拒绝", retryable: false }],
  ["50002", { kind: "api", category: "unavailable", text: "上游搜索失败", retryable: true }],
  ["90001", { kind: "api", category: "unavailable", text: "上游内部错误", retryable: true }],
]);

type ZhihuMappedFailure = Pick<
  NativeSearchError,
  "kind" | "message" | "retryable" | "category" | "upstreamCode"
> & { quotaExhausted?: boolean };

function mapZhihuCode(
  label: string,
  code: string,
  detail: string | undefined,
  apiKey: string,
): ZhihuMappedFailure {
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";
  const safeCode = sanitizeUpstreamCode(code, apiKey) ?? "UNKNOWN";
  const spec = ZHIHU_CODE_SPECS.get(safeCode);
  if (!spec) {
    return {
      kind: "api",
      category: "unknown",
      message: `${label} 返回错误（Code ${safeCode}）${suffix}`,
      retryable: false,
      upstreamCode: safeCode,
    };
  }
  const result: ZhihuMappedFailure = {
    kind: spec.kind,
    category: spec.category,
    message: `${label} ${spec.text}（Code ${safeCode}）${suffix}`,
    retryable: spec.retryable,
    upstreamCode: safeCode,
  };
  if (spec.quotaExhausted) result.quotaExhausted = true;
  return result;
}

function zhihuCodeOf(rawCode: unknown): string | undefined {
  if (typeof rawCode === "number" || typeof rawCode === "string") return String(rawCode);
  return undefined;
}

function zhihuStatusCategory(status: number): ZhihuCategory {
  if (status === 500 || status === 502 || status === 503) return "unavailable";
  return "unknown";
}

function zhihuAuthFailure(
  source: NativeSearchSource,
  label: string,
  status: number,
  code: string | undefined,
  suffix: string,
  retryAfterMs: number | undefined,
  started: number,
): NativeSearchFailure {
  const permissionDenied = status === 403;
  return failure(source, started, {
    kind: "auth",
    category: permissionDenied ? "permission_denied" : "authentication",
    message: `${label} ${permissionDenied ? "权限不足" : "鉴权失败"}（HTTP ${status}）${suffix}`,
    status,
    upstreamCode: code,
    retryAfterMs,
    retryable: false,
  });
}

function zhihuTimeoutFailure(
  source: NativeSearchSource,
  label: string,
  status: number,
  code: string | undefined,
  suffix: string,
  retryAfterMs: number | undefined,
  started: number,
): NativeSearchFailure {
  return failure(source, started, {
    kind: "timeout",
    category: "timeout",
    message: `${label} 请求超时（HTTP ${status}）${suffix}`,
    status,
    upstreamCode: code,
    retryAfterMs,
    retryable: true,
  });
}

const ZHIHU_AUTH_STATUSES = new Set([401, 403]);
const ZHIHU_TIMEOUT_STATUSES = new Set([408, 504]);

function zhihuStatusFailure(
  source: NativeSearchSource,
  label: string,
  status: number,
  code: string | undefined,
  suffix: string,
  retryAfterMs: number | undefined,
  started: number,
): NativeSearchFailure {
  if (ZHIHU_AUTH_STATUSES.has(status)) {
    return zhihuAuthFailure(source, label, status, code, suffix, retryAfterMs, started);
  }
  if (status === 429) {
    return failure(source, started, {
      kind: "api",
      category: "rate_limited",
      message: `${label} 请求限流（HTTP 429）${suffix}`,
      status,
      upstreamCode: code,
      retryAfterMs,
      retryable: true,
    });
  }
  if (ZHIHU_TIMEOUT_STATUSES.has(status)) {
    return zhihuTimeoutFailure(source, label, status, code, suffix, retryAfterMs, started);
  }
  return failure(source, started, {
    kind: "api",
    category: zhihuStatusCategory(status),
    message: `${label} HTTP ${status}${suffix}`,
    status,
    upstreamCode: code,
    retryAfterMs,
    retryable: status >= 500,
  });
}

function zhihuHttpFailure(
  source: NativeSearchSource,
  label: string,
  status: number,
  headers: Headers,
  text: string,
  apiKey: string,
  started: number,
): NativeSearchFailure {
  const parsed = parseJsonObject(text);
  const detail = zhihuDetail(parsed, text);
  const code = sanitizeUpstreamCode(zhihuCodeOf(parsed?.Code), apiKey);
  const retryAfterMs = parseRetryAfter(headers);
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";

  if (code && code !== "0") {
    return failure(source, started, {
      ...mapZhihuCode(label, code, detail, apiKey),
      status,
      retryAfterMs,
    });
  }
  return zhihuStatusFailure(source, label, status, code, suffix, retryAfterMs, started);
}

function zhihuInvalidFailure(
  source: NativeSearchSource,
  label: string,
  reason: string | undefined,
  status: number,
  started: number,
): NativeSearchFailure {
  const suffix = reason ? `：${reason}` : "";
  return failure(source, started, {
    kind: "invalid",
    category: "invalid_response",
    message: `${label} 返回格式异常${suffix}`,
    status,
    retryable: false,
  });
}

function buildZhihuUrl(source: "zhihu" | "zhihu-web", query: string, count: number): string {
  const params = new URLSearchParams();
  params.set("Query", query);
  params.set("Count", String(count));
  if (source === "zhihu-web") params.set("SearchDB", "all");
  return `${BASE_URL}${ENDPOINTS[source]}?${params.toString()}`;
}

function zhihuHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "X-Request-Timestamp": String(Math.floor(Date.now() / 1000)),
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

function quotaLabel(source: "zhihu" | "zhihu-web"): string {
  return source === "zhihu-web" ? "知乎全网免费额度" : "知乎免费额度";
}

function zhihuQuotaUrl(source: "zhihu" | "zhihu-web"): string {
  return `${BASE_URL}/api/v1/quota?APIIDs=${encodeURIComponent(QUOTA_API_IDS[source])}`;
}

function requestsBilling(amount: number): GatewayBillingInfo {
  return { usage: [{ unit: "requests", amount }] };
}

function noUsage(failureResult: NativeSearchFailure): NativeSearchFailure {
  return { ...failureResult, billing: requestsBilling(0) };
}

function zhihuQuotaUnknownFailure(
  source: "zhihu" | "zhihu-web",
  label: string,
  status: number,
  reason: string,
  started: number,
): NativeSearchFailure {
  return failure(source, started, {
    kind: "api",
    category: "unavailable",
    message: `${label}未知：${reason}`,
    status,
    retryable: false,
  });
}

function zhihuQuotaExhaustedFailure(
  source: "zhihu" | "zhihu-web",
  label: string,
  status: number,
  started: number,
): NativeSearchFailure {
  return failure(source, started, {
    kind: "api",
    category: "quota_exhausted",
    message: `${label}已耗尽`,
    status,
    retryable: false,
    quotaExhausted: true,
  });
}

function findZhihuQuotaRow(rows: unknown[], apiId: string): Record<string, unknown> | undefined {
  for (const row of rows) {
    if (isRecord(row) && row.APIID === apiId) return row;
  }
  return undefined;
}

function zhihuQuotaRemainingFailure(
  source: "zhihu" | "zhihu-web",
  label: string,
  status: number,
  started: number,
  remaining: unknown,
): NativeSearchFailure | undefined {
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
    return zhihuQuotaUnknownFailure(source, label, status, "缺少有效 RemainingQuota", started);
  }
  return remaining > 0 ? undefined : zhihuQuotaExhaustedFailure(source, label, status, started);
}

function zhihuQuotaPayloadFailure(
  source: "zhihu" | "zhihu-web",
  label: string,
  apiKey: string,
  status: number,
  data: unknown,
  started: number,
): NativeSearchFailure | undefined {
  if (!isRecord(data)) {
    return zhihuQuotaUnknownFailure(source, label, status, "响应不是对象", started);
  }
  if (data.Code === undefined || data.Code === null) {
    return zhihuQuotaUnknownFailure(source, label, status, "缺少 Code", started);
  }
  const codeFailure = zhihuCodeFailure(data, source, label, apiKey, status, started);
  if (codeFailure) return codeFailure;
  if (!Array.isArray(data.Data)) {
    return zhihuQuotaUnknownFailure(source, label, status, "Data 不是数组", started);
  }
  const row = findZhihuQuotaRow(data.Data, QUOTA_API_IDS[source]);
  if (!row) return zhihuQuotaUnknownFailure(source, label, status, "未返回对应额度项", started);
  return zhihuQuotaRemainingFailure(source, label, status, started, row.RemainingQuota);
}

/** 免费额度校验：仅在缺省动态免费模式（freeQuotaOnly）下、业务请求校验通过后调用，不消耗业务额度。 */
async function checkZhihuFreeQuota(
  source: "zhihu" | "zhihu-web",
  apiKey: string,
  signal: AbortSignal,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchFailure | undefined> {
  const label = quotaLabel(source);
  const outcome = await requestJson({
    source,
    label,
    url: zhihuQuotaUrl(source),
    method: "GET",
    headers: zhihuHeaders(apiKey),
    apiKey,
    timeoutMs,
    externalSignal: signal,
    started,
  });
  if (outcome.type === "error") return outcome.result;
  if (outcome.type === "http") {
    return zhihuHttpFailure(
      source,
      label,
      outcome.status,
      outcome.headers,
      outcome.text,
      apiKey,
      started,
    );
  }
  return zhihuQuotaPayloadFailure(
    source,
    label,
    apiKey,
    outcome.status,
    outcome.data,
    started,
  );
}

function zhihuCodeFailure(
  payload: Record<string, unknown>,
  source: NativeSearchSource,
  label: string,
  apiKey: string,
  status: number,
  started: number,
): NativeSearchFailure | undefined {
  const codeRaw = payload.Code;
  if (codeRaw === undefined || codeRaw === null) {
    return zhihuInvalidFailure(source, label, "缺少 Code", status, started);
  }
  const code = sanitizeUpstreamCode(String(codeRaw), apiKey);
  if (code === "0") return undefined;
  if (code === undefined) {
    return zhihuInvalidFailure(source, label, "Code 无效", status, started);
  }
  const detail = zhihuDetail(payload, "");
  return failure(source, started, {
    ...mapZhihuCode(label, code, detail, apiKey),
    status,
  });
}

type ZhihuPayloadResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; failure: NativeSearchFailure };

function zhihuPayloadResult(
  data: unknown,
  source: NativeSearchSource,
  label: string,
  apiKey: string,
  status: number,
  started: number,
): ZhihuPayloadResult {
  if (!isRecord(data)) {
    return {
      ok: false,
      failure: zhihuInvalidFailure(source, label, undefined, status, started),
    };
  }
  const codeFailure = zhihuCodeFailure(data, source, label, apiKey, status, started);
  if (codeFailure) return { ok: false, failure: codeFailure };
  return { ok: true, payload: data };
}

function hasZhihuValue(value: unknown): boolean {
  return value !== undefined && value !== null;
}

type ZhihuItemsResult =
  | { ok: true; items: unknown[] }
  | { ok: false; failure: NativeSearchFailure };

function zhihuItems(
  payload: Record<string, unknown>,
  source: NativeSearchSource,
  label: string,
  status: number,
  started: number,
): ZhihuItemsResult {
  const rawData = payload.Data;
  if (hasZhihuValue(rawData) && !isRecord(rawData)) {
    return {
      ok: false,
      failure: zhihuInvalidFailure(source, label, "Data 不是对象", status, started),
    };
  }
  const rawItems = isRecord(rawData) ? rawData.Items : undefined;
  if (!hasZhihuValue(rawItems)) return { ok: true, items: [] };
  if (!Array.isArray(rawItems)) {
    return {
      ok: false,
      failure: zhihuInvalidFailure(source, label, "Data.Items 不是数组", status, started),
    };
  }
  return { ok: true, items: rawItems };
}

function zhihuTitle(rawTitle: string | undefined, url: string): string {
  const text = rawTitle ? htmlToText(rawTitle) : "";
  return text || url;
}

function zhihuContent(raw: Record<string, unknown>): string {
  const text = optionalString(raw.ContentText) ?? "";
  return truncateContent(htmlToText(text));
}

function zhihuHit(raw: unknown, source: "zhihu" | "zhihu-web"): WebHit | undefined {
  if (!isRecord(raw)) return undefined;
  const rawUrl = optionalString(raw.Url);
  if (!rawUrl) return undefined;
  const url = stripUtm(rawUrl);
  if (!url) return undefined;

  const hit: WebHit = {
    url,
    title: zhihuTitle(optionalString(raw.Title), url),
    content: zhihuContent(raw),
    engine: source,
  };
  const publishedDate = publishedDateFromEditTime(raw.EditTime);
  if (publishedDate) hit.publishedDate = publishedDate;
  return hit;
}

function collectZhihuHits(
  items: unknown[],
  source: "zhihu" | "zhihu-web",
): WebHit[] {
  const hits: WebHit[] = [];
  for (const raw of items) {
    const hit = zhihuHit(raw, source);
    if (hit) hits.push(hit);
  }
  return hits;
}

async function executeZhihuSearch(
  source: "zhihu" | "zhihu-web",
  label: string,
  url: string,
  count: number,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchResult> {
  const outcome = await requestJson({
    source,
    label,
    url,
    method: "GET",
    headers: zhihuHeaders(options.apiKey),
    apiKey: options.apiKey,
    timeoutMs,
    externalSignal: options.signal,
    started,
  });

  if (outcome.type === "error") return noUsage(outcome.result);
  if (outcome.type === "http") {
    return noUsage(zhihuHttpFailure(
      source,
      label,
      outcome.status,
      outcome.headers,
      outcome.text,
      options.apiKey,
      started,
    ));
  }

  const parsedPayload = zhihuPayloadResult(
    outcome.data,
    source,
    label,
    options.apiKey,
    outcome.status,
    started,
  );
  if (!parsedPayload.ok) return noUsage(parsedPayload.failure);

  const parsedItems = zhihuItems(
    parsedPayload.payload,
    source,
    label,
    outcome.status,
    started,
  );
  if (!parsedItems.ok) return noUsage(parsedItems.failure);

  const hits = collectZhihuHits(parsedItems.items, source);
  const result = webSearchResult(hits.slice(0, count), Math.max(0, Date.now() - started));
  return { ...result, billing: requestsBilling(1) };
}

export async function searchZhihu(
  source: "zhihu" | "zhihu-web",
  query: string,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchResult> {
  const label = source === "zhihu-web" ? "知乎全网" : "知乎";
  const count = clampLimit(options.limit, 1, MAX_RESULTS[source]);
  const url = buildZhihuUrl(source, query, count);

  if (options.freeQuotaOnly) {
    const quotaFailure = await checkZhihuFreeQuota(
      source,
      options.apiKey,
      options.signal,
      timeoutMs,
      started,
    );
    if (quotaFailure) return noUsage(quotaFailure);
  }

  return await executeZhihuSearch(source, label, url, count, options, timeoutMs, started);
}
