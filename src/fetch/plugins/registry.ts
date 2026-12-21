/**
 * 取件 provider 注册表。
 *
 * `candidates` 按注册顺序懒匹配：
 * 1. 指定来源先校验并优先返回；未知 / 禁用 / 不匹配抛 `FetchSourceInvalidError`；
 * 2. `enabled(ctx)` 返回 false 跳过该 provider；`match(url)` 返回 false 跳过；
 * 3. `enabled` / `match` 抛错 → 立即停止，只向上抛出固定脱敏错误，不继续尝试；
 * 4. `available(ctx)` 只服务维护面，不参与匹配。
 */
import type { FetchProvider } from "./types.js";

/** provider 选择失败时的固定脱敏错误文本（不携带插件原始异常）。 */
export class FetchProviderSelectionError extends Error {
  constructor() {
    super("取件插件匹配失败");
  }
}

export type FetchSourceInvalidReason = "unknown" | "disabled" | "no_match";

/** 显式指定的来源未知、禁用或不匹配当前 URL；调用方据此不出站。 */
export class FetchSourceInvalidError extends Error {
  constructor(
    readonly sourceId: string,
    readonly reason: FetchSourceInvalidReason,
  ) {
    super("取件来源无效");
    this.name = "FetchSourceInvalidError";
  }
}

export interface FetchProviderRegistry {
  /** 懒匹配候选：优先项最先，随后是其余按注册顺序命中的 provider。 */
  candidates(url: URL, source?: string): Generator<FetchProvider, void>;
  list(): readonly FetchProvider[];
  /** 校验新增 provider 是否与现有 ID 冲突；不修改注册表。 */
  validate(providers: readonly FetchProvider[]): void;
  /** 运行期增量追加 provider；全部校验通过后才提交。 */
  register(providers: readonly FetchProvider[]): void;
}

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

function excludedReason(provider: FetchProvider, url: URL): FetchSourceInvalidReason | undefined {
  try {
    if (provider.enabled && !provider.enabled({})) return "disabled";
    return provider.match(url) ? undefined : "no_match";
  } catch {
    throw new FetchProviderSelectionError();
  }
}

function resolvePreferred(
  ordered: readonly FetchProvider[],
  source: string,
  url: URL,
): FetchProvider {
  const preferred = ordered.find((provider) => provider.id === source);
  if (!preferred) throw new FetchSourceInvalidError(source, "unknown");
  const reason = excludedReason(preferred, url);
  if (reason) throw new FetchSourceInvalidError(source, reason);
  return preferred;
}

export function createFetchProviderRegistry(
  providers: readonly FetchProvider[],
): FetchProviderRegistry {
  assertNewProviderIds([], providers);
  const ordered: FetchProvider[] = [...providers];

  return {
    *candidates(url, source) {
      if (source !== undefined) yield resolvePreferred(ordered, source, url);
      for (const provider of ordered) {
        if (provider.id !== source && !excludedReason(provider, url)) yield provider;
      }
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
