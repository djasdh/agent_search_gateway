/** Exa 原生搜索客户端：POST https://api.exa.ai/search。 */

import type { SearxngResult } from "../../search/searxng.js";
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
  type NativeSearchFailure,
  type NativeSearchOptions,
  type NativeSearchResult,
} from "./shared.js";

const LABEL = "Exa";
const ENDPOINT = "https://api.exa.ai/search";
const MAX_RESULTS = 100;

function joinHighlights(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts = value
    .map((item) => optionalString(item))
    .filter((item): item is string => item !== undefined);
  return parts.length > 0 ? parts.join("\n") : undefined;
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
  const base = { status, upstreamCode: tag, retryAfterMs };

  if (status === 401 || status === 403) {
    return failure("exa", started, {
      ...base,
      kind: "auth",
      message: `${LABEL} 鉴权失败（HTTP ${status}）${suffix}`,
      retryable: false,
    });
  }
  if (status === 402) {
    return failure("exa", started, {
      ...base,
      kind: "api",
      message: `${LABEL} 额度或支付受限（HTTP 402）${suffix}`,
      retryable: false,
      quotaExhausted: true,
    });
  }
  if (status === 429) {
    return failure("exa", started, {
      ...base,
      kind: "api",
      message: `${LABEL} 请求限流（HTTP 429）${suffix}`,
      retryable: true,
    });
  }
  if (status === 408 || status === 504) {
    return failure("exa", started, {
      ...base,
      kind: "timeout",
      message: `${LABEL} 请求超时（HTTP ${status}）${suffix}`,
      retryable: true,
    });
  }
  return failure("exa", started, {
    ...base,
    kind: "api",
    message: `${LABEL} HTTP ${status}${suffix}`,
    retryable: status >= 500,
  });
}

export async function searchExa(
  query: string,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchResult> {
  const category = options.category.trim().toLowerCase();
  const numResults = clampLimit(options.limit, 1, MAX_RESULTS);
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

  const data = outcome.data;
  if (!isRecord(data)) {
    return failure("exa", started, {
      kind: "invalid",
      message: `${LABEL} 返回格式异常`,
      status: outcome.status,
      retryable: false,
    });
  }
  if (!Array.isArray(data.results)) {
    return failure("exa", started, {
      kind: "invalid",
      message: `${LABEL} 返回格式异常：results 不是数组`,
      status: outcome.status,
      retryable: false,
    });
  }

  const results: SearxngResult[] = [];
  for (const raw of data.results) {
    if (!isRecord(raw)) continue;
    const url = optionalString(raw.url);
    if (!url) continue;

    const title = optionalString(raw.title) ?? hostnameOf(url) ?? url;
    const content =
      joinHighlights(raw.highlights) ??
      optionalString(raw.summary) ??
      optionalString(raw.text) ??
      "";

    const result: SearxngResult = {
      url,
      title,
      content,
      engine: "exa",
      category,
    };
    const publishedDate = optionalString(raw.publishedDate);
    if (publishedDate) result.publishedDate = publishedDate;
    const author = optionalString(raw.author);
    if (author) result.author = author;
    const favicon = optionalString(raw.favicon);
    if (favicon) result.favicon = favicon;
    const image = optionalString(raw.image);
    if (image) result.image = image;
    results.push(result);
  }

  return {
    ok: true,
    results: results.slice(0, numResults),
    latencyMs: Math.max(0, Date.now() - started),
  };
}
