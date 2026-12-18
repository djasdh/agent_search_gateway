/** 引擎存储适配器共用的小工具（从运行期共享层重新导出）。 */

import { asObject, stringArray } from "../../engines/values.js";

export { stringArray, dig, asObject, nonEmptyString, numberOr } from "../../engines/values.js";
export { isRetiredCommercialSearxngEngine, searxngRoutingEngineNames } from "../../engines/searxng-policy.js";

const ROUTING_ROLE_KEYS = ["resident", "rotating", "fallback", "exclude"] as const;

function routingCategories(
  configPlain: Record<string, unknown>,
): Record<string, unknown> {
  const search = asObject(configPlain.search);
  const routing = asObject(search.routing);
  return asObject(routing.categories);
}

/** `search.routing.categories` 中指定完整源引用（如 `searxng:google` / `web:bing`）被分配的角色列表。 */
export function routingForRef(
  configPlain: Record<string, unknown>,
  ref: string,
): string[] {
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

/** 本地托管 SearXNG 实例（id `searxng`）的具名引擎角色列表。 */
export function routingFor(
  configPlain: Record<string, unknown>,
  name: string,
): string[] {
  return routingForRef(configPlain, `searxng:${name}`);
}
