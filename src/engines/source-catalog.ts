/**
 * 搜索源目录与类别索引（M-01 / M-02 / M-03 / C-03 / C-04）。
 *
 * 从 EngineProvider 注册表 + 配置上下文生成唯一的生效视图：
 * - 原生类别定义来自 categories.ts；
 * - 搜索源声明的原生能力与自有类别在这里合并、检测冲突；
 * - SearXNG 作为可选聚合源以虚拟源 `searxng` 出现，不抢占已注册自有类别；
 * - 运行期搜索、CLI 查询与展示都消费同一份结构。
 */

import type {
  EngineProvider,
  EngineProviderContext,
  RecallCapability,
  SourceCapability,
} from "./provider.js";
import { allProviders } from "./registry.js";
import {
  NATIVE_CATEGORIES,
  isNativeCategory,
  nativeCategoryDefinition,
  normalizeCategory,
  type NativeCategoryDefinition,
} from "../search/categories.js";
import { isGatewaySource } from "../settings/gateway-sources.js";

export interface ResolvedSourceCapability {
  category: string;
  own: boolean;
  requiresQuery: boolean;
  options: readonly string[];
  multiCategory: boolean;
  /** 归一化后的召回量声明；未声明或非法声明被隔离时缺省。 */
  recall?: RecallCapability;
}

export interface CategoryDefinitionEntry {
  name: string;
  kind: "native" | "owned";
  description?: string;
  requiresQuery: boolean;
  aliases?: readonly string[];
  owner?: string;
  /** 声明/拥有该类别的源标识（不含因冲突被拒绝的声明）。 */
  sources: string[];
}

export interface CategoryConflict {
  category: string;
  sources: string[];
  reason: "native_override" | "duplicate_owner";
  message: string;
}

export interface SourceDescriptor {
  id: string;
  group: string;
  name: string;
  displayName: string;
  kind: "gateway" | "searxng";
  pluginId?: string;
  provider?: EngineProvider;
  account: string;
  aliases: readonly string[];
  capabilities: ResolvedSourceCapability[];
  enabled: boolean;
  available: boolean;
  /** 未参与调度时的原因（disabled / missing_credentials / unavailable / no_runtime）。 */
  skipReason?: string;
  runtimeKind?: "search" | "upstream" | "reverse_image" | "searxng";
  requires?: readonly string[];
  authHint?: string;
  /** 虚拟 SearXNG 聚合源。 */
  isSearxng?: boolean;
  /** 旧配置保留的 SearXNG 具名引擎（id 形如 searxng:<engine>）。 */
  searxngEngine?: string;
}

export interface SourceCatalog {
  sources: SourceDescriptor[];
  byId: Map<string, SourceDescriptor>;
  categories: CategoryDefinitionEntry[];
  categoryByName: Map<string, CategoryDefinitionEntry>;
  conflicts: CategoryConflict[];
  warnings: string[];
}

export interface BuildCatalogOptions {
  /** 配置的以图搜图类别（默认 search_by_image）。 */
  reverseCategory?: string;
  /** SearXNG `/config` 声明的类别；缺省不探测（只用原生类别）。 */
  searxngCategories?: Iterable<string>;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 召回数量归一化：undefined 表示未声明，null 表示声明非法。 */
function normalizeRecallLimit(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const normalized = Math.floor(value);
  return normalized >= 1 ? normalized : null;
}

/** 校验并归一化召回量声明；非法声明只返回警告，由调用方隔离。 */
function normalizeRecallCapability(raw: unknown): { recall?: RecallCapability; warning?: string } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { warning: "recall 声明必须是对象" };
  }
  const declaration = raw as Record<string, unknown>;
  if (declaration.mode === "page" || declaration.mode === "source") {
    return { recall: { mode: declaration.mode } };
  }
  if (declaration.mode !== "count") {
    return { warning: "recall.mode 必须是 count、page 或 source" };
  }
  const defaultLimit = normalizeRecallLimit(declaration.defaultLimit);
  if (defaultLimit === null) return { warning: "recall.defaultLimit 必须是正整数" };
  const maxLimit = normalizeRecallLimit(declaration.maxLimit);
  if (maxLimit === null) return { warning: "recall.maxLimit 必须是正整数" };
  if (declaration.adjustable !== undefined && typeof declaration.adjustable !== "boolean") {
    return { warning: "recall.adjustable 必须是布尔值" };
  }
  const recall: {
    mode: "count";
    defaultLimit?: number;
    maxLimit?: number;
    adjustable?: boolean;
  } = { mode: "count" };
  if (defaultLimit !== undefined) {
    recall.defaultLimit = maxLimit !== undefined ? Math.min(defaultLimit, maxLimit) : defaultLimit;
  }
  if (maxLimit !== undefined) recall.maxLimit = maxLimit;
  if (declaration.adjustable !== undefined) recall.adjustable = declaration.adjustable;
  return { recall };
}

function safeRouting(provider: EngineProvider, ctx: EngineProviderContext): string[] {
  try {
    const value = provider.routing(ctx);
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function safePlanHot(
  provider: EngineProvider,
  category: string,
  ctx: EngineProviderContext,
): { matched: boolean; hot: boolean } {
  const runtime = provider.runtime;
  if (!runtime || runtime.kind !== "search") return { matched: true, hot: false };
  try {
    const plan = runtime.plan(category, ctx);
    if (!plan) return { matched: false, hot: false };
    return { matched: true, hot: plan.hot === true };
  } catch {
    return { matched: false, hot: false };
  }
}

function resolveProviderCapabilities(
  provider: EngineProvider,
  ctx: EngineProviderContext,
): { capabilities: ResolvedSourceCapability[]; warnings: string[] } {
  const raw: SourceCapability[] = [];
  if (typeof provider.capabilities === "function") {
    try {
      const declared = provider.capabilities(ctx);
      if (Array.isArray(declared)) raw.push(...declared);
    } catch (err) {
      return { capabilities: [], warnings: [`provider ${provider.id} capabilities 抛错：${messageOf(err)}`] };
    }
  } else {
    let routing: string[] = [];
    try {
      routing = provider.routing(ctx);
    } catch (err) {
      return { capabilities: [], warnings: [`provider ${provider.id} routing 抛错：${messageOf(err)}`] };
    }
    for (const item of Array.isArray(routing) ? routing : []) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || trimmed === "source") continue;
      if (trimmed.toLowerCase().startsWith("category:")) {
        const name = normalizeCategory(trimmed.slice("category:".length));
        if (!name) continue;
        const plan = safePlanHot(provider, name, ctx);
        if (!plan.matched) continue;
        raw.push({ category: name, own: true, requiresQuery: !plan.hot });
      } else {
        const name = normalizeCategory(trimmed);
        if (!name) continue;
        const plan = safePlanHot(provider, name, ctx);
        raw.push({ category: name, requiresQuery: !plan.hot });
      }
    }
  }

  const seen = new Set<string>();
  const capabilities: ResolvedSourceCapability[] = [];
  const warnings: string[] = [];
  for (const item of raw) {
    if (!item || typeof item.category !== "string") continue;
    const category = normalizeCategory(item.category);
    if (!category || seen.has(category)) continue;
    seen.add(category);
    const nativeDef = nativeCategoryDefinition(category);
    const own = item.own ?? !isNativeCategory(category);
    const recallResult = normalizeRecallCapability(item.recall);
    if (recallResult.warning) {
      warnings.push(
        `provider ${provider.id} 类别 ${category} 的 ${recallResult.warning}，已忽略该召回声明`,
      );
    }
    capabilities.push({
      category,
      own,
      requiresQuery: item.requiresQuery ?? nativeDef?.requiresQuery ?? true,
      options: Array.isArray(item.options) ? item.options : [],
      multiCategory: item.multiCategory === true,
      ...(recallResult.recall ? { recall: recallResult.recall } : {}),
    });
  }
  return { capabilities, warnings };
}

function providerState(
  provider: EngineProvider,
  ctx: EngineProviderContext,
): { enabled: boolean; available: boolean; skipReason?: string; warning?: string } {
  let enabled = true;
  let available = true;
  let warning: string | undefined;
  try {
    enabled = provider.enabled ? provider.enabled(ctx) : true;
  } catch (err) {
    warning = `provider ${provider.id} enabled 抛错：${messageOf(err)}`;
    enabled = false;
  }
  try {
    available = provider.available(ctx);
  } catch (err) {
    warning = warning ?? `provider ${provider.id} available 抛错：${messageOf(err)}`;
    available = false;
  }
  let skipReason: string | undefined;
  if (!enabled) skipReason = "disabled";
  else if (!available) {
    const requires = provider.requiresV2 ?? provider.requires ?? [];
    const hasSecret = requires.some((item) => item.startsWith("secrets.") || item.startsWith("secret:"));
    skipReason = hasSecret ? "missing_credentials" : "unavailable";
  } else if (!provider.runtime) {
    skipReason = "no_runtime";
  }
  return { enabled, available, skipReason, warning };
}

/** 生成生效类别/源目录；纯函数、不缓存，调用方决定刷新边界。 */
export function buildSourceCatalog(
  ctx: EngineProviderContext,
  options: BuildCatalogOptions = {},
): SourceCatalog {
  const warnings: string[] = [];
  const conflicts: CategoryConflict[] = [];
  const sources: SourceDescriptor[] = [];
  const ownedBy = new Map<string, string>();
  const reverseCategory = normalizeCategory(options.reverseCategory ?? "search_by_image");
  const reverseConfig =
    ctx.config && typeof ctx.config === "object" && !Array.isArray(ctx.config)
      ? (((ctx.config as Record<string, unknown>).search as Record<string, unknown> | undefined)?.reverse_image as
          | Record<string, unknown>
          | undefined) ?? {}
      : {};
  const reverseEnabled = reverseConfig.enabled !== false;
  const configuredReverseSources = Array.isArray(reverseConfig.sources)
    ? reverseConfig.sources.filter((item): item is string => typeof item === "string")
    : undefined;

  const providers = allProviders().filter(
    (provider) =>
      provider.group === "gateway.search" ||
      provider.group === "gateway.upstream" ||
      provider.group === "gateway.reverse_image",
  );

  for (const provider of providers) {
    const isReverseImage = provider.group === "gateway.reverse_image";
    const capsResult = isReverseImage && typeof provider.capabilities !== "function"
      ? {
          capabilities: [
            {
              category: reverseCategory,
              own: false,
              requiresQuery: false,
              options: [],
              multiCategory: false,
            },
          ],
          warnings: [],
        }
      : resolveProviderCapabilities(provider, ctx);
    warnings.push(...capsResult.warnings);
    const state = providerState(provider, ctx);
    if (state.warning) warnings.push(state.warning);
    if (isReverseImage) {
      const configured =
        configuredReverseSources === undefined
          ? isGatewaySource(provider.name)
          : configuredReverseSources.includes(provider.name);
      if (!reverseEnabled || !configured) {
        state.enabled = false;
        state.skipReason = "disabled";
      } else if (!state.enabled) {
        state.skipReason = "disabled";
      }
    }

    const accepted: ResolvedSourceCapability[] = [];
    for (const rawCap of capsResult.capabilities) {
      // 纯元数据 provider（无 runtime）保留类别可见性，但不独占自有类别，继续允许 SearXNG 兼容路径。
      const cap =
        provider.group === "gateway.search" && !provider.runtime && rawCap.own
          ? { ...rawCap, own: false }
          : rawCap;
      if (cap.own) {
        if (isNativeCategory(cap.category)) {
          conflicts.push({
            category: cap.category,
            sources: [provider.id],
            reason: "native_override",
            message: `源 ${provider.id} 声明的自有类别 ${cap.category} 与原生类别冲突，已保留原生类别`,
          });
          continue;
        }
        const existingOwner = ownedBy.get(cap.category);
        if (existingOwner && existingOwner !== provider.id) {
          conflicts.push({
            category: cap.category,
            sources: [existingOwner, provider.id],
            reason: "duplicate_owner",
            message: `自有类别 ${cap.category} 已被 ${existingOwner} 占用，拒绝 ${provider.id} 的冲突声明`,
          });
          continue;
        }
        ownedBy.set(cap.category, provider.id);
      }
      accepted.push(cap);
    }

    const descriptor: SourceDescriptor = {
      id: provider.id,
      group: provider.group,
      name: provider.name,
      displayName: provider.displayName,
      kind: provider.kind,
      ...(provider.pluginId ? { pluginId: provider.pluginId } : {}),
      provider,
      account: provider.account ?? provider.id,
      aliases: Array.isArray(provider.aliases) ? [...provider.aliases] : [],
      capabilities: accepted,
      enabled: state.enabled,
      available: state.available,
      ...(state.skipReason ? { skipReason: state.skipReason } : {}),
      ...(provider.runtime ? { runtimeKind: provider.runtime.kind } : {}),
      requires: provider.requiresV2 ?? provider.requires,
      ...(provider.authHint ? { authHint: provider.authHint } : {}),
    };
    sources.push(descriptor);
  }

  // SearXNG 虚拟聚合源：默认兜底；可发现内部类别，但不抢占已注册自有类别。
  const searxngCaps: ResolvedSourceCapability[] = [];
  const seenSearxng = new Set<string>();
  const addSearxngCap = (name: string, own = false): void => {
    const category = normalizeCategory(name);
    if (!category || seenSearxng.has(category)) return;
    seenSearxng.add(category);
    const def = nativeCategoryDefinition(category);
    searxngCaps.push({
      category,
      own,
      requiresQuery: def?.requiresQuery ?? true,
      options: [],
      multiCategory: true,
      recall: { mode: "page" },
    });
  };
  for (const def of NATIVE_CATEGORIES) addSearxngCap(def.name, false);
  addSearxngCap(reverseCategory, false);
  if (options.searxngCategories) {
    const ownedCategories = new Set(ownedBy.keys());
    for (const raw of options.searxngCategories) {
      if (typeof raw !== "string") continue;
      const category = normalizeCategory(raw);
      if (!category) continue;
      if (ownedCategories.has(category)) continue;
      addSearxngCap(category, !isNativeCategory(category));
    }
  }
  const searxngDescriptor: SourceDescriptor = {
    id: "searxng",
    group: "searxng",
    name: "searxng",
    displayName: "SearXNG",
    kind: "searxng",
    account: "searxng",
    aliases: ["searxng"],
    capabilities: searxngCaps,
    enabled: true,
    available: true,
    runtimeKind: "searxng",
    isSearxng: true,
  };
  sources.push(searxngDescriptor);

  // 类别定义：原生 + 被接受的自有类别。
  const categoryMap = new Map<string, CategoryDefinitionEntry>();
  const definitions: CategoryDefinitionEntry[] = [];
  for (const def of NATIVE_CATEGORIES) {
    const entry: CategoryDefinitionEntry = {
      name: def.name,
      kind: "native",
      description: def.description,
      requiresQuery: def.requiresQuery,
      ...(def.aliases ? { aliases: def.aliases } : {}),
      sources: [],
    };
    categoryMap.set(entry.name, entry);
    definitions.push(entry);
  }
  if (!categoryMap.has(reverseCategory)) {
    const entry: CategoryDefinitionEntry = {
      name: reverseCategory,
      kind: "native",
      description: "以图搜图（配置类别）",
      requiresQuery: false,
      sources: [],
    };
    categoryMap.set(reverseCategory, entry);
    definitions.push(entry);
  }
  for (const source of sources) {
    for (const cap of source.capabilities) {
      let entry = categoryMap.get(cap.category);
      if (!entry) {
        entry = {
          name: cap.category,
          kind: cap.own ? "owned" : "native",
          requiresQuery: cap.requiresQuery,
          ...(cap.own ? { owner: source.id } : {}),
          sources: [],
        };
        if (cap.own && ownedBy.has(cap.category)) entry.owner = ownedBy.get(cap.category)!;
        categoryMap.set(entry.name, entry);
        definitions.push(entry);
      }
      if (entry.kind === "owned" && cap.own && !entry.owner) entry.owner = source.id;
      if (!entry.sources.includes(source.id)) entry.sources.push(source.id);
      if (!cap.requiresQuery) entry.requiresQuery = false;
    }
  }

  const byId = new Map(sources.map((source) => [source.id, source]));
  return {
    sources,
    byId,
    categories: definitions,
    categoryByName: categoryMap,
    conflicts,
    warnings,
  };
}

/** 源是否能在一次调用满足全部请求类别（D-03）。 */
export function sourceSupportsCategories(
  source: SourceDescriptor,
  categories: readonly string[],
): boolean {
  if (categories.length === 0) return false;
  const normalized = categories.map(normalizeCategory);
  const matched: ResolvedSourceCapability[] = [];
  for (const category of normalized) {
    const cap = source.capabilities.find((item) => item.category === category);
    if (!cap) return false;
    matched.push(cap);
  }
  if (normalized.length > 1) return matched.every((cap) => cap.multiCategory);
  return matched.length === 1;
}

export type SourceLookupResult =
  | { ok: true; source: SourceDescriptor }
  | { ok: false; reason: "unknown" | "ambiguous"; matches: string[] };

/** 按稳定源标识解析；也接受唯一短名/旧别名（不覆盖完整 id 优先）。 */
export function lookupSource(catalog: SourceCatalog, ref: string): SourceLookupResult {
  const raw = ref.trim();
  if (!raw) return { ok: false, reason: "unknown", matches: [] };
  const exact = catalog.byId.get(raw);
  if (exact) return { ok: true, source: exact };
  const lower = raw.toLowerCase();
  const byName = catalog.sources.filter(
    (source) => source.name.toLowerCase() === lower || source.id.toLowerCase() === lower,
  );
  const matches = byName.length > 0
    ? byName
    : catalog.sources.filter((source) =>
        source.aliases.some((alias) => alias.toLowerCase() === lower),
      );
  if (matches.length === 1) return { ok: true, source: matches[0]! };
  if (matches.length > 1) {
    return { ok: false, reason: "ambiguous", matches: matches.map((source) => source.id) };
  }
  return { ok: false, reason: "unknown", matches: [] };
}

/** 全部原生类别名（含配置的以图搜图类别）。 */
export function allNativeCategoryNames(reverseCategory?: string): string[] {
  const names = NATIVE_CATEGORIES.map((def: NativeCategoryDefinition) => def.name);
  const reverse = normalizeCategory(reverseCategory ?? "search_by_image");
  if (reverse && !names.includes(reverse)) names.push(reverse);
  return names;
}

/**
 * 为迁移保留的旧 SearXNG 引擎名（`searxng:<engine>`）补充虚拟源描述；
 * 只服务该具名引擎，不会自动扩展成其它商业源。
 */
export function withLegacySearxngSources(
  catalog: SourceCatalog,
  refs: Iterable<string>,
): SourceCatalog {
  let added = false;
  for (const ref of refs) {
    if (!ref.startsWith("searxng:") || ref === "searxng:") continue;
    if (catalog.byId.has(ref)) continue;
    const engineName = ref.slice("searxng:".length).trim();
    if (!engineName) continue;
    const descriptor: SourceDescriptor = {
      id: ref,
      group: "searxng",
      name: ref,
      displayName: `SearXNG ${engineName}`,
      kind: "searxng",
      account: "searxng",
      aliases: [],
      capabilities: [
        {
          category: "general",
          own: false,
          requiresQuery: true,
          options: [],
          multiCategory: true,
          recall: { mode: "page" },
        },
      ],
      enabled: true,
      available: true,
      runtimeKind: "searxng",
      isSearxng: true,
      searxngEngine: engineName,
    };
    catalog.sources.push(descriptor);
    catalog.byId.set(descriptor.id, descriptor);
    const general = catalog.categoryByName.get("general");
    if (general && !general.sources.includes(ref)) general.sources.push(ref);
    added = true;
  }
  if (added) catalog.conflicts = [...catalog.conflicts];
  return catalog;
}
