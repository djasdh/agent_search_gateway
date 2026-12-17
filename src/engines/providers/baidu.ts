/** 百度识图引擎 provider：中文 / 国内图反查（抓网页，无官方 API）。 */

import type { EngineProvider, EngineProviderContext, SourceCapability } from "../provider.js";
import { asObject, nonEmptyString, numberOr } from "../values.js";
import { searchBaiduReverse } from "../../search/baidu-reverse.js";

const DEFAULT_MAX_BYTES = 5_242_880;
const DEFAULT_MAX_RESULTS = 8;

function reverseConfig(ctx: EngineProviderContext): Record<string, unknown> {
  return asObject(asObject(ctx.config.search).reverse_image);
}

function reverseCategory(ctx: EngineProviderContext): string {
  return nonEmptyString(reverseConfig(ctx).category) ?? "search_by_image";
}

function normalizeLimit(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const normalized = Math.floor(value);
  return normalized >= 1 ? normalized : fallback;
}

function configuredMaxResults(ctx: EngineProviderContext): number {
  return normalizeLimit(asObject(reverseConfig(ctx).baidu).max_results, DEFAULT_MAX_RESULTS);
}

function resolveMaxResults(configured: number, recallLimit: number | undefined): number {
  return Math.min(configured, normalizeLimit(recallLimit, configured));
}

export const baiduProvider: EngineProvider = {
  id: "gateway.reverse_image:baidu",
  group: "gateway.reverse_image",
  name: "baidu",
  kind: "gateway",
  displayName: "百度识图",
  routing: () => ["source"],
  capabilities: (ctx): SourceCapability[] => {
    const maxResults = configuredMaxResults(ctx);
    return [
      {
        category: reverseCategory(ctx),
        own: false,
        requiresQuery: false,
        options: [],
        multiCategory: false,
        recall: { mode: "count", defaultLimit: maxResults, maxLimit: maxResults },
      },
    ];
  },
  available: (ctx) => {
    const reverse = reverseConfig(ctx);
    return asObject(reverse.baidu).enabled !== false;
  },
  runtime: {
    kind: "reverse_image",
    search(input, ctx, options) {
      const reverse = reverseConfig(ctx);
      const baidu = asObject(reverse.baidu);
      const maxResults = resolveMaxResults(configuredMaxResults(ctx), options?.recallLimit);
      return searchBaiduReverse(
        {
          baseUrl: nonEmptyString(baidu.url),
          timeoutMs: numberOr(baidu.timeout_ms, 15_000),
          maxResults,
          maxBytes: numberOr(reverse.local_max_bytes, DEFAULT_MAX_BYTES),
          ...(options?.signal ? { signal: options.signal } : {}),
        },
        input,
        options?.signal,
      );
    },
  },
};
