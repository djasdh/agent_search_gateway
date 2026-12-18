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
import { asObject, nonEmptyString } from "./values.js";
import { searxngRoutingEngineNames } from "./searxng-policy.js";
import { normalizeRecallCount } from "../search/recall.js";
import {
  NATIVE_CATEGORIES,
  isNativeCategory,
  nativeCategoryDefinition,
  normalizeCategory,
} from "../search/categories.js";
import { isGatewaySource } from "../settings/gateway-sources.js";

export interface ResolvedSourceCapability {
  category: string;
  description?: string;
  examples?: readonly string[];
  own: boolean;
  requiresQuery: boolean;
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
  requires?: readonly string[];
  authHint?: string;
  /** 虚拟 SearXNG 聚合源。 */
  isSearxng?: boolean;
  /** 类别策略指定的 SearXNG 引擎（id 形如 searxng:<engine>）。 */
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
  return typeof value === "number" ? normalizeRecallCount(value) ?? null : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildCountRecall(
  adjustable: boolean | undefined,
  defaultLimit: number | undefined,
  maxLimit: number | undefined,
): RecallCapability {
  const recall: RecallCapability = { mode: "count" };
  if (defaultLimit !== undefined) {
    recall.defaultLimit = maxLimit !== undefined ? Math.min(defaultLimit, maxLimit) : defaultLimit;
  }
  if (maxLimit !== undefined) recall.maxLimit = maxLimit;
  if (adjustable !== undefined) recall.adjustable = adjustable;
  return recall;
}

function normalizeCountRecall(declaration: Record<string, unknown>): { recall?: RecallCapability; warning?: string } {
  const defaultLimit = normalizeRecallLimit(declaration.defaultLimit);
  if (defaultLimit === null) return { warning: "recall.defaultLimit 必须是正整数" };
  const maxLimit = normalizeRecallLimit(declaration.maxLimit);
  if (maxLimit === null) return { warning: "recall.maxLimit 必须是正整数" };
  const adjustable = declaration.adjustable;
  if (adjustable !== undefined && typeof adjustable !== "boolean") {
    return { warning: "recall.adjustable 必须是布尔值" };
  }
  return { recall: buildCountRecall(adjustable, defaultLimit, maxLimit) };
}

/** 校验并归一化召回量声明；非法声明只返回警告，由调用方隔离。 */
function normalizeRecallCapability(raw: unknown): { recall?: RecallCapability; warning?: string } {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return { warning: "recall 声明必须是对象" };
  if (raw.mode === "page" || raw.mode === "source") {
    return { recall: { mode: raw.mode } };
  }
  if (raw.mode !== "count") {
    return { warning: "recall.mode 必须是 count、page 或 source" };
  }
  return normalizeCountRecall(raw);
}

function optionalCapabilityFields(
  item: SourceCapability,
  recall: RecallCapability | undefined,
): Partial<Pick<ResolvedSourceCapability, "description" | "examples" | "recall">> {
  const fields: Partial<Pick<ResolvedSourceCapability, "description" | "examples" | "recall">> = {};
  if (typeof item.description === "string") fields.description = item.description;
  if (Array.isArray(item.examples) && item.examples.every((value) => typeof value === "string")) {
    fields.examples = [...item.examples];
  }
  if (recall) fields.recall = recall;
  return fields;
}

function createDeclaredCapability(
  item: SourceCapability,
  category: string,
  reverseCategory: string,
  recall: RecallCapability | undefined,
): ResolvedSourceCapability {
  const nativeDef = nativeCategoryDefinition(category);
  const isReverseCategory = category === reverseCategory;
  return {
    category,
    own: item.own ?? !(isNativeCategory(category) || isReverseCategory),
    requiresQuery: item.requiresQuery ?? nativeDef?.requiresQuery ?? !isReverseCategory,
    multiCategory: item.multiCategory === true,
    ...optionalCapabilityFields(item, recall),
  };
}

function resolveDeclaredCapability(
  item: SourceCapability,
  providerId: string,
  reverseCategory: string,
  capabilities: Map<string, ResolvedSourceCapability>,
  warnings: string[],
): void {
  if (!item || typeof item.category !== "string") return;
  const category = normalizeCategory(item.category);
  if (!category || capabilities.has(category)) return;
  const recallResult = normalizeRecallCapability(item.recall);
  if (recallResult.warning) {
    warnings.push(`provider ${providerId} 类别 ${category} 的 ${recallResult.warning}，已忽略该召回声明`);
  }
  capabilities.set(category, createDeclaredCapability(item, category, reverseCategory, recallResult.recall));
}

function resolveProviderCapabilities(
  provider: EngineProvider,
  ctx: EngineProviderContext,
  reverseCategory: string,
): { capabilities: ResolvedSourceCapability[]; warnings: string[] } {
  if (typeof provider.capabilities !== "function") {
    return { capabilities: [], warnings: [`provider ${provider.id} 缺少 capabilities 声明`] };
  }
  let declared: readonly SourceCapability[];
  try {
    const value = provider.capabilities(ctx);
    if (!Array.isArray(value)) {
      return {
        capabilities: [],
        warnings: [`provider ${provider.id} capabilities 返回值必须是数组`],
      };
    }
    declared = value;
  } catch (err) {
    return { capabilities: [], warnings: [`provider ${provider.id} capabilities 抛错：${messageOf(err)}`] };
  }
  const capabilities = new Map<string, ResolvedSourceCapability>();
  const warnings: string[] = [];
  for (const item of declared) {
    resolveDeclaredCapability(item, provider.id, reverseCategory, capabilities, warnings);
  }
  return { capabilities: [...capabilities.values()], warnings };
}

interface ProviderState {
  enabled: boolean;
  available: boolean;
  skipReason?: string;
  warning?: string;
}

function resolveSkipReason(
  provider: EngineProvider,
  enabled: boolean,
  available: boolean,
): string | undefined {
  if (!enabled) return "disabled";
  if (!available) {
    const requiresSecret = (provider.requires ?? []).some(
      (item) => item.startsWith("secrets.") || item.startsWith("secret:"),
    );
    return requiresSecret ? "missing_credentials" : "unavailable";
  }
  if (!provider.runtime) return "no_runtime";
  return undefined;
}

function providerState(provider: EngineProvider, ctx: EngineProviderContext): ProviderState {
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
    warning ??= `provider ${provider.id} available 抛错：${messageOf(err)}`;
    available = false;
  }
  return { enabled, available, warning, skipReason: resolveSkipReason(provider, enabled, available) };
}

interface ReverseRouteConfig {
  reverseCategory: string;
  reverseEnabled: boolean;
  configuredSources?: string[];
}

interface CatalogProviderEntry {
  provider: EngineProvider;
  state: ProviderState;
  capabilities: ResolvedSourceCapability[];
}

function readReverseRouteConfig(
  ctx: EngineProviderContext,
  options: BuildCatalogOptions,
): ReverseRouteConfig {
  const reverseConfig = asObject(asObject(ctx.config.search).reverse_image);
  const reverseCategory = normalizeCategory(
    options.reverseCategory ?? nonEmptyString(reverseConfig.category) ?? "search_by_image",
  );
  const configuredSources = Array.isArray(reverseConfig.sources)
    ? reverseConfig.sources.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    reverseCategory,
    reverseEnabled: reverseConfig.enabled !== false,
    configuredSources,
  };
}

function isProtectedNativeCategory(category: string, reverseCategory: string): boolean {
  return isNativeCategory(category) || category === reverseCategory;
}

function applyReversePolicy(
  provider: EngineProvider,
  state: ProviderState,
  reverse: ReverseRouteConfig,
): void {
  if (provider.group !== "gateway.reverse_image") return;
  const configured =
    reverse.configuredSources === undefined
      ? isGatewaySource(provider.name)
      : reverse.configuredSources.includes(provider.name);
  state.enabled = state.enabled && reverse.reverseEnabled && configured;
  if (!state.enabled) state.skipReason = "disabled";
}

// 同步登记自有类别归属：只认 own:true 的确认声明，多 owner 先到先得；原生与配置反图类别不可认领。
function registerOwnedCategories(
  entry: CatalogProviderEntry,
  reverseCategory: string,
  conflicts: CategoryConflict[],
  ownedBy: Map<string, string>,
): void {
  for (const cap of entry.capabilities) {
    if (!cap.own) continue;
    if (isProtectedNativeCategory(cap.category, reverseCategory)) {
      conflicts.push({
        category: cap.category,
        sources: [entry.provider.id],
        reason: "native_override",
        message: `源 ${entry.provider.id} 声明的自有类别 ${cap.category} 与原生类别冲突，已保留原生类别`,
      });
      continue;
    }
    const existingOwner = ownedBy.get(cap.category);
    if (existingOwner && existingOwner !== entry.provider.id) {
      conflicts.push({
        category: cap.category,
        sources: [existingOwner, entry.provider.id],
        reason: "duplicate_owner",
        message: `自有类别 ${cap.category} 已被 ${existingOwner} 占用，拒绝 ${entry.provider.id} 的冲突声明`,
      });
      continue;
    }
    ownedBy.set(cap.category, entry.provider.id);
  }
}

function collectProviderEntries(
  ctx: EngineProviderContext,
  reverse: ReverseRouteConfig,
  warnings: string[],
  conflicts: CategoryConflict[],
  ownedBy: Map<string, string>,
): CatalogProviderEntry[] {
  const entries: CatalogProviderEntry[] = [];
  const providers = allProviders().filter(
    (provider) =>
      provider.group === "gateway.search" ||
      provider.group === "gateway.upstream" ||
      provider.group === "gateway.reverse_image",
  );
  for (const provider of providers) {
    const capsResult = resolveProviderCapabilities(provider, ctx, reverse.reverseCategory);
    warnings.push(...capsResult.warnings);
    const state = providerState(provider, ctx);
    if (state.warning) warnings.push(state.warning);
    applyReversePolicy(provider, state, reverse);
    const entry: CatalogProviderEntry = { provider, state, capabilities: capsResult.capabilities };
    registerOwnedCategories(entry, reverse.reverseCategory, conflicts, ownedBy);
    entries.push(entry);
  }
  return entries;
}

function createProviderDescriptor(
  entry: CatalogProviderEntry,
  accepted: ResolvedSourceCapability[],
): SourceDescriptor {
  const { provider, state } = entry;
  return {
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
    requires: provider.requires,
    ...(provider.authHint ? { authHint: provider.authHint } : {}),
  };
}

function appendProviderDescriptors(
  entries: readonly CatalogProviderEntry[],
  reverseCategory: string,
  ownedBy: ReadonlyMap<string, string>,
  sources: SourceDescriptor[],
): void {
  for (const entry of entries) {
    const { provider, state } = entry;
    const accepted = entry.capabilities.filter((cap) => {
      if (isProtectedNativeCategory(cap.category, reverseCategory)) return !cap.own;
      const owner = ownedBy.get(cap.category);
      return !owner || owner === provider.id;
    });
    if (!accepted.length) {
      state.available = false;
      state.skipReason ??= "unavailable";
    }
    sources.push(createProviderDescriptor(entry, accepted));
  }
}

function addSearxngCapability(
  capabilities: Map<string, ResolvedSourceCapability>,
  reverseCategory: string,
  name: string,
  own = false,
): void {
  const category = normalizeCategory(name);
  if (!category || capabilities.has(category)) return;
  const def = nativeCategoryDefinition(category);
  capabilities.set(category, {
    category,
    own,
    requiresQuery: def?.requiresQuery ?? (category !== reverseCategory),
    multiCategory: true,
    recall: { mode: "page" },
  });
}

// SearXNG 虚拟聚合源：默认兜底；可发现内部类别，但不抢占已注册自有类别。
function createSearxngDescriptor(
  reverseCategory: string,
  options: BuildCatalogOptions,
  ownedBy: ReadonlyMap<string, string>,
): SourceDescriptor {
  const capabilities = new Map<string, ResolvedSourceCapability>();
  for (const def of NATIVE_CATEGORIES) {
    addSearxngCapability(capabilities, reverseCategory, def.name);
  }
  addSearxngCapability(capabilities, reverseCategory, reverseCategory);
  if (options.searxngCategories) {
    const ownedCategories = new Set(ownedBy.keys());
    for (const raw of options.searxngCategories) {
      if (typeof raw !== "string") continue;
      const category = normalizeCategory(raw);
      if (!category || ownedCategories.has(category)) continue;
      addSearxngCapability(capabilities, reverseCategory, category, !isNativeCategory(category));
    }
  }
  return {
    id: "searxng",
    group: "searxng",
    name: "searxng",
    displayName: "SearXNG",
    kind: "searxng",
    account: "searxng",
    aliases: ["searxng"],
    capabilities: [...capabilities.values()],
    enabled: true,
    available: true,
    isSearxng: true,
  };
}

// 类别定义：原生类别已预置；其余（含自有类别）按源能力归并，非 owner 能力已在源描述阶段过滤。
function buildCategoryDefinitions(
  sources: readonly SourceDescriptor[],
  reverseCategory: string,
): Map<string, CategoryDefinitionEntry> {
  const categoryMap = new Map<string, CategoryDefinitionEntry>();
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
  }
  if (!categoryMap.has(reverseCategory)) {
    categoryMap.set(reverseCategory, {
      name: reverseCategory,
      kind: "native",
      description: "以图搜图（配置类别）",
      requiresQuery: false,
      sources: [],
    });
  }
  for (const source of sources) mergeSourceCapabilities(categoryMap, source);
  return categoryMap;
}

function mergeSourceCapabilities(
  categoryMap: Map<string, CategoryDefinitionEntry>,
  source: SourceDescriptor,
): void {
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
      categoryMap.set(entry.name, entry);
    }
    if (!entry.sources.includes(source.id)) entry.sources.push(source.id);
    if (!cap.requiresQuery) entry.requiresQuery = false;
  }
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
  const reverse = readReverseRouteConfig(ctx, options);
  const entries = collectProviderEntries(ctx, reverse, warnings, conflicts, ownedBy);
  appendProviderDescriptors(entries, reverse.reverseCategory, ownedBy, sources);
  sources.push(createSearxngDescriptor(reverse.reverseCategory, options, ownedBy));
  const categoryMap = buildCategoryDefinitions(sources, reverse.reverseCategory);
  const byId = new Map(sources.map((source) => [source.id, source]));
  const catalog: SourceCatalog = {
    sources,
    byId,
    categories: [...categoryMap.values()],
    categoryByName: categoryMap,
    conflicts,
    warnings,
  };
  for (const name of searxngRoutingEngineNames(ctx.config)) addNamedSearxngSource(catalog, name);
  return catalog;
}

/** 源是否能在一次调用满足全部请求类别（D-03）。 */
export function sourceSupportsCategories(
  source: SourceDescriptor,
  categories: readonly string[],
): boolean {
  if (categories.length === 0) return false;
  const normalized = categories.map(normalizeCategory);
  for (const category of normalized) {
    const cap = source.capabilities.find((item) => item.category === category);
    if (!cap || (normalized.length > 1 && !cap.multiCategory)) return false;
  }
  return true;
}

export type SourceLookupResult =
  | { ok: true; source: SourceDescriptor }
  | { ok: false; reason: "unknown" | "ambiguous"; matches: string[] };

function findSourceMatches(catalog: SourceCatalog, lower: string): SourceDescriptor[] {
  const matches = new Map<string, SourceDescriptor>();
  for (const source of catalog.sources) {
    const matchedByName =
      source.name.toLowerCase() === lower || source.id.toLowerCase() === lower;
    const matchedByAlias = source.aliases.some((alias) => alias.toLowerCase() === lower);
    if (!matchedByName && !matchedByAlias) continue;
    if (!matches.has(source.id)) matches.set(source.id, source);
  }
  return [...matches.values()];
}

/** 按稳定源标识解析；完整 id 精确匹配优先，其余短名与别名统一解析、同源去重。 */
export function lookupSource(catalog: SourceCatalog, ref: string): SourceLookupResult {
  const raw = ref.trim();
  if (!raw) return { ok: false, reason: "unknown", matches: [] };
  const exact = catalog.byId.get(raw);
  if (exact) return { ok: true, source: exact };
  const matches = findSourceMatches(catalog, raw.toLowerCase());
  if (matches.length === 1) return { ok: true, source: matches[0] };
  if (matches.length > 1) {
    return { ok: false, reason: "ambiguous", matches: matches.map((source) => source.id) };
  }
  return { ok: false, reason: "unknown", matches: [] };
}

/** 仅登记指定引擎，是否参与某次搜索由该类别的策略或显式选源决定。 */
export function addNamedSearxngSource(catalog: SourceCatalog, engineName: string): void {
  const id = `searxng:${engineName}`;
  if (!engineName || catalog.byId.has(id)) return;
  const descriptor: SourceDescriptor = {
    id,
    group: "searxng",
    name: id,
    displayName: `SearXNG ${engineName}`,
    kind: "searxng",
    account: "searxng",
    aliases: [],
    capabilities: [{
      category: "general",
      own: false,
      requiresQuery: true,
      multiCategory: true,
      recall: { mode: "page" },
    }],
    enabled: true,
    available: true,
    isSearxng: true,
    searxngEngine: engineName,
  };
  catalog.sources.push(descriptor);
  catalog.byId.set(id, descriptor);
  catalog.categoryByName.get("general")?.sources.push(id);
}
