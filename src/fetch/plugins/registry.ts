/**
 * 取件 provider 注册表。
 *
 * `find` 按注册顺序找第一个命中者：
 * 1. `enabled(ctx)` 存在且返回 false → 跳过（走通用抓取）；
 * 2. `match(url)` 返回 false → 跳过；
 * 3. `enabled` / `match` 抛错 → 立即停止，只向上抛出固定脱敏错误，不回退。
 *
 * `available(ctx)` 只服务维护面，不参与 `find`。
 */
import type { FetchProvider, FetchProviderContext } from "./types.js";

export interface FetchProviderRegistry {
  find(url: URL, ctx: FetchProviderContext): FetchProvider | undefined;
  list(): readonly FetchProvider[];
}

/** provider 选择失败时的固定脱敏错误文本（不携带插件原始异常）。 */
export const FETCH_PROVIDER_SELECTION_ERROR_MESSAGE = "取件插件匹配失败";

export function createFetchProviderRegistry(
  providers: readonly FetchProvider[],
): FetchProviderRegistry {
  const seen = new Set<string>();
  for (const provider of providers) {
    if (seen.has(provider.id)) throw new Error(`重复的抓取 provider id: ${provider.id}`);
    seen.add(provider.id);
  }

  const ordered: readonly FetchProvider[] = [...providers];

  return {
    find(url: URL, ctx: FetchProviderContext): FetchProvider | undefined {
      for (const provider of ordered) {
        try {
          if (provider.enabled && !provider.enabled(ctx)) continue;
          if (!provider.match(url)) continue;
        } catch {
          throw new Error(FETCH_PROVIDER_SELECTION_ERROR_MESSAGE);
        }
        return provider;
      }
      return undefined;
    },
    list(): readonly FetchProvider[] {
      return ordered;
    },
  };
}
