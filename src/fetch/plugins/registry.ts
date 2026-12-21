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
  /** 校验新增 provider 是否与现有 ID 冲突；不修改注册表。 */
  validate(providers: readonly FetchProvider[]): void;
  /** 运行期增量追加 provider；全部校验通过后才提交。 */
  register(providers: readonly FetchProvider[]): void;
}

/** provider 选择失败时的固定脱敏错误文本（不携带插件原始异常）。 */
export const FETCH_PROVIDER_SELECTION_ERROR_MESSAGE = "取件插件匹配失败";

function assertNewProviderIds(
  existing: readonly FetchProvider[],
  additions: readonly FetchProvider[],
): void {
  const seen = new Set(existing.map((provider) => provider.id));
  for (const provider of additions) {
    if (seen.has(provider.id)) throw new Error(`重复的抓取 provider id: ${provider.id}`);
    seen.add(provider.id);
  }
}

export function createFetchProviderRegistry(
  providers: readonly FetchProvider[],
): FetchProviderRegistry {
  assertNewProviderIds([], providers);
  const ordered: FetchProvider[] = [...providers];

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
    validate(additions: readonly FetchProvider[]): void {
      assertNewProviderIds(ordered, additions);
    },
    register(additions: readonly FetchProvider[]): void {
      assertNewProviderIds(ordered, additions);
      ordered.push(...additions);
    },
  };
}
