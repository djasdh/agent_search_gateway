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
  GatewaySearchOptions,
  GatewaySearchPlan,
  GatewaySearchResult,
  RecallCapability,
  SourceCapability,
} from "../provider.js";
import { asObject, dig, nonEmptyString, numberOr } from "../values.js";
import { resolveSecretValue } from "../../settings/secret-ref.js";
import { secretEnvNameForPath } from "../../settings/secrets.js";
import { parseCategories } from "../../search/categories.js";
import { resolveSourceRecall } from "../../search/recall.js";

const DEFAULT_TIMEOUT_MS = 15_000;

function configuredLimit(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

function countRecall(limit: number): RecallCapability {
  return { mode: "count", defaultLimit: limit, maxLimit: limit };
}

function secretFor(ctx: EngineProviderContext, source: string): string {
  const value = dig(ctx.secrets, ["search", source, "api_key"]);
  const resolved = resolveSecretValue(nonEmptyString(value) ?? "").trim();
  if (resolved.length > 0) return resolved;
  const envName = secretEnvNameForPath(["search", source, "api_key"]);
  return envName === undefined ? "" : (process.env[envName] ?? "").trim();
}

function configFor(ctx: EngineProviderContext, source: string): Record<string, unknown> {
  return asObject(asObject(ctx.config.search)[source]);
}

function supportedPlan(
  providerId: string,
  supported: readonly string[],
  categories: string | undefined,
): GatewaySearchPlan | undefined {
  if (!categories) return undefined;
  const parsed = parseCategories(categories, [providerId]);
  if (parsed.normalized.length === 0) return undefined;
  if (parsed.sourceFilters.length > 0 && (parsed.sourceFilters.length > 1 || parsed.sourceFilters[0] !== providerId)) {
    return undefined;
  }
  // 原生组件一次调用只接受一个互斥模式（general/news/finance）。
  if (parsed.normalized.length !== 1) return undefined;
  const category = parsed.normalized[0]!;
  return supported.includes(category) ? { hot: false } : undefined;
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
}): EngineProvider {
  const categoryNames = options.categories.map((cap) => cap.category);
  const recallFor = (ctx: EngineProviderContext): RecallCapability =>
    countRecall(configuredLimit(options.limit(ctx)));
  return {
    id: options.id,
    group: "gateway.search",
    name: options.name,
    kind: "gateway",
    displayName: options.displayName,
    account: options.account ?? options.source,
    aliases: options.aliases,
    routing: () => [...categoryNames],
    capabilities: (ctx) => {
      const recall = recallFor(ctx);
      return options.categories.map((cap) => ({ ...cap, recall: { ...recall } }));
    },
    requires: [`secrets.search.${options.secretKey}.api_key`],
    available: (ctx) => secretFor(ctx, options.secretKey).length > 0,
    enabled: options.enabled,
    enabledPath: options.enabledPath,
    timeoutMs: options.timeoutMs,
    authHint: `在 secrets.yaml 配置 search.${options.secretKey}.api_key，或设置对应环境变量。`,
    runtime: {
      kind: "search",
      plan: (categories) => supportedPlan(options.id, categoryNames, categories),
      search(query: string, searchOptions: GatewaySearchOptions, ctx): Promise<GatewaySearchResult> {
        const apiKey = secretFor(ctx, options.secretKey);
        const category = searchOptions.category ?? categoryNames[0] ?? "general";
        const configured = configuredLimit(options.limit(ctx));
        const recall = countRecall(configured);
        const limit =
          resolveSourceRecall(
            recall,
            searchOptions.recallLimit ?? searchOptions.limit,
            configured,
          ) ?? configured;
        const timeoutMs = Math.max(
          1,
          Math.floor(searchOptions.timeoutMs ?? options.timeoutMs(ctx) ?? DEFAULT_TIMEOUT_MS),
        );
        const signal = searchOptions.signal ?? new AbortController().signal;
        return nativeSearch(options.source, query, {
          category,
          limit,
          apiKey,
          signal,
          ...(searchOptions.language ? { language: searchOptions.language } : {}),
          ...(searchOptions.safeSearch ? { safeSearch: searchOptions.safeSearch } : {}),
          timeoutMs,
        });
      },
    },
  };
}

const GENERAL_NEWS_CAPS: readonly SourceCapability[] = [
  { category: "general", requiresQuery: true, options: ["language", "safeSearch", "limit"] },
  { category: "news", requiresQuery: true, options: ["language", "safeSearch", "limit"] },
  { category: "finance", requiresQuery: true, options: ["language", "safeSearch", "limit"] },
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
  limit: (ctx) => numberOr(configFor(ctx, "tavily").limit, 10),
  timeoutMs: (ctx) => numberOr(configFor(ctx, "tavily").timeout_ms, DEFAULT_TIMEOUT_MS),
});

const FIRECRAWL_CAPS: readonly SourceCapability[] = [
  { category: "general", requiresQuery: true, options: ["language", "safeSearch", "limit"] },
  { category: "news", requiresQuery: true, options: ["language", "safeSearch", "limit"] },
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
  { category: "general", requiresQuery: true, options: ["language", "limit"] },
];

function zhihuConfig(ctx: EngineProviderContext): Record<string, unknown> {
  return configFor(ctx, "zhihu");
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
});

/** 原生 provider 清单（注册表与测试共用唯一来源）。 */
export const NATIVE_SEARCH_PROVIDERS: readonly EngineProvider[] = [
  exaProvider,
  tavilyProvider,
  firecrawlProvider,
  zhihuProvider,
  zhihuWebProvider,
];
