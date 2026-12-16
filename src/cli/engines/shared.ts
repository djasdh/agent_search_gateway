/** 引擎存储适配器共用的小工具（从运行期共享层重新导出）。 */

import { asObject, stringArray } from "../../engines/values.js";

export { stringArray, dig, asObject, nonEmptyString, numberOr } from "../../engines/values.js";
export { isRetiredCommercialSearxngEngine } from "../../engines/searxng-policy.js";

const ROUTING_ROLE_KEYS = ["resident", "rotating", "fallback", "exclude"] as const;
const ROUTING_LIST_KEYS = [...ROUTING_ROLE_KEYS, "order"] as const;

function routingCategories(
  configPlain: Record<string, unknown>,
): Record<string, unknown> {
  const search = asObject(configPlain.search);
  const routing = asObject(search.routing);
  return asObject(routing.categories);
}

/** 新类别策略中引用的 SearXNG 引擎名（`searxng:<name>` 去掉前缀，按首次出现去重）。 */
export function searxngRoutingEngineNames(
  configPlain: Record<string, unknown>,
): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const rawPolicy of Object.values(routingCategories(configPlain))) {
    const policy = asObject(rawPolicy);
    for (const key of ROUTING_LIST_KEYS) {
      for (const ref of stringArray(policy[key])) {
        if (!ref.startsWith("searxng:")) continue;
        const name = ref.slice("searxng:".length).trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names;
}

/** `search.routing.categories` 中 `searxng:<name>` 被分配的角色列表。 */
export function routingFor(
  configPlain: Record<string, unknown>,
  name: string,
): string[] {
  const ref = `searxng:${name}`;
  const roles: string[] = [];
  for (const rawPolicy of Object.values(routingCategories(configPlain))) {
    const policy = asObject(rawPolicy);
    for (const key of ROUTING_ROLE_KEYS) {
      if (stringArray(policy[key]).includes(ref) && !roles.includes(key)) {
        roles.push(key);
      }
    }
  }
  return roles;
}
