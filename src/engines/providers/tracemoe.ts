/** trace.moe 引擎 provider：动画截图出处反查（免 key）。 */

import type { EngineProvider, EngineProviderContext, SourceCapability } from "../provider.js";
import { asObject, nonEmptyString, numberOr } from "../values.js";
import { searchTraceMoe, searchTraceMoeUpload } from "../../search/reverse-image.js";

const DEFAULT_URL = "https://api.trace.moe";
const DEFAULT_TIMEOUT_MS = 15_000;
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
  return normalizeLimit(reverseConfig(ctx).tracemoe_max_results, DEFAULT_MAX_RESULTS);
}

function resolveMaxResults(configured: number, recallLimit: number | undefined): number {
  return Math.min(configured, normalizeLimit(recallLimit, configured));
}

export const tracemoeProvider: EngineProvider = {
  id: "gateway.reverse_image:tracemoe",
  group: "gateway.reverse_image",
  name: "tracemoe",
  kind: "gateway",
  displayName: "trace.moe",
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
  available: () => true,
  runtime: {
    kind: "reverse_image",
    search(input, ctx, options) {
      const reverse = reverseConfig(ctx);
      const baseUrl = nonEmptyString(reverse.tracemoe_url) ?? DEFAULT_URL;
      const timeoutMs = numberOr(reverse.tracemoe_timeout_ms, DEFAULT_TIMEOUT_MS);
      const maxResults = resolveMaxResults(configuredMaxResults(ctx), options?.recallLimit);

      return input.kind === "bytes"
        ? searchTraceMoeUpload(
            baseUrl,
            timeoutMs,
            input.bytes,
            input.filename,
            input.mime,
            maxResults,
            options?.signal,
          )
        : searchTraceMoe(baseUrl, timeoutMs, input.url, maxResults, options?.signal);
    },
  },
};
