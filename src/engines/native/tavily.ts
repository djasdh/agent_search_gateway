/** Tavily 原生搜索客户端：POST https://api.tavily.com/search。 */

import type { SearxngResult } from "../../search/searxng.js";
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
  type NativeSearchFailure,
  type NativeSearchOptions,
  type NativeSearchResult,
} from "./shared.js";

const LABEL = "Tavily";
const ENDPOINT = "https://api.tavily.com/search";
export const TAVILY_MAX_RESULTS = 20;

function tavilyDetail(text: string): string | undefined {
  const parsed = parseJsonObject(text);
  if (!parsed) return optionalString(text);
  const detail = parsed.detail;
  if (isRecord(detail)) {
    const msg = optionalString(detail.error) ?? optionalString(detail.message);
    if (msg) return msg;
  }
  if (Array.isArray(detail)) {
    const messages = detail
      .map((item) => (isRecord(item) ? optionalString(item.msg) : optionalString(item)))
      .filter((item): item is string => item !== undefined);
    if (messages.length > 0) return messages.join("; ");
  }
  if (typeof detail === "string" && detail.trim().length > 0) return detail;
  return optionalString(parsed.error) ?? optionalString(parsed.message);
}

function tavilyFailure(
  status: number,
  headers: Headers,
  text: string,
  apiKey: string,
  started: number,
): NativeSearchFailure {
  const detail = tavilyDetail(text);
  const suffix = detail ? `：${sanitizeDetail(detail, apiKey)}` : "";
  const retryAfterMs = parseRetryAfter(headers);
  const base = { status, retryAfterMs };

  if (status === 401 || status === 403) {
    return failure("tavily", started, {
      ...base,
      kind: "auth",
      message: `${LABEL} 鉴权失败（HTTP ${status}）${suffix}`,
      retryable: false,
    });
  }
  if (status === 402 || status === 432 || status === 433) {
    return failure("tavily", started, {
      ...base,
      kind: "api",
      message: `${LABEL} 额度受限（HTTP ${status}）${suffix}`,
      retryable: false,
      quotaExhausted: true,
    });
  }
  if (status === 429) {
    return failure("tavily", started, {
      ...base,
      kind: "api",
      message: `${LABEL} 请求限流（HTTP 429）${suffix}`,
      retryable: true,
    });
  }
  if (status === 434) {
    return failure("tavily", started, {
      ...base,
      kind: "api",
      message: `${LABEL} 服务容量受限（HTTP 434）${suffix}`,
      retryable: true,
    });
  }
  if (status === 408 || status === 504) {
    return failure("tavily", started, {
      ...base,
      kind: "timeout",
      message: `${LABEL} 请求超时（HTTP ${status}）${suffix}`,
      retryable: true,
    });
  }
  return failure("tavily", started, {
    ...base,
    kind: "api",
    message: `${LABEL} HTTP ${status}${suffix}`,
    retryable: status >= 500,
  });
}

export async function searchTavily(
  query: string,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchResult> {
  const category = options.category.trim().toLowerCase();
  const maxResults = clampLimit(options.limit, 1, TAVILY_MAX_RESULTS);
  const body: Record<string, unknown> = {
    query,
    topic: category,
    max_results: maxResults,
    search_depth: "basic",
    include_answer: false,
    include_raw_content: false,
  };

  const language = normalizeLanguage(options.language);
  if (language !== undefined) body.language = language;
  const safeSearch = normalizeSafeSearch(options.safeSearch);
  if (safeSearch !== undefined) body.safe_search = safeSearch !== "0";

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

  const data = outcome.data;
  if (!isRecord(data)) {
    return failure("tavily", started, {
      kind: "invalid",
      message: `${LABEL} 返回格式异常`,
      status: outcome.status,
      retryable: false,
    });
  }
  if (!Array.isArray(data.results)) {
    return failure("tavily", started, {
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
    const content = optionalString(raw.content) ?? optionalString(raw.raw_content) ?? "";
    const result: SearxngResult = {
      url,
      title,
      content,
      engine: "tavily",
      category,
    };
    if (typeof raw.score === "number" && Number.isFinite(raw.score)) {
      result.score = Math.min(1, Math.max(0, raw.score));
    }
    const publishedDate = optionalString(raw.published_date);
    if (publishedDate) result.publishedDate = publishedDate;
    const favicon = optionalString(raw.favicon);
    if (favicon) result.favicon = favicon;
    results.push(result);
  }

  return {
    ok: true,
    results: results.slice(0, maxResults),
    latencyMs: Math.max(0, Date.now() - started),
  };
}
