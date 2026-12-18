/**
 * gateway.yaml 存储适配器：以图搜图源（search.reverse_image.sources）、
 * `gateway.search` 扩展源（路由 / 开关）与 `gateway.upstream` 通用上游（开关）。
 *
 * 引擎元数据（名称 / 可用性 / routing / requires）来自 `src/engines/registry.ts`；
 * 平台能力由外部扩展提供，扩展私有配置走 `extensions.<id>.config`，核心不内置实现。
 */

import { documentToText, setYamlPath } from "../../config/gateway.js";
import { GATEWAY_SOURCES } from "../../../settings/gateway-sources.js";
import { engineProvider } from "../../../engines/registry.js";
import { buildSourceCatalog } from "../../../engines/source-catalog.js";
import type { EngineProviderContext } from "../../../engines/provider.js";
import type { SourceDescriptor } from "../../../engines/source-catalog.js";
import { asObject, stringArray } from "../shared.js";
import type { EngineChange, EngineContext, EngineGroup, EnginePlan, EngineRecord, EngineStore } from "../types.js";

function currentSources(ctx: EngineContext): string[] {
  const reverseImage = asObject(asObject(ctx.configPlain.search).reverse_image);
  // 文件省略 sources 时按 schema 默认值（全部内置源）理解。
  if (!Array.isArray(reverseImage.sources)) return [...GATEWAY_SOURCES];
  return stringArray(reverseImage.sources);
}

function missingProvider(id: string): never {
  throw new Error(`缺少内置引擎 provider：${id}`);
}

function toEngineRecord(
  source: SourceDescriptor,
  provider: NonNullable<SourceDescriptor["provider"]>,
): EngineRecord {
  const { capabilities, pluginId, requires } = source;
  return {
    id: source.id,
    group: provider.group,
    name: source.name,
    kind: source.kind,
    enabled: source.enabled,
    available: source.available,
    routing: capabilities.map(({ category }) => (pluginId ? `category:${category}` : category)),
    capabilities: capabilities.map(({ category, own, requiresQuery }) => ({
      category,
      own,
      requiresQuery,
    })),
    ...(pluginId ? { pluginId } : {}),
    ...(requires?.length ? { requires: [...requires] } : {}),
    ...(provider.account ? { account: provider.account } : {}),
    ...(source.aliases.length ? { aliases: [...source.aliases] } : {}),
  };
}

function applyReverseImageChange(
  next: string[],
  change: EngineChange,
  changed: string[],
): void {
  const index = next.indexOf(change.name);
  if (change.enabled) {
    if (index === -1) {
      next.push(change.name);
      changed.push(`gateway.reverse_image:${change.name}`);
    }
    return;
  }
  if (index !== -1) {
    next.splice(index, 1);
    changed.push(`gateway.reverse_image:${change.name}`);
  }
}

function applyReverseImageChanges(
  changes: readonly EngineChange[],
  ctx: EngineContext,
  changed: string[],
): void {
  const base = currentSources(ctx);
  const next = [...base];
  for (const change of changes) applyReverseImageChange(next, change, changed);

  const same = next.length === base.length && next.every((name, index) => name === base[index]);
  if (!same) setYamlPath(ctx.config.doc, ["search", "reverse_image", "sources"], next);
}

function applyGatewayProviderChange(
  change: EngineChange,
  ctx: EngineContext,
  providerCtx: EngineProviderContext,
  changed: string[],
): void {
  const provider =
    engineProvider(change.group, change.name) ?? missingProvider(`${change.group}:${change.name}`);
  // 扩展插件加载边界已把 enabledPathV2 归一化为内部 enabledPath；内置 provider 直接声明它。
  const enabledPath = provider.enabledPath;
  if (!enabledPath) {
    throw new Error(`引擎 provider 缺少 enabledPath：${provider.id}`);
  }
  const current = provider.enabled?.(providerCtx) ?? true;
  if (current === change.enabled) return;
  setYamlPath(ctx.config.doc, [...enabledPath], change.enabled);
  changed.push(provider.id);
}

export class GatewayStore implements EngineStore {
  readonly id = "gateway.yaml";
  readonly groups: readonly EngineGroup[] = [
    "gateway.reverse_image",
    "gateway.search",
    "gateway.upstream",
  ];

  list(ctx: EngineContext): EngineRecord[] {
    const catalog = buildSourceCatalog({ config: ctx.configPlain, secrets: ctx.secrets });
    const records: EngineRecord[] = [];
    for (const source of catalog.sources) {
      if (!source.provider) continue;
      // 配置的 SearXNG 实例与具名引擎由 SearxngStore 管理，这里不重复产出。
      if (!this.groups.includes(source.provider.group as EngineGroup)) continue;
      records.push(toEngineRecord(source, source.provider));
    }
    return records;
  }

  plan(changes: readonly EngineChange[], ctx: EngineContext): EnginePlan {
    const changed: string[] = [];

    const reverseChanges = changes.filter((change) => change.group === "gateway.reverse_image");
    if (reverseChanges.length > 0) {
      applyReverseImageChanges(reverseChanges, ctx, changed);
    }

    const providerCtx: EngineProviderContext = { config: ctx.configPlain, secrets: ctx.secrets };
    const gatewayChanges = changes.filter(
      (change) => change.group === "gateway.search" || change.group === "gateway.upstream",
    );
    for (const change of gatewayChanges) {
      applyGatewayProviderChange(change, ctx, providerCtx, changed);
    }

    if (changed.length === 0) return { changed: [], writes: [] };

    return {
      changed,
      writes: [{ path: ctx.paths.config, text: documentToText(ctx.config.doc) }],
    };
  }
}
