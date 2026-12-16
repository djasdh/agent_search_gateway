/**
 * 知乎开放平台原生搜索客户端（站内 zhihu_search / 全网 global_search）。
 *
 * 请求与响应字段契约以官方 Bearer 鉴权说明和本地 SearXNG zhihu.py 适配器为准：
 * GET + Authorization Bearer + X-Request-Timestamp（秒级 Unix 时间戳），参数 Query/Count，
 * 全网搜索额外带 SearchDB=all；响应 Data.Items[]。
 */

import type { SearxngResult } from "../../search/searxng.js";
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

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const isHex = body[1]?.toLowerCase() === "x";
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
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

function zhihuDetail(parsed: Record<string, unknown> | undefined, text: string): string | undefined {
  if (parsed) {
    const msg =
      optionalString(parsed.Message) ??
      optionalString(parsed.Msg) ??
      optionalString(parsed.Error) ??
      optionalString(parsed.message) ??
      optionalString(parsed.msg) ??
      optionalString(parsed.error);
    if (msg) return msg;
  }
  return optionalString(text);
}

function mapZhihuCode(
  source: NativeSearchSource,
  label: string,
  code: string,
  detail: string | undefined,
  apiKey: string,
): Pick<NativeSearchError, "kind" | "message" | "retryable" | "quotaExhausted"> {
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";
  switch (code) {
    case "10001":
      return {
        kind: "invalid",
        message: `${label} 请求参数错误（Code 10001）${suffix}`,
        retryable: false,
      };
    case "20001":
      return {
        kind: "auth",
        message: `${label} 鉴权失败（Code 20001）${suffix}`,
        retryable: false,
      };
    case "30001":
      return {
        kind: "api",
        message: `${label} 请求限流（Code 30001）${suffix}`,
        retryable: true,
      };
    case "30002":
      return {
        kind: "api",
        message: `${label} 额度已耗尽（Code 30002）${suffix}`,
        retryable: false,
        quotaExhausted: true,
      };
    case "30003":
      return {
        kind: "api",
        message: `${label} 请求被风控拒绝（Code 30003）${suffix}`,
        retryable: false,
      };
    case "50002":
      return {
        kind: "api",
        message: `${label} 上游搜索失败（Code 50002）${suffix}`,
        retryable: true,
      };
    case "90001":
      return {
        kind: "api",
        message: `${label} 上游内部错误（Code 90001）${suffix}`,
        retryable: true,
      };
    default:
      return {
        kind: "api",
        message: `${label} 返回错误（Code ${code}）${suffix}`,
        retryable: false,
      };
  }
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
  const rawCode = parsed?.Code;
  const code =
    typeof rawCode === "number" || typeof rawCode === "string" ? String(rawCode) : undefined;
  const retryAfterMs = parseRetryAfter(headers);
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";

  if (code && code !== "0") {
    return failure(source, started, {
      ...mapZhihuCode(source, label, code, detail, apiKey),
      status,
      upstreamCode: code,
      retryAfterMs,
    });
  }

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

export async function searchZhihu(
  source: "zhihu" | "zhihu-web",
  query: string,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchResult> {
  const label = source === "zhihu-web" ? "知乎全网" : "知乎";
  const count = clampLimit(options.limit, 1, MAX_RESULTS[source]);
  const params = new URLSearchParams();
  params.set("Query", query);
  params.set("Count", String(count));
  if (source === "zhihu-web") params.set("SearchDB", "all");
  const url = `${BASE_URL}${ENDPOINTS[source]}?${params.toString()}`;
  const headers = {
    Authorization: `Bearer ${options.apiKey}`,
    "X-Request-Timestamp": String(Math.floor(Date.now() / 1000)),
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  const outcome = await requestJson({
    source,
    label,
    url,
    method: "GET",
    headers,
    apiKey: options.apiKey,
    timeoutMs,
    externalSignal: options.signal,
    started,
  });

  if (outcome.type === "error") return outcome.result;
  if (outcome.type === "http") {
    return zhihuHttpFailure(source, label, outcome.status, outcome.headers, outcome.text, options.apiKey, started);
  }

  const payload = outcome.data;
  if (!isRecord(payload)) {
    return failure(source, started, {
      kind: "invalid",
      message: `${label} 返回格式异常`,
      status: outcome.status,
      retryable: false,
    });
  }
  const codeRaw = payload.Code;
  if (codeRaw === undefined || codeRaw === null) {
    return failure(source, started, {
      kind: "invalid",
      message: `${label} 返回格式异常：缺少 Code`,
      status: outcome.status,
      retryable: false,
    });
  }
  const code = String(codeRaw);
  if (code !== "0") {
    const detail = zhihuDetail(payload, "");
    return failure(source, started, {
      ...mapZhihuCode(source, label, code, detail, options.apiKey),
      status: outcome.status,
      upstreamCode: code,
    });
  }

  const rawData = payload.Data;
  if (rawData !== undefined && rawData !== null && !isRecord(rawData)) {
    return failure(source, started, {
      kind: "invalid",
      message: `${label} 返回格式异常：Data 不是对象`,
      status: outcome.status,
      retryable: false,
    });
  }
  const rawItems = isRecord(rawData) ? rawData.Items : undefined;
  let items: unknown[];
  if (rawItems === undefined || rawItems === null) {
    items = [];
  } else if (!Array.isArray(rawItems)) {
    return failure(source, started, {
      kind: "invalid",
      message: `${label} 返回格式异常：Data.Items 不是数组`,
      status: outcome.status,
      retryable: false,
    });
  } else {
    items = rawItems;
  }

  const results: SearxngResult[] = [];
  for (const raw of items) {
    if (!isRecord(raw)) continue;
    const rawUrl = optionalString(raw.Url);
    if (!rawUrl) continue;
    const url = stripUtm(rawUrl);
    if (!url) continue;

    const rawTitle = optionalString(raw.Title);
    const title = (rawTitle ? htmlToText(rawTitle) : "") || url;
    const content = truncateContent(htmlToText(optionalString(raw.ContentText) ?? ""));
    const result: SearxngResult = {
      url,
      title,
      content,
      engine: source,
      category: "general",
    };
    const author = optionalString(raw.AuthorName);
    if (author) result.author = author;
    const publishedDate = publishedDateFromEditTime(raw.EditTime);
    if (publishedDate) result.publishedDate = publishedDate;
    results.push(result);
  }

  return {
    ok: true,
    results: results.slice(0, count),
    latencyMs: Math.max(0, Date.now() - started),
  };
}
