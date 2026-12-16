/** Firecrawl 原生搜索客户端：POST https://api.firecrawl.dev/v2/search。 */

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

const LABEL = "Firecrawl";
const ENDPOINT = "https://api.firecrawl.dev/v2/search";
const MAX_RESULTS = 100;

interface FirecrawlErrorInfo {
  code?: string;
  detail?: string;
}

function parseFirecrawlErrorText(text: string): FirecrawlErrorInfo {
  const parsed = parseJsonObject(text);
  if (!parsed) return { detail: optionalString(text) };
  return {
    code: optionalString(parsed.code),
    detail: optionalString(parsed.error) ?? optionalString(parsed.message) ?? optionalString(text),
  };
}

function firecrawlFailure(
  status: number,
  headers: Headers,
  info: FirecrawlErrorInfo,
  apiKey: string,
  started: number,
): NativeSearchFailure {
  const suffix = info.detail ? `：${sanitizeDetail(info.detail, apiKey)}` : "";
  const retryAfterMs = parseRetryAfter(headers);
  const base = {
    status,
    upstreamCode: info.code,
    retryAfterMs,
  };
  const codeSaysQuota =
    info.code !== undefined && /(?:quota|credit|payment|billing)/i.test(info.code);

  if (status === 401 || status === 403) {
    return failure("firecrawl", started, {
      ...base,
      kind: "auth",
      message: `${LABEL} 鉴权失败（HTTP ${status}）${suffix}`,
      retryable: false,
    });
  }
  if (status === 429) {
    return failure("firecrawl", started, {
      ...base,
      kind: "api",
      message: `${LABEL} 请求限流（HTTP 429）${suffix}`,
      retryable: true,
    });
  }
  if (status === 402 || codeSaysQuota) {
    return failure("firecrawl", started, {
      ...base,
      kind: "api",
      message: `${LABEL} 额度受限（HTTP ${status}）${suffix}`,
      retryable: false,
      quotaExhausted: true,
    });
  }
  if (status === 408 || status === 504) {
    return failure("firecrawl", started, {
      ...base,
      kind: "timeout",
      message: `${LABEL} 请求超时（HTTP ${status}）${suffix}`,
      retryable: true,
    });
  }
  return failure("firecrawl", started, {
    ...base,
    kind: "api",
    message: `${LABEL} HTTP ${status}${suffix}`,
    retryable: status >= 500 || info.code === "UNKNOWN_ERROR",
  });
}

export async function searchFirecrawl(
  query: string,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<NativeSearchResult> {
  const category = options.category.trim().toLowerCase();
  const limit = clampLimit(options.limit, 1, MAX_RESULTS);
  const body: Record<string, unknown> = {
    query,
    limit,
    sources: [category === "news" ? "news" : "web"],
  };
  const safeSearch = normalizeSafeSearch(options.safeSearch);
  if (safeSearch !== undefined) body.safe = safeSearch !== "0";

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

  const payload = outcome.data;
  if (!isRecord(payload)) {
    return failure("firecrawl", started, {
      kind: "invalid",
      message: `${LABEL} 返回格式异常`,
      status: outcome.status,
      retryable: false,
    });
  }
  if (payload.success === false) {
    const info: FirecrawlErrorInfo = {
      code: optionalString(payload.code),
      detail: optionalString(payload.error) ?? optionalString(payload.message),
    };
    return firecrawlFailure(outcome.status, outcome.headers, info, options.apiKey, started);
  }

  const data = payload.data;
  if (!isRecord(data)) {
    return failure("firecrawl", started, {
      kind: "invalid",
      message: `${LABEL} 返回格式异常：data 不是对象`,
      status: outcome.status,
      retryable: false,
    });
  }

  const resultKey = category === "news" ? "news" : "web";
  const rawList = data[resultKey];
  let rawItems: unknown[];
  if (rawList === undefined) {
    rawItems = [];
  } else if (!Array.isArray(rawList)) {
    return failure("firecrawl", started, {
      kind: "invalid",
      message: `${LABEL} 返回格式异常：data.${resultKey} 不是数组`,
      status: outcome.status,
      retryable: false,
    });
  } else {
    rawItems = rawList;
  }

  const results: SearxngResult[] = [];
  for (const raw of rawItems) {
    if (!isRecord(raw)) continue;
    const metadata = isRecord(raw.metadata) ? raw.metadata : {};
    const url = optionalString(raw.url) ?? optionalString(metadata.sourceURL);
    if (!url) continue;

    const title =
      optionalString(raw.title) ?? optionalString(metadata.title) ?? hostnameOf(url) ?? url;
    const content =
      optionalString(raw.description) ??
      optionalString(raw.snippet) ??
      optionalString(raw.markdown) ??
      optionalString(metadata.description) ??
      "";
    const result: SearxngResult = {
      url,
      title,
      content,
      engine: "firecrawl",
      category,
    };
    const publishedDate = optionalString(raw.date) ?? optionalString(raw.publishedDate);
    if (publishedDate) result.publishedDate = publishedDate;
    const imageUrl = optionalString(raw.imageUrl);
    if (imageUrl) result.imageUrl = imageUrl;
    const favicon = optionalString(raw.favicon) ?? optionalString(metadata.favicon);
    if (favicon) result.favicon = favicon;
    results.push(result);
  }

  return {
    ok: true,
    results: results.slice(0, limit),
    latencyMs: Math.max(0, Date.now() - started),
  };
}
