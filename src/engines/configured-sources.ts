/**
 * 显式配置的搜索源适配器装配。
 *
 * 只从上下文的 `search.sources` 构建实例；每个配置键就是该实例的稳定源 ID。
 * 未配置时返回空列表，不生成默认单例、不探测任何网络。
 */

import type { EngineProvider, EngineProviderContext } from "./provider.js";
import { createNamedSearxngProvider, createSearxngProvider } from "./providers/searxng.js";
import { createMcpProvider } from "./providers/mcp.js";
import type { McpSearchSourceSettings, SearxngSourceSettings } from "../settings/index.js";
import { asObject } from "./values.js";

export interface ProviderDescriptorTraits {
  acceptsUnknownCategory?: boolean;
  requiresPublicImage?: boolean;
  parentId?: string;
}

type NamedFactory = (fullId: string, engine: string) => EngineProvider | undefined;

const traitsByProvider = new WeakMap<EngineProvider, ProviderDescriptorTraits>();
const namedFactoryByProvider = new WeakMap<EngineProvider, NamedFactory>();

export function providerDescriptorTraits(
  provider: EngineProvider,
): ProviderDescriptorTraits | undefined {
  return traitsByProvider.get(provider);
}

function registerNamedFactory(provider: EngineProvider, baseId: string, factory: NamedFactory): void {
  namedFactoryByProvider.set(provider, (fullId, engine) => {
    const child = factory(fullId, engine);
    if (!child) return undefined;
    traitsByProvider.set(child, {
      acceptsUnknownCategory: true,
      requiresPublicImage: true,
      parentId: baseId,
    });
    return child;
  });
}

function createSearxngConfiguredProvider(id: string, settings: SearxngSourceSettings): EngineProvider {
  const provider = createSearxngProvider(id, settings);
  traitsByProvider.set(provider, {
    acceptsUnknownCategory: true,
    requiresPublicImage: true,
  });
  registerNamedFactory(provider, id, (fullId, engine) =>
    createNamedSearxngProvider(provider, fullId, engine),
  );
  return provider;
}

export function buildConfiguredSourceProviders(ctx: EngineProviderContext): EngineProvider[] {
  const sources = asObject(asObject(ctx.config.search).sources);
  const providers: EngineProvider[] = [];
  for (const [id, raw] of Object.entries(sources)) {
    const entry = asObject(raw);
    if (entry.type === "searxng") {
      providers.push(createSearxngConfiguredProvider(id, entry as SearxngSourceSettings));
    } else if (entry.type === "mcp" && entry.adapter_only !== true) {
      providers.push(createMcpProvider(id, entry as McpSearchSourceSettings));
    }
  }
  return providers;
}

export function createNamedConfiguredProvider(
  parent: EngineProvider,
  fullId: string,
  engine: string,
): EngineProvider | undefined {
  return namedFactoryByProvider.get(parent)?.(fullId, engine);
}
