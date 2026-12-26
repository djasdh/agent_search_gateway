/** Tavily Extract 原生抓取：POST https://api.tavily.com/extract（basic、单 URL、markdown）。 */

import { isRecord, optionalString, sanitizeDetail } from "../../engines/native/shared.js";
import { tavilyBilling, tavilyFailure } from "../../engines/native/tavily.js";
import {
  fetchFailure,
  invalidResponseFailure,
  runNativeFetch,
  toFetchResult,
  truncateUtf8Info,
  truncatedFlag,
  type NativeFetchCallOptions,
  type NativeFetchParseContext,
  type NativeFetchResult,
} from "./shared.js";

const VENDOR = "tavily" as const;
const ZERO_CREDITS = { usage: [{ unit: "credits", amount: 0 }] };

function failedResultDetail(data: Record<string, unknown>): string | undefined {
  const failed = Array.isArray(data.failed_results) ? data.failed_results : [];
  for (const item of failed) {
    if (!isRecord(item)) continue;
    const error = optionalString(item.error);
    if (error) return error;
  }
  return undefined;
}

function pickTavilyContent(results: unknown[], targetUrl: string): string | undefined {
  let fallback: string | undefined;
  for (const raw of results) {
    if (!isRecord(raw)) continue;
    const content = optionalString(raw.raw_content);
    if (!content) continue;
    if (optionalString(raw.url) === targetUrl) return content;
    fallback ??= content;
  }
  return fallback;
}

function isBusinessEnvelope(data: Record<string, unknown>): boolean {
  return data.results === undefined && (data.detail !== undefined || data.error !== undefined);
}

function failedExtractionFailure(
  ctx: NativeFetchParseContext,
  detail: string | undefined,
): NativeFetchResult {
  // 官方：失败的 URL 提取不计费；明确报告 0，避免保留 1/5 预扣。
  const message = detail ? `Tavily 提取失败：${sanitizeDetail(detail, ctx.apiKey)}` : "Tavily 返回空内容";
  const category = detail ? "unknown" : "invalid_response";
  return fetchFailure(
    VENDOR,
    ctx.started,
    { kind: "api", category, status: ctx.status, message, retryable: false },
    ZERO_CREDITS,
  );
}

function parseTavily(data: unknown, ctx: NativeFetchParseContext): NativeFetchResult {
  if (!isRecord(data)) return invalidResponseFailure(VENDOR, ctx, "Tavily 返回格式异常");
  if (isBusinessEnvelope(data)) {
    const failed = tavilyFailure(ctx.status, ctx.headers, JSON.stringify(data), ctx.apiKey, ctx.started);
    return toFetchResult(VENDOR, failed);
  }
  if (!Array.isArray(data.results)) {
    return invalidResponseFailure(VENDOR, ctx, "Tavily 返回格式异常：results 不是数组");
  }
  const content = pickTavilyContent(data.results, ctx.url.toString());
  if (!content) return failedExtractionFailure(ctx, failedResultDetail(data));
  const billing = tavilyBilling(data);
  const clipped = truncateUtf8Info(content, ctx.maxBytes);
  return {
    ok: true,
    text: clipped.text,
    ...truncatedFlag(clipped.truncated),
    ...(billing ? { billing } : {}),
  };
}

export function fetchTavily(options: NativeFetchCallOptions): Promise<NativeFetchResult> {
  return runNativeFetch(options, {
    vendor: VENDOR,
    label: "Tavily",
    endpoint: "https://api.tavily.com/extract",
    buildBody: (url) => ({
      urls: url.toString(),
      extract_depth: "basic",
      format: "markdown",
      include_usage: true,
    }),
    httpFailure: tavilyFailure,
    parse: parseTavily,
  });
}
