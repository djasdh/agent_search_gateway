/**
 * 网关原生商业搜索源客户端入口。
 *
 * 直接访问各服务官方 HTTP 接口，把原生参数与响应转换为 GatewaySearchResult；
 * 不读取环境变量/密钥文件、不依赖 SearXNG、不记录密钥与查询正文。
 */

import type { GatewaySearchResult } from "./provider.js";
import { searchExa } from "./native/exa.js";
import { searchFirecrawl } from "./native/firecrawl.js";
import { searchTavily } from "./native/tavily.js";
import { searchZhihu } from "./native/zhihu.js";
import {
  NATIVE_SOURCE_CATEGORIES,
  NATIVE_SOURCE_LABELS,
  failure,
  resolveTimeoutMs,
  type NativeSearchOptions,
  type NativeSearchSource,
} from "./native/shared.js";

export { DEFAULT_NATIVE_TIMEOUT_MS, NATIVE_SOURCE_CATEGORIES } from "./native/shared.js";

export type {
  NativeSearchCategory,
  NativeSearchError,
  NativeSearchFailure,
  NativeSearchOptions,
  NativeSearchResult,
  NativeSearchSource,
  NativeSearchSuccess,
} from "./native/shared.js";

function hasNativeSource(source: string): source is NativeSearchSource {
  return Object.prototype.hasOwnProperty.call(NATIVE_SOURCE_CATEGORIES, source);
}

function invalidFailure(
  source: NativeSearchSource,
  started: number,
  message: string,
): GatewaySearchResult {
  return failure(source, started, {
    kind: "invalid",
    message,
    retryable: false,
  });
}

function missingInputFailure(
  source: NativeSearchSource,
  label: string,
  query: string,
  options: NativeSearchOptions,
  started: number,
): GatewaySearchResult | undefined {
  if (typeof query !== "string" || query.trim().length === 0) {
    return invalidFailure(source, started, "搜索关键词不能为空");
  }
  if (!options || typeof options !== "object") {
    return invalidFailure(source, started, "缺少搜索参数");
  }
  if (typeof options.apiKey !== "string" || options.apiKey.trim().length === 0) {
    return failure(source, started, {
      kind: "auth",
      category: "authentication",
      message: `${label} 缺少 API Key`,
      retryable: false,
    });
  }
  return undefined;
}

type CategoryResult =
  | { category: string }
  | { failure: GatewaySearchResult };

function normalizedCategory(
  source: NativeSearchSource,
  label: string,
  options: NativeSearchOptions,
  started: number,
): CategoryResult {
  const category = typeof options.category === "string" ? options.category.trim().toLowerCase() : "";
  if (category.length === 0) {
    return { failure: invalidFailure(source, started, "缺少搜索类别") };
  }
  const supported: readonly string[] = NATIVE_SOURCE_CATEGORIES[source];
  if (!supported.includes(category)) {
    return {
      failure: invalidFailure(
        source,
        started,
        `${label} 不支持类别 "${String(options.category)}"`,
      ),
    };
  }
  return { category };
}

function limitFailure(
  source: NativeSearchSource,
  options: NativeSearchOptions,
  started: number,
): GatewaySearchResult | undefined {
  if (
    typeof options.limit !== "number" ||
    !Number.isFinite(options.limit) ||
    options.limit < 1
  ) {
    return invalidFailure(source, started, "limit 必须为大于等于 1 的有限数字");
  }
  return undefined;
}

async function dispatchNativeSearch(
  source: NativeSearchSource,
  query: string,
  options: NativeSearchOptions,
  timeoutMs: number,
  started: number,
): Promise<GatewaySearchResult> {
  switch (source) {
    case "exa":
      return await searchExa(query, options, timeoutMs, started);
    case "tavily":
      return await searchTavily(query, options, timeoutMs, started);
    case "firecrawl":
      return await searchFirecrawl(query, options, timeoutMs, started);
    case "zhihu":
    case "zhihu-web":
      return await searchZhihu(source, query, options, timeoutMs, started);
  }
}

/**
 * 调用单个原生搜索源。
 *
 * - 仅接受各源官方支持的原生类别（general/news/finance 按源实际能力）；
 * - 失败统一返回 GatewaySearchResult 的 ok:false，并在 error 上携带可选的
 *   status/retryAfterMs/upstreamCode/retryable/quotaExhausted 字段；
 * - 调用方取消、内部超时和上游限流均不抛出裸异常。
 */
export async function nativeSearch(
  source: NativeSearchSource,
  query: string,
  options: NativeSearchOptions,
): Promise<GatewaySearchResult> {
  const started = Date.now();
  const rawSource = source as string;
  if (!hasNativeSource(rawSource)) {
    return failure(source, started, {
      kind: "invalid",
      message: `未知原生搜索源：${String(source)}`,
      retryable: false,
    });
  }

  const label = NATIVE_SOURCE_LABELS[rawSource];
  const missing = missingInputFailure(rawSource, label, query, options, started);
  if (missing) return missing;

  const categoryResult = normalizedCategory(rawSource, label, options, started);
  if ("failure" in categoryResult) return categoryResult.failure;

  const limitError = limitFailure(rawSource, options, started);
  if (limitError) return limitError;

  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const normalizedOptions: NativeSearchOptions = {
    ...options,
    category: categoryResult.category,
  };
  return await dispatchNativeSearch(rawSource, query, normalizedOptions, timeoutMs, started);
}
