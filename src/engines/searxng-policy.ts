/** 商业适配器退出后，显式引擎、类别路由和管理命令共用同一份名称判定。 */
const retired = new Set(["exaapi", "exa", "tavily", "firecrawl", "zhihu", "zhihu web", "youcom"]);

export function isRetiredCommercialSearxngEngine(name: string): boolean {
  return retired.has(name.trim().toLowerCase().replace(/[-_\s]+/g, " "));
}
