/**
 * 知乎开放平台原生搜索客户端（站内 zhihu_search / 全网 global_search）。
 *
 * 请求与响应字段契约以官方 Bearer 鉴权说明和本地 SearXNG zhihu.py 适配器为准：
 * GET + Authorization Bearer + X-Request-Timestamp（秒级 Unix 时间戳），参数 Query/Count，
 * 全网搜索额外带 SearchDB=all；响应 Data.Items[]。
 */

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

interface ZhihuCodeSpec {
  kind: NativeSearchError["kind"];
  text: string;
  retryable: boolean;
  quotaExhausted?: boolean;
}

const ZHIHU_CODE_SPECS = new Map<string, ZhihuCodeSpec>([
  ["10001", { kind: "invalid", text: "请求参数错误", retryable: false }],
  ["20001", { kind: "auth", text: "鉴权失败", retryable: false }],
  ["30001", { kind: "api", text: "请求限流", retryable: true }],
  ["30002", { kind: "api", text: "额度已耗尽", retryable: false, quotaExhausted: true }],
  ["30003", { kind: "api", text: "请求被风控拒绝", retryable: false }],
  ["50002", { kind: "api", text: "上游搜索失败", retryable: true }],
  ["90001", { kind: "api", text: "上游内部错误", retryable: true }],
]);

function mapZhihuCode(
  label: string,
  code: string,
  detail: string | undefined,
  apiKey: string,
): Pick<NativeSearchError, "kind" | "message" | "retryable" | "quotaExhausted"> {
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";
  const spec = ZHIHU_CODE_SPECS.get(code);
  if (!spec) {
    return {
      kind: "api",
      message: `${label} 返回错误（Code ${code}）${suffix}`,
      retryable: false,
    };
  }
  const result: Pick<NativeSearchError, "kind" | "message" | "retryable" | "quotaExhausted"> = {
    kind: spec.kind,
    message: `${label} ${spec.text}（Code ${code}）${suffix}`,
    retryable: spec.retryable,
  };
  if (spec.quotaExhausted) result.quotaExhausted = true;
  return result;
}

function zhihuCodeOf(rawCode: unknown): string | undefined {
  if (typeof rawCode === "number" || typeof rawCode === "string") return String(rawCode);
  return undefined;
}

function zhihuStatusFailure(
  source: NativeSearchSource,
  label: string,
  status: number,
  code: string | undefined,
  suffix: string,
  retryAfterMs: number | undefined,
  started: number,
): NativeSearchFailure {
  if (status === 401 || status === 403) {
    return failure(source, started, {
      kind: "auth",
      message: `${label} 鉴权失败（HTTP ${status}）${suffix}`,
      status,
      upstreamCode: code,
      retryAfterMs,
      retryable: false,
    });
  }
  if (status === 402) {
    return failure(source, started, {
      kind: "api",
      message: `${label} 额度受限（HTTP 402）${suffix}`,
      status,
      retryAfterMs,
      retryable: false,
      quotaExhausted: true,
    });
  }
  if (status === 429) {
    return failure(source, started, {
      kind: "api",
      message: `${label} 请求限流（HTTP 429）${suffix}`,
      status,
      retryAfterMs,
      retryable: true,
    });
  }
  if (status === 408 || status === 504) {
    return failure(source, started, {
      kind: "timeout",
      message: `${label} 请求超时（HTTP ${status}）${suffix}`,
      status,
      retryAfterMs,
      retryable: true,
    });
  }
  return failure(source, started, {
    kind: "api",
    message: `${label} HTTP ${status}${suffix}`,
    status,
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
  const code = zhihuCodeOf(parsed?.Code);
  const retryAfterMs = parseRetryAfter(headers);
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";

  if (code && code !== "0") {
    return failure(source, started, {
      ...mapZhihuCode(label, code, detail, apiKey),
      status,
      upstreamCode: code,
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
  const code = String(codeRaw);
  if (code === "0") return undefined;
  const detail = zhihuDetail(payload, "");
  return failure(source, started, {
    ...mapZhihuCode(label, code, detail, apiKey),
    status,
    upstreamCode: code,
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

  if (outcome.type === "error") return outcome.result;
  if (outcome.type === "http") {
    return zhihuHttpFailure(
      source,
      label,
      outcome.status,
      outcome.headers,
      outcome.text,
      options.apiKey,
      started,
    );
  }

  const parsedPayload = zhihuPayloadResult(
    outcome.data,
    source,
    label,
    options.apiKey,
    outcome.status,
    started,
  );
  if (!parsedPayload.ok) return parsedPayload.failure;

  const parsedItems = zhihuItems(
    parsedPayload.payload,
    source,
    label,
    outcome.status,
    started,
  );
  if (!parsedItems.ok) return parsedItems.failure;

  const hits = collectZhihuHits(parsedItems.items, source);
  return webSearchResult(hits.slice(0, count), Math.max(0, Date.now() - started));
}
