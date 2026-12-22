/** Firecrawl v2 原生抓取：POST https://api.firecrawl.dev/v2/scrape（单 URL、markdown）。 */

import { isRecord, optionalString, sanitizeDetail } from "../../engines/native/shared.js";
import {
  firecrawlFailure,
  parseFirecrawlErrorText,
} from "../../engines/native/firecrawl.js";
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

const VENDOR = "firecrawl" as const;

function metadataOf(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const payload = isRecord(data.data) ? data.data : undefined;
  return isRecord(payload?.metadata) ? payload.metadata : undefined;
}

function targetStatusOf(data: Record<string, unknown>): number | undefined {
  const status = metadataOf(data)?.statusCode;
  if (typeof status !== "number" || !Number.isInteger(status)) return undefined;
  return status >= 100 && status <= 599 ? status : undefined;
}

function isCleanStatus(status: number): boolean {
  return (status >= 200 && status <= 299) || status === 304;
}

function targetStatusFailure(
  data: Record<string, unknown>,
  ctx: NativeFetchParseContext,
): NativeFetchResult | undefined {
  const status = targetStatusOf(data);
  if (status === undefined || isCleanStatus(status)) return undefined;
  const detail = optionalString(metadataOf(data)?.error);
  const suffix = detail ? `：${sanitizeDetail(detail, ctx.apiKey)}` : "";
  return fetchFailure(VENDOR, ctx.started, {
    kind: "api",
    category: "unknown",
    status,
    message: `Firecrawl 目标页面返回 HTTP ${status}${suffix}`,
    retryable: status >= 500 || status === 429,
  });
}

function parseFirecrawl(data: unknown, ctx: NativeFetchParseContext): NativeFetchResult {
  if (!isRecord(data)) return invalidResponseFailure(VENDOR, ctx, "Firecrawl 返回格式异常");
  if (data.success === false) {
    const info = parseFirecrawlErrorText(JSON.stringify(data));
    const failed = firecrawlFailure(ctx.status, ctx.headers, info, ctx.apiKey, ctx.started);
    return toFetchResult(VENDOR, failed);
  }
  const payload = isRecord(data.data) ? data.data : undefined;
  if (!payload) return invalidResponseFailure(VENDOR, ctx, "Firecrawl 返回格式异常：data 不是对象");
  const targetError = targetStatusFailure(data, ctx);
  if (targetError) return targetError;
  const markdown = optionalString(payload.markdown);
  if (!markdown) {
    return fetchFailure(VENDOR, ctx.started, {
      kind: "api",
      category: "invalid_response",
      status: ctx.status,
      message: "Firecrawl 返回空内容",
      retryable: false,
    });
  }
  const clipped = truncateUtf8Info(markdown, ctx.maxBytes);
  return {
    ok: true,
    text: clipped.text,
    ...truncatedFlag(clipped.truncated),
  };
}

export function fetchFirecrawl(options: NativeFetchCallOptions): Promise<NativeFetchResult> {
  return runNativeFetch(options, {
    vendor: VENDOR,
    label: "Firecrawl",
    endpoint: "https://api.firecrawl.dev/v2/scrape",
    buildBody: (url) => ({ url: url.toString(), formats: ["markdown"] }),
    httpFailure: (status, headers, text, apiKey, started) =>
      firecrawlFailure(status, headers, parseFirecrawlErrorText(text), apiKey, started),
    parse: parseFirecrawl,
  });
}
