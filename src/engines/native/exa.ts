/** Exa 原生搜索客户端：POST https://api.exa.ai/search。 */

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
  type NativeSearchError,
  type NativeSearchFailure,
  type NativeSearchOptions,
  type NativeSearchResult,
} from "./shared.js";

const LABEL = "Exa";
const ENDPOINT = "https://api.exa.ai/search";
const MAX_RESULTS = 100;

type ExaFailureFields = Pick<NativeSearchError, "kind" | "message" | "retryable"> & {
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

function exaStatusFields(status: number, suffix: string): ExaFailureFields {
  if (status === 401 || status === 403) {
    return {
      kind: "auth",
      message: `${LABEL} 鉴权失败（HTTP ${status}）${suffix}`,
      retryable: false,
    };
  }
  if (status === 402) {
    return {
      kind: "api",
      message: `${LABEL} 额度或支付受限（HTTP 402）${suffix}`,
      retryable: false,
      quotaExhausted: true,
    };
  }
  if (status === 429) {
    return {
      kind: "api",
      message: `${LABEL} 请求限流（HTTP 429）${suffix}`,
      retryable: true,
    };
  }
  if (status === 408 || status === 504) {
    return {
      kind: "timeout",
      message: `${LABEL} 请求超时（HTTP ${status}）${suffix}`,
      retryable: true,
    };
  }
  return {
    kind: "api",
    message: `${LABEL} HTTP ${status}${suffix}`,
    retryable: status >= 500,
  };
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
  const tag = optionalString(parsed?.tag);
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";
  const retryAfterMs = parseRetryAfter(headers);
  return failure("exa", started, {
    status,
    upstreamCode: tag,
    retryAfterMs,
    ...exaStatusFields(status, suffix),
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
  return webSearchResult(hits.slice(0, numResults), Math.max(0, Date.now() - started));
}
