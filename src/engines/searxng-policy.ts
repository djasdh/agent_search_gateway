import { asObject, stringArray } from "./values.js";

/** 商业适配器退出后，显式引擎、类别路由和管理命令共用同一份名称判定。 */
const retired = new Set(["exaapi", "exa", "tavily", "firecrawl", "zhihu", "zhihu web", "youcom"]);

export function isRetiredCommercialSearxngEngine(name: string): boolean {
  return retired.has(name.trim().toLowerCase().replace(/[-_\s]+/g, " "));
}

export interface SearxngScope {
  engines: Set<string>;
  engineCategories?: Map<string, string[]>;
  /** `/config` 至少返回过一条引擎声明；与 engines 为空区分“全禁用”和“没有探测信息”。 */
  hasEngineList?: boolean;
}

/** 从当前类别策略收集具名引擎，供请求、CLI 和诊断共用。 */
export function searxngRoutingEngineNames(config: Record<string, unknown>): string[] {
  const policies = asObject(asObject(asObject(config.search).routing).categories);
  const names = new Set<string>();
  for (const policy of Object.values(policies)) {
    for (const key of ["resident", "rotating", "fallback", "exclude", "order"]) {
      for (const ref of stringArray(asObject(policy)[key])) {
        if (!ref.startsWith("searxng:")) continue;
        const name = ref.slice("searxng:".length).trim();
        if (name) names.add(name);
      }
    }
  }
  return [...names];
}

function parseRequestedEngines(engines?: string): string[] {
  return engines?.split(",").map((name) => name.trim()).filter(Boolean) ?? [];
}

function hasUsableEnabledEngines(
  config: SearxngScope | undefined,
  enabled: Set<string> | undefined,
): boolean {
  if (!config?.hasEngineList) return true;
  return enabled !== undefined && enabled.size > 0;
}

function restrictRequestedEngines(
  requested: string[],
  enabled: Set<string> | undefined,
): { engines?: string } | undefined {
  if (!enabled || enabled.size === 0) return { engines: requested.join(",") };
  const allowed = requested.filter((name) => enabled.has(name));
  return allowed.length > 0 ? { engines: allowed.join(",") } : undefined;
}

function isAllowedCategoryEngine(
  config: SearxngScope | undefined,
  name: string,
  wanted: Set<string>,
): boolean {
  if (isRetiredCommercialSearxngEngine(name) || name.includes(",")) return false;
  const categories = config?.engineCategories?.get(name);
  return categories?.some((category) => wanted.has(category.toLowerCase())) ?? false;
}

function restrictMixedEngines(
  config: SearxngScope | undefined,
  enabledNames: string[],
  categories?: string,
): { engines?: string } | undefined {
  const wanted = new Set(
    (categories || "general").split(",").map((name) => name.trim().toLowerCase()),
  );
  const allowed = enabledNames.filter((name) => isAllowedCategoryEngine(config, name, wanted));
  return allowed.length ? { engines: allowed.join(",") } : undefined;
}

function enabledNameList(enabled: Set<string> | undefined): string[] {
  return [...(enabled ?? [])];
}

function categoryOnlyScope(categories?: string): { categories?: string } {
  return categories === undefined ? {} : { categories };
}

/**
 * SearXNG 会把 categories 追加到显式 engines，因此显式引擎请求只传 engines；
 * 无显式引擎时原样保留 categories（含大小写）。混合实例继续只放行过滤后的免费名单；
 * 探测结果已给出可用集合时，不把禁用/不可用的显式引擎带入请求。
 */
export function restrictSearxngRequest(
  config: SearxngScope | undefined,
  engines?: string,
  categories?: string,
): { engines?: string; categories?: string } | undefined {
  const requested = parseRequestedEngines(engines);
  if (requested.some(isRetiredCommercialSearxngEngine)) return undefined;
  const enabled = config?.engines;
  if (!hasUsableEnabledEngines(config, enabled)) return undefined;
  if (requested.length > 0) return restrictRequestedEngines(requested, enabled);
  const enabledNames = enabledNameList(enabled);
  if (enabledNames.some(isRetiredCommercialSearxngEngine)) {
    return restrictMixedEngines(config, enabledNames, categories);
  }
  return categoryOnlyScope(categories);
}
