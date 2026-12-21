/**
 * Exa / Tavily / Firecrawl / 知乎（站内 + 全网）原生组件 provider。
 *
 * 这里只负责网关侧元数据、配置/凭据、能力声明、路由与参数适配；
 * 官方协议请求与响应解析在 `src/engines/native-clients.ts`。
 */

import { nativeSearch, type NativeSearchSource } from "../native-clients.js";
import type {
  EngineProvider,
  EngineProviderContext,
  SourceCapability,
} from "../provider.js";
import { asObject, nonEmptyString, numberOr } from "../values.js";
import { nativeApiKey } from "../../sources/credentials.js";
import { TAVILY_MAX_RESULTS } from "../native/tavily.js";
import { clampLimit } from "../native/shared.js";

const DEFAULT_TIMEOUT_MS = 15_000;

function secretFor(ctx: EngineProviderContext, source: string): string {
  return nativeApiKey(ctx.secrets, source);
}

function configFor(ctx: EngineProviderContext, source: string): Record<string, unknown> {
  return asObject(asObject(ctx.config.search)[source]);
}

function makeNativeProvider(options: {
  source: NativeSearchSource;
  id: string;
  name: string;
  displayName: string;
  secretKey: string;
  aliases: readonly string[];
  categories: readonly SourceCapability[];
  account?: string;
  enabledPath: readonly string[];
  enabled: (ctx: EngineProviderContext) => boolean;
  limit: (ctx: EngineProviderContext) => number;
  timeoutMs: (ctx: EngineProviderContext) => number;
  freeQuotaOnly?: (ctx: EngineProviderContext) => boolean;
}): EngineProvider {
  return {
    id: options.id,
    group: "gateway.search",
    name: options.name,
    kind: "gateway",
    displayName: options.displayName,
    account: options.account ?? options.source,
    aliases: options.aliases,
    capabilities: (ctx) => {
      const limit = options.limit(ctx);
      return options.categories.map((cap) => ({
        ...cap, recall: { mode: "count", defaultLimit: limit, maxLimit: limit },
      }));
    },
    requires: [`secrets.search.${options.secretKey}.api_key`],
    available: (ctx) => secretFor(ctx, options.secretKey).length > 0,
    enabled: options.enabled,
    enabledPath: options.enabledPath,
    timeoutMs: options.timeoutMs,
    authHint: `在 secrets.yaml 配置 search.${options.secretKey}.api_key，或设置对应环境变量。`,
    runtime: {
      kind: "search",
      search(query, searchOptions, ctx) {
        const apiKey = secretFor(ctx, options.secretKey);
        const maxLimit = options.limit(ctx);
        const request = asObject(ctx.config.request);
        const freeQuotaOnly = options.freeQuotaOnly?.(ctx) === true && options.enabled(ctx);
        return nativeSearch(options.source, query, {
          category: searchOptions.categories[0],
          limit: clampLimit(searchOptions.recallLimit ?? maxLimit, 1, maxLimit),
          apiKey,
          signal: searchOptions.signal,
          language: nonEmptyString(request.language),
          safeSearch: nonEmptyString(request.safeSearch),
          timeoutMs: options.timeoutMs(ctx),
          ...(freeQuotaOnly ? { freeQuotaOnly: true } : {}),
        });
      },
    },
  };
}

const GENERAL_NEWS_CAPS: readonly SourceCapability[] = [
  { category: "general", requiresQuery: true },
  { category: "news", requiresQuery: true },
  { category: "finance", requiresQuery: true },
];

export const exaProvider: EngineProvider = makeNativeProvider({
  source: "exa",
  id: "gateway.search:exa",
  name: "exa",
  displayName: "Exa",
  secretKey: "exa",
  aliases: ["exaapi", "exa"],
  categories: GENERAL_NEWS_CAPS,
  enabledPath: ["search", "exa", "enabled"],
  enabled: (ctx) => configFor(ctx, "exa").enabled === true,
  limit: (ctx) => numberOr(configFor(ctx, "exa").limit, 10),
  timeoutMs: (ctx) => numberOr(configFor(ctx, "exa").timeout_ms, DEFAULT_TIMEOUT_MS),
});

export const tavilyProvider: EngineProvider = makeNativeProvider({
  source: "tavily",
  id: "gateway.search:tavily",
  name: "tavily",
  displayName: "Tavily",
  secretKey: "tavily",
  aliases: ["tavily"],
  categories: GENERAL_NEWS_CAPS,
  enabledPath: ["search", "tavily", "enabled"],
  enabled: (ctx) => configFor(ctx, "tavily").enabled === true,
  limit: (ctx) => Math.min(numberOr(configFor(ctx, "tavily").limit, 10), TAVILY_MAX_RESULTS),
  timeoutMs: (ctx) => numberOr(configFor(ctx, "tavily").timeout_ms, DEFAULT_TIMEOUT_MS),
});

const FIRECRAWL_CAPS: readonly SourceCapability[] = [
  { category: "general", requiresQuery: true },
  { category: "news", requiresQuery: true },
];

export const firecrawlProvider: EngineProvider = makeNativeProvider({
  source: "firecrawl",
  id: "gateway.search:firecrawl",
  name: "firecrawl",
  displayName: "Firecrawl",
  secretKey: "firecrawl",
  aliases: ["firecrawl"],
  categories: FIRECRAWL_CAPS,
  enabledPath: ["search", "firecrawl", "enabled"],
  enabled: (ctx) => configFor(ctx, "firecrawl").enabled === true,
  limit: (ctx) => numberOr(configFor(ctx, "firecrawl").limit, 10),
  timeoutMs: (ctx) => numberOr(configFor(ctx, "firecrawl").timeout_ms, DEFAULT_TIMEOUT_MS),
});

const ZHIHU_CAPS: readonly SourceCapability[] = [
  { category: "general", requiresQuery: true },
];

function zhihuConfig(ctx: EngineProviderContext): Record<string, unknown> {
  return configFor(ctx, "zhihu");
}

function zhihuFreeQuotaOnly(ctx: EngineProviderContext): boolean {
  return typeof asObject(zhihuConfig(ctx).quota).limit !== "number";
}

export const zhihuProvider: EngineProvider = makeNativeProvider({
  source: "zhihu",
  id: "gateway.search:zhihu",
  name: "zhihu",
  displayName: "知乎站内",
  secretKey: "zhihu",
  aliases: ["zhihu"],
  categories: ZHIHU_CAPS,
  account: "zhihu",
  enabledPath: ["search", "zhihu", "site", "enabled"],
  enabled: (ctx) => asObject(zhihuConfig(ctx).site).enabled === true,
  limit: (ctx) => numberOr(asObject(zhihuConfig(ctx).site).limit, 10),
  timeoutMs: (ctx) => numberOr(zhihuConfig(ctx).timeout_ms, DEFAULT_TIMEOUT_MS),
  freeQuotaOnly: zhihuFreeQuotaOnly,
});

export const zhihuWebProvider: EngineProvider = makeNativeProvider({
  source: "zhihu-web",
  id: "gateway.search:zhihu_web",
  name: "zhihu_web",
  displayName: "知乎全网",
  secretKey: "zhihu",
  aliases: ["zhihu web", "zhihu_web", "zhihu-web"],
  categories: ZHIHU_CAPS,
  account: "zhihu",
  enabledPath: ["search", "zhihu", "web", "enabled"],
  enabled: (ctx) => asObject(zhihuConfig(ctx).web).enabled === true,
  limit: (ctx) => numberOr(asObject(zhihuConfig(ctx).web).limit, 20),
  timeoutMs: (ctx) => numberOr(zhihuConfig(ctx).timeout_ms, DEFAULT_TIMEOUT_MS),
  freeQuotaOnly: zhihuFreeQuotaOnly,
});

/** 原生 provider 清单（注册表与测试共用唯一来源）。 */
export const NATIVE_SEARCH_PROVIDERS: readonly EngineProvider[] = [
  exaProvider,
  tavilyProvider,
  firecrawlProvider,
  zhihuProvider,
  zhihuWebProvider,
];
