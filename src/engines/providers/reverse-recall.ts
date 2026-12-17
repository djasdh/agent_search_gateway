import type { EngineProviderContext, SourceCapability } from "../provider.js";
import { asObject, nonEmptyString, numberOr } from "../values.js";
import { normalizeRecallCount } from "../../search/recall.js";

export function reverseConfig(ctx: EngineProviderContext): Record<string, unknown> {
  return asObject(asObject(ctx.config.search).reverse_image);
}

/** 同一配置决定目录声明与客户端保护上限，具体配置路径由源提供。 */
export function reverseRecall(readLimit: (config: Record<string, unknown>) => unknown) {
  function maxResults(config: Record<string, unknown>, requested?: number): number {
    const limit = normalizeRecallCount(numberOr(readLimit(config), 8)) ?? 8;
    return Math.min(limit, normalizeRecallCount(requested) ?? limit);
  }
  function capabilities(ctx: EngineProviderContext): SourceCapability[] {
    const config = reverseConfig(ctx);
    const limit = maxResults(config);
    return [{
      category: nonEmptyString(config.category) ?? "search_by_image",
      own: false,
      requiresQuery: false,
      options: [],
      multiCategory: false,
      recall: { mode: "count", defaultLimit: limit, maxLimit: limit },
    }];
  }
  return { capabilities, maxResults };
}
