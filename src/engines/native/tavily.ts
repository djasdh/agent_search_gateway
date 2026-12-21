/** Tavily 原生搜索客户端：POST https://api.tavily.com/search。 */

import type { GatewayBillingInfo } from "../provider.js";
import { webSearchResult, type WebHit } from "../web.js";
import {
  clampLimit,
  failure,
  hostnameOf,
  isRecord,
  normalizeLanguage,
  normalizeSafeSearch,
  optionalString,
  parseJsonObject,
  parseRetryAfter,
  requestJson,
  sanitizeDetail,
  type NativeSearchError,
  type NativeSearchFailure,
  type NativeSearchOptions,
  type NativeSearchResult,
} from "./shared.js";

const LABEL = "Tavily";
const ENDPOINT = "https://api.tavily.com/search";
export const TAVILY_MAX_RESULTS = 20;

type TavilyFailureFields = Pick<NativeSearchError, "kind" | "message" | "retryable" | "category"> & {
  quotaExhausted?: boolean;
};

type TavilyResultsResult =
  | { ok: true; results: unknown[] }
  | { ok: false; failure: NativeSearchFailure };

function joinDetailMessages(detail: unknown[]): string | undefined {
  const messages = detail
    .map((item) => (isRecord(item) ? optionalString(item.msg) : optionalString(item)))
    .filter((item): item is string => item !== undefined);
  return messages.length > 0 ? messages.join("; ") : undefined;
}

function detailFromParsed(detail: unknown): string | undefined {
  if (isRecord(detail)) {
    return optionalString(detail.error) ?? optionalString(detail.message);
  }
  if (Array.isArray(detail)) return joinDetailMessages(detail);
  if (typeof detail === "string" && detail.trim().length > 0) return detail;
  return undefined;
}

function tavilyDetail(text: string): string | undefined {
  const parsed = parseJsonObject(text);
  if (!parsed) return optionalString(text);
  return (
    detailFromParsed(parsed.detail) ??
    optionalString(parsed.error) ??
    optionalString(parsed.message)
  );
}

function isTavilyTimeoutStatus(status: number): boolean {
  return status === 408 || status === 504;
}

function isTavilyQuotaStatus(status: number): boolean {
  return status === 432 || status === 433;
}

function tavilyAuthFields(status: number, suffix: string): TavilyFailureFields {
  const permissionDenied = status === 403;
  return {
    kind: "auth",
    category: permissionDenied ? "permission_denied" : "authentication",
    message: `${LABEL} ${permissionDenied ? "权限不足" : "鉴权失败"}（HTTP ${status}）${suffix}`,
    retryable: false,
  };
}

function tavilyDefaultFields(status: number, suffix: string): TavilyFailureFields {
  const unavailable = status === 500 || status === 502 || status === 503;
  return {
    kind: "api",
    category: unavailable ? "unavailable" : "unknown",
    message: `${LABEL} HTTP ${status}${suffix}`,
    retryable: status >= 500,
  };
}

function tavilyStatusFields(status: number, suffix: string): TavilyFailureFields {
  if (status === 401 || status === 403) return tavilyAuthFields(status, suffix);
  if (isTavilyQuotaStatus(status)) {
    return {
      kind: "api",
      category: "quota_exhausted",
      message: `${LABEL} 额度受限（HTTP ${status}）${suffix}`,
      retryable: false,
      quotaExhausted: true,
    };
  }
  if (status === 429) {
    return {
      kind: "api",
      category: "rate_limited",
      message: `${LABEL} 请求限流（HTTP 429）${suffix}`,
      retryable: true,
    };
  }
  if (status === 434) {
    return {
      kind: "api",
      category: "unavailable",
      message: `${LABEL} 服务容量受限（HTTP 434）${suffix}`,
      retryable: true,
    };
  }
  if (isTavilyTimeoutStatus(status)) {
    return {
      kind: "timeout",
      category: "timeout",
      message: `${LABEL} 请求超时（HTTP ${status}）${suffix}`,
      retryable: true,
    };
  }
  return tavilyDefaultFields(status, suffix);
}

export function tavilyFailure(
  status: number,
  headers: Headers,
  text: string,
  apiKey: string,
  started: number,
): NativeSearchFailure {
  const detail = tavilyDetail(text);
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";
  const retryAfterMs = parseRetryAfter(headers);
  return failure("tavily", started, {
    status,
    retryAfterMs,
    ...tavilyStatusFields(status, suffix),
  });
}

function tavilyTitle(raw: Record<string, unknown>, url: string): string {
  return optionalString(raw.title) ?? hostnameOf(url) ?? url;
}

function tavilyContent(raw: Record<string, unknown>): string {
  return optionalString(raw.content) ?? optionalString(raw.raw_content) ?? "";
}

function applyTavilyScore(hit: WebHit, value: unknown): void {
  if (typeof value !== "number" || !Number.isFinite(value)) return;
  hit.score = Math.min(1, Math.max(0, value));
}

function tavilyHit(raw: unknown): WebHit | undefined {
  if (!isRecord(raw)) return undefined;
  const url = optionalString(raw.url);
  if (!url) return undefined;

  const hit: WebHit = {
    url,
    title: tavilyTitle(raw, url),
    content: tavilyContent(raw),
    engine: "tavily",
  };
  applyTavilyScore(hit, raw.score);
  const publishedDate = optionalString(raw.published_date);
  if (publishedDate) hit.publishedDate = publishedDate;
  return hit;
}

function buildTavilyBody(
  query: string,
  options: NativeSearchOptions,
  category: string,
  maxResults: number,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query,
    topic: category,
    max_results: maxResults,
    search_depth: "basic",
    include_answer: false,
    include_raw_content: false,
    include_usage: true,
  };
  const language = normalizeLanguage(options.language);
  if (language !== undefined) body.language = language;
  const safeSearch = normalizeSafeSearch(options.safeSearch);
  if (safeSearch !== undefined) body.safe_search = safeSearch !== "0";
  return body;
}

export function tavilyBilling(data: unknown): GatewayBillingInfo | undefined {
  if (!isRecord(data) || !isRecord(data.usage)) return undefined;
  const credits = data.usage.credits;
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0) return undefined;
  return { usage: [{ unit: "credits", amount: credits }] };
}

function tavilyResults(data: unknown, status: number, started: number): TavilyResultsResult {
  if (!isRecord(data)) {
    return {
      ok: false,
      failure: failure("tavily", started, {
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
      failure: failure("tavily", started, {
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

function collectTavilyHits(rawResults: unknown[]): WebHit[] {
  const hits: WebHit[] = [];
  for (const raw of rawResults) {
    const hit = tavilyHit(raw);
    if (hit) hits.push(hit);
  }
  return hits;
}

export async function searchTavily(
  query: string,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchResult> {
  const category = options.category.trim().toLowerCase();
  const maxResults = clampLimit(options.limit, 1, TAVILY_MAX_RESULTS);
  const body = buildTavilyBody(query, options, category, maxResults);

  const outcome = await requestJson({
    source: "tavily",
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
    return tavilyFailure(outcome.status, outcome.headers, outcome.text, options.apiKey, started);
  }

  const parsed = tavilyResults(outcome.data, outcome.status, started);
  if (!parsed.ok) return parsed.failure;
  const hits = collectTavilyHits(parsed.results);
  const result = webSearchResult(hits.slice(0, maxResults), Math.max(0, Date.now() - started));
  const billing = tavilyBilling(outcome.data);
  return billing === undefined ? result : { ...result, billing };
}
