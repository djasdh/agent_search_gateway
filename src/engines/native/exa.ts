/** Exa 原生搜索客户端：POST https://api.exa.ai/search。 */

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

const LABEL = "Exa";
const ENDPOINT = "https://api.exa.ai/search";
const MAX_RESULTS = 100;

type ExaFailureFields = Pick<NativeSearchError, "kind" | "message" | "retryable" | "category"> & {
  quotaExhausted?: boolean;
};

type ExaResultsResult =
  | { ok: true; results: unknown[] }
  | { ok: false; failure: NativeSearchFailure };

function joinHighlights(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts = value
    .map((item) => optionalString(item))
    .filter((item): item is string => item !== undefined);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

// 官方错误码：https://exa.ai/docs/admin/error-codes.md
// 仅这三个 402 tag 明确表示额度/预算耗尽；X402/MPP 支付协议与策略类 tag 不在此列。
const EXA_QUOTA_TAGS: ReadonlySet<string> = new Set([
  "NO_MORE_CREDITS",
  "API_KEY_BUDGET_EXCEEDED",
  "TEAM_BUDGET_EXCEEDED",
]);

function isExaQuotaCode(code: string | undefined): boolean {
  return code !== undefined && EXA_QUOTA_TAGS.has(code);
}

function exaQuotaFields(status: number, suffix: string): ExaFailureFields {
  return {
    kind: "api",
    category: "quota_exhausted",
    message: `${LABEL} 额度或支付受限（HTTP ${status}）${suffix}`,
    retryable: false,
    quotaExhausted: true,
  };
}

function exaAuthFields(status: number, suffix: string): ExaFailureFields {
  const permissionDenied = status === 403;
  return {
    kind: "auth",
    category: permissionDenied ? "permission_denied" : "authentication",
    message: `${LABEL} ${permissionDenied ? "权限不足" : "鉴权失败"}（HTTP ${status}）${suffix}`,
    retryable: false,
  };
}

function exaDefaultFields(status: number, suffix: string): ExaFailureFields {
  const unavailable = status === 500 || status === 502 || status === 503;
  return {
    kind: "api",
    category: unavailable ? "unavailable" : "unknown",
    message: `${LABEL} HTTP ${status}${suffix}`,
    retryable: status >= 500,
  };
}

function exaStatusFields(status: number, code: string | undefined, suffix: string): ExaFailureFields {
  if (isExaQuotaCode(code)) return exaQuotaFields(status, suffix);
  if (status === 401 || status === 403) return exaAuthFields(status, suffix);
  if (status === 429) {
    return {
      kind: "api",
      category: "rate_limited",
      message: `${LABEL} 请求限流（HTTP 429）${suffix}`,
      retryable: true,
    };
  }
  if (status === 408 || status === 504) {
    return {
      kind: "timeout",
      category: "timeout",
      message: `${LABEL} 请求超时（HTTP ${status}）${suffix}`,
      retryable: true,
    };
  }
  return exaDefaultFields(status, suffix);
}

function exaFailure(
  status: number,
  headers: Headers,
  text: string,
  apiKey: string,
  started: number,
): NativeSearchFailure {
  const parsed = parseJsonObject(text);
  const detail = optionalString(parsed?.error) ?? (text.trim().length > 0 ? text : undefined);
  const tag = sanitizeUpstreamCode(optionalString(parsed?.tag), apiKey);
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";
  const retryAfterMs = parseRetryAfter(headers);
  return failure("exa", started, {
    status,
    upstreamCode: tag,
    retryAfterMs,
    ...exaStatusFields(status, tag, suffix),
  });
}

function exaTitle(raw: Record<string, unknown>, url: string): string {
  return optionalString(raw.title) ?? hostnameOf(url) ?? url;
}

function exaContent(raw: Record<string, unknown>): string {
  return (
    joinHighlights(raw.highlights) ??
    optionalString(raw.summary) ??
    optionalString(raw.text) ??
    ""
  );
}

function exaHit(raw: unknown): WebHit | undefined {
  if (!isRecord(raw)) return undefined;
  const url = optionalString(raw.url);
  if (!url) return undefined;

  const hit: WebHit = {
    url,
    title: exaTitle(raw, url),
    content: exaContent(raw),
    engine: "exa",
  };
  const publishedDate = optionalString(raw.publishedDate);
  if (publishedDate) hit.publishedDate = publishedDate;
  return hit;
}

function exaBilling(data: unknown): GatewayBillingInfo | undefined {
  if (!isRecord(data) || !isRecord(data.costDollars)) return undefined;
  const total = data.costDollars.total;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  // 官方文档：costDollars.total 为本次请求的估算美元费用，不是发票记录。
  return { cost: { currency: "USD", amount: total, estimated: true } };
}

function buildExaBody(
  query: string,
  options: NativeSearchOptions,
  category: string,
  numResults: number,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query,
    type: "auto",
    numResults,
    contents: { highlights: true },
  };
  if (category === "news") body.category = "news";
  if (category === "finance") body.category = "financial report";
  const safeSearch = normalizeSafeSearch(options.safeSearch);
  if (safeSearch !== undefined) body.moderation = safeSearch !== "0";
  return body;
}

function exaResults(data: unknown, status: number, started: number): ExaResultsResult {
  if (!isRecord(data)) {
    return {
      ok: false,
      failure: failure("exa", started, {
        kind: "invalid",
        category: "invalid_response",
        message: `${LABEL} 返回格式异常`,
        status,
        retryable: false,
      }),
    };
  }
  if (!Array.isArray(data.results)) {
    return {
      ok: false,
      failure: failure("exa", started, {
        kind: "invalid",
        category: "invalid_response",
        message: `${LABEL} 返回格式异常：results 不是数组`,
        status,
        retryable: false,
      }),
    };
  }
  return { ok: true, results: data.results };
}

function collectExaHits(rawResults: unknown[]): WebHit[] {
  const hits: WebHit[] = [];
  for (const raw of rawResults) {
    const hit = exaHit(raw);
    if (hit) hits.push(hit);
  }
  return hits;
}

export async function searchExa(
  query: string,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchResult> {
  const category = options.category.trim().toLowerCase();
  const numResults = clampLimit(options.limit, 1, MAX_RESULTS);
  const body = buildExaBody(query, options, category, numResults);

  const outcome = await requestJson({
    source: "exa",
    label: LABEL,
    url: ENDPOINT,
    method: "POST",
    headers: {
      "x-api-key": options.apiKey,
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
    return exaFailure(outcome.status, outcome.headers, outcome.text, options.apiKey, started);
  }

  const parsed = exaResults(outcome.data, outcome.status, started);
  if (!parsed.ok) return parsed.failure;
  const hits = collectExaHits(parsed.results);
  const result = webSearchResult(hits.slice(0, numResults), Math.max(0, Date.now() - started));
  const billing = exaBilling(outcome.data);
  return billing === undefined ? result : { ...result, billing };
}
