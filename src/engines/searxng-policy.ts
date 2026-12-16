/** 商业适配器退出后，显式引擎、类别路由和管理命令共用同一份名称判定。 */
const retired = new Set(["exaapi", "exa", "tavily", "firecrawl", "zhihu", "zhihu web", "youcom"]);

export function isRetiredCommercialSearxngEngine(name: string): boolean {
  return retired.has(name.trim().toLowerCase().replace(/[-_\s]+/g, " "));
}

export interface SearxngScope {
  engines: Set<string>;
  engineCategories?: Map<string, string[]>;
}

/** SearXNG 会把 categories 追加到显式 engines。混合实例必须只传过滤后的名单。 */
export function restrictSearxngRequest(
  config: SearxngScope | undefined,
  engines?: string,
  categories?: string,
): { engines?: string; categories?: string } | undefined {
  const requested = engines?.split(",").map((name) => name.trim()).filter(Boolean) ?? [];
  if (requested.some(isRetiredCommercialSearxngEngine)) return undefined;
  const enabled = [...(config?.engines ?? [])];
  if (!enabled.some(isRetiredCommercialSearxngEngine)) return { engines, categories };
  const wanted = new Set((categories || "general").split(",").map((name) => name.trim().toLowerCase()));
  const allowed = enabled.filter((name) => {
    if (isRetiredCommercialSearxngEngine(name) || name.includes(",")) return false;
    if (requested.length) return requested.includes(name);
    return config?.engineCategories?.get(name)?.some((category) => wanted.has(category.toLowerCase()));
  });
  return allowed.length ? { engines: allowed.join(",") } : undefined;
}
