/** SauceNAO 引擎 provider：插画 / 同人图出处反查（需要 api_key）。 */

import type {
  EngineProvider,
  EngineProviderContext,
  SourceCapability,
} from "../provider.js";
import { asObject, dig, nonEmptyString, numberOr } from "../values.js";
import { searchSaucenao } from "../../search/saucenao.js";

const REQUIRES = "secrets.search.reverse_image.saucenao.api_key";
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
  return normalizeLimit(asObject(reverseConfig(ctx).saucenao).max_results, DEFAULT_MAX_RESULTS);
}

function resolveMaxResults(configured: number, recallLimit: number | undefined): number {
  return Math.min(configured, normalizeLimit(recallLimit, configured));
}

function secret(ctx: EngineProviderContext): string {
  const value = dig(ctx.secrets, ["search", "reverse_image", "saucenao", "api_key"]);
  return nonEmptyString(value) ?? "";
}

export const saucenaoProvider: EngineProvider = {
  id: "gateway.reverse_image:saucenao",
  group: "gateway.reverse_image",
  name: "saucenao",
  kind: "gateway",
  displayName: "SauceNAO",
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
  requires: [REQUIRES],
  available: (ctx) => secret(ctx).length > 0,
  runtime: {
    kind: "reverse_image",
    search(input, ctx, options) {
      const reverse = reverseConfig(ctx);
      const saucenao = asObject(reverse.saucenao);
      const maxResults = resolveMaxResults(configuredMaxResults(ctx), options?.recallLimit);
      return searchSaucenao(
        {
          apiKey: secret(ctx),
          baseUrl: nonEmptyString(saucenao.url),
          timeoutMs: numberOr(saucenao.timeout_ms, 15_000),
          maxResults,
          minsim: numberOr(saucenao.minsim, 30),
          ...(options?.signal ? { signal: options.signal } : {}),
        },
        input,
        options?.signal,
      );
    },
  },
};
