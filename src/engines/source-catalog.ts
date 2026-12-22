/**
 * 搜索源目录与类别索引（M-01 / M-02 / M-03 / C-03 / C-04）。
 *
 * 从显式配置的搜索源、EngineProvider 注册表与配置上下文生成唯一的生效视图：
 * - 原生类别定义来自 categories.ts；
 * - 搜索源声明的原生能力与自有类别在这里合并、检测冲突；
 * - 只在 search.sources 中显式配置实例；未配置时不生成默认源也不探测网络；
 * - 运行期搜索、CLI 查询与展示都消费同一份结构。
 */

import type {
  EngineProvider,
  EngineProviderContext,
  RecallCapability,
  SourceCapability,
} from "./provider.js";
import { allProviders } from "./registry.js";
import { asObject, nonEmptyString, stringArray } from "./values.js";
import { normalizeRecallCount } from "../search/recall.js";
import {
  NATIVE_CATEGORIES,
  isNativeCategory,
  nativeCategoryDefinition,
  normalizeCategory,
} from "../search/categories.js";
import { isGatewaySource } from "../settings/gateway-sources.js";
import { secretEnvNameForPath } from "../settings/secrets.js";
import {
  buildConfiguredSourceProviders,
  createNamedConfiguredProvider,
  providerDescriptorTraits,
} from "./configured-sources.js";

export interface ResolvedSourceCapability {
  category: string;
  description?: string;
  /** 能力别名；仅用于本地能力目录发现，不参与类别路由。 */
  aliases?: readonly string[];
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
  description?: string;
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
  /** 缺失凭据名（skipReason=missing_credentials 时用于显式错误提示）。 */
  missingCredentials?: readonly string[];
  authHint?: string;
  /** 源默认超时（ms）；由适配器设置/配置决定。 */
  timeoutMs?: number;
  /** 是否接受配置/请求中未声明的类别并透传（例如 SearXNG 长尾类别）。 */
  acceptsUnknownCategory?: boolean;
  /** 反向图搜需要公网可达图片 URL；执行器按此通用处理本地图发布。 */
  requiresPublicImage?: boolean;
  /** 具名源/子源指向的父源 id（例如 `web:google` → `web`）。 */
  parentId?: string;
  /** 仅公开能力目录使用：路由配置显式引用的类别（不代表上游已验支持）；内部调度/召回仍看 capabilities。 */
  configuredRoutingCategories?: readonly string[];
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

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function optionalCapabilityFields(
  item: SourceCapability,
  recall: RecallCapability | undefined,
): Partial<Pick<ResolvedSourceCapability, "description" | "aliases" | "examples" | "recall">> {
  const fields: Partial<
    Pick<ResolvedSourceCapability, "description" | "aliases" | "examples" | "recall">
  > = {};
  if (typeof item.description === "string") fields.description = item.description;
  if (isStringArray(item.aliases)) fields.aliases = [...item.aliases];
  if (isStringArray(item.examples)) fields.examples = [...item.examples];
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
  missingCredentials?: readonly string[];
  warning?: string;
}

function credentialDisplayName(provider: EngineProvider, requirement: string): string | undefined {
  if (requirement.startsWith("secrets.")) {
    const path = requirement.slice("secrets.".length);
    if (!path) return undefined;
    const env = secretEnvNameForPath(path.split("."));
    return env ? `${path}（${env}）` : path;
  }
  if (requirement.startsWith("secret:")) {
    const name = requirement.slice("secret:".length);
    if (!name) return undefined;
    return provider.pluginId ? `extensions.${provider.pluginId}.${name}` : name;
  }
  return undefined;
}

function missingCredentialNames(provider: EngineProvider): string[] {
  if (provider.missingCredentials !== undefined) {
    return [...new Set(
      provider.missingCredentials
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    )];
  }
  const names: string[] = [];
  for (const requirement of provider.requires ?? []) {
    const display = credentialDisplayName(provider, requirement);
    if (display && !names.includes(display)) names.push(display);
  }
  return names;
}

function resolveSkipState(
  provider: EngineProvider,
  enabled: boolean,
  available: boolean,
): Pick<ProviderState, "skipReason" | "missingCredentials"> {
  if (!enabled) return { skipReason: "disabled" };
  if (!available) {
    const missingCredentials = missingCredentialNames(provider);
    if (missingCredentials.length > 0) {
      return { skipReason: "missing_credentials", missingCredentials };
    }
    return { skipReason: "unavailable" };
  }
  if (!provider.runtime) return { skipReason: "no_runtime" };
  return {};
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
  return { enabled, available, warning, ...resolveSkipState(provider, enabled, available) };
}

function resolveProviderTimeout(
  provider: EngineProvider,
  ctx: EngineProviderContext,
  warnings: string[],
): number | undefined {
  if (typeof provider.timeoutMs !== "function") return undefined;
  try {
    const value = provider.timeoutMs(ctx);
    if (value === undefined) return undefined;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    warnings.push(`provider ${provider.id} timeoutMs 返回值无效，已忽略`);
  } catch (err) {
    warnings.push(`provider ${provider.id} timeoutMs 抛错：${messageOf(err)}`);
  }
  return undefined;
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
  timeoutMs?: number;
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

function registryProviders(): readonly EngineProvider[] {
  return allProviders().filter(
    (provider) =>
      provider.group === "gateway.search" ||
      provider.group === "gateway.upstream" ||
      provider.group === "gateway.reverse_image",
  );
}

function activeProviders(ctx: EngineProviderContext): EngineProvider[] {
  const configured = buildConfiguredSourceProviders(ctx);
  const seen = new Set(configured.map((provider) => provider.id));
  const providers: EngineProvider[] = [...configured];
  for (const provider of registryProviders()) {
    if (seen.has(provider.id)) continue;
    seen.add(provider.id);
    providers.push(provider);
  }
  return providers;
}

function collectProviderEntries(
  providers: readonly EngineProvider[],
  ctx: EngineProviderContext,
  reverse: ReverseRouteConfig,
  warnings: string[],
  conflicts: CategoryConflict[],
  ownedBy: Map<string, string>,
): CatalogProviderEntry[] {
  const entries: CatalogProviderEntry[] = [];
  for (const provider of providers) {
    const capsResult = resolveProviderCapabilities(provider, ctx, reverse.reverseCategory);
    warnings.push(...capsResult.warnings);
    const state = providerState(provider, ctx);
    if (state.warning) warnings.push(state.warning);
    applyReversePolicy(provider, state, reverse);
    const timeoutMs = resolveProviderTimeout(provider, ctx, warnings);
    const entry: CatalogProviderEntry = {
      provider,
      state,
      capabilities: capsResult.capabilities,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
    registerOwnedCategories(entry, reverse.reverseCategory, conflicts, ownedBy);
    entries.push(entry);
  }
  return entries;
}

function providerIdentityFields(provider: EngineProvider): Partial<SourceDescriptor> {
  const fields: Partial<SourceDescriptor> = {
    id: provider.id,
    group: provider.group,
    name: provider.name,
    displayName: provider.displayName,
    kind: provider.kind,
    provider,
    account: provider.account ?? provider.id,
    aliases: Array.isArray(provider.aliases) ? [...provider.aliases] : [],
  };
  const description = nonEmptyString(provider.description);
  if (description) fields.description = description;
  if (provider.pluginId) fields.pluginId = provider.pluginId;
  if (provider.authHint) fields.authHint = provider.authHint;
  return fields;
}

function providerStateFields(state: ProviderState): Partial<SourceDescriptor> {
  const fields: Partial<SourceDescriptor> = {
    enabled: state.enabled,
    available: state.available,
  };
  if (state.skipReason) fields.skipReason = state.skipReason;
  if (state.skipReason === "missing_credentials" && state.missingCredentials?.length) {
    fields.missingCredentials = [...state.missingCredentials];
  }
  return fields;
}

function providerTraitFields(
  provider: EngineProvider,
  timeoutMs: number | undefined,
): Partial<SourceDescriptor> {
  const traits = providerDescriptorTraits(provider) ?? {};
  const fields: Partial<SourceDescriptor> = {};
  if (timeoutMs !== undefined) fields.timeoutMs = timeoutMs;
  if (traits.acceptsUnknownCategory !== undefined) {
    fields.acceptsUnknownCategory = traits.acceptsUnknownCategory;
  }
  if (traits.requiresPublicImage !== undefined) {
    fields.requiresPublicImage = traits.requiresPublicImage;
  }
  if (traits.parentId !== undefined) fields.parentId = traits.parentId;
  return fields;
}

function createProviderDescriptor(
  entry: CatalogProviderEntry,
  accepted: ResolvedSourceCapability[],
): SourceDescriptor {
  const { provider, state, timeoutMs } = entry;
  return {
    ...providerIdentityFields(provider),
    ...providerStateFields(state),
    capabilities: accepted,
    requires: provider.requires,
    ...providerTraitFields(provider, timeoutMs),
  } as SourceDescriptor;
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

function collectRoutingSourceRefs(config: Record<string, unknown>): string[] {
  const policies = asObject(asObject(asObject(config.search).routing).categories);
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const rawPolicy of Object.values(policies)) {
    const policy = asObject(rawPolicy);
    for (const key of ["resident", "rotating", "fallback", "exclude", "order"]) {
      for (const ref of stringArray(policy[key])) {
        const trimmed = ref.trim();
        if (!trimmed.includes(":") || seen.has(trimmed)) continue;
        seen.add(trimmed);
        refs.push(trimmed);
      }
    }
  }
  return refs;
}

function configuredNamedRoutingCategories(
  config: Record<string, unknown>,
  sourceId: string,
): string[] {
  const policies = asObject(asObject(asObject(config.search).routing).categories);
  const categories: string[] = [];
  for (const [rawCategory, rawPolicy] of Object.entries(policies)) {
    const category = normalizeCategory(rawCategory);
    if (!category || categories.includes(category)) continue;
    const policy = asObject(rawPolicy);
    const refs = (["resident", "rotating", "fallback", "order"] as const)
      .flatMap((key) => stringArray(policy[key]));
    if (refs.some((ref) => ref.trim() === sourceId)) categories.push(category);
  }
  return categories;
}

function findNamedParent(catalog: SourceCatalog, id: string): SourceDescriptor | undefined {
  let parent: SourceDescriptor | undefined;
  for (const source of catalog.sources) {
    if (!source.provider) continue;
    if (!id.startsWith(`${source.id}:`)) continue;
    if (!parent || source.id.length > parent.id.length) parent = source;
  }
  return parent;
}

interface NamedTarget {
  parent: SourceDescriptor;
  raw: string;
  engine: string;
}

function validNamedEngine(engine: string): boolean {
  return engine.length > 0 && engine === engine.trim() && !/[:,]/.test(engine);
}

function namedTarget(catalog: SourceCatalog, id: string): NamedTarget | undefined {
  const raw = typeof id === "string" ? id.trim() : "";
  if (!raw || catalog.byId.has(raw)) return undefined;
  const parent = findNamedParent(catalog, raw);
  if (!parent?.provider) return undefined;
  const engine = raw.slice(parent.id.length + 1);
  if (!validNamedEngine(engine)) return undefined;
  return { parent, raw, engine };
}

function parentOptionalFields(parent: SourceDescriptor): Partial<SourceDescriptor> {
  const fields: Partial<SourceDescriptor> = {};
  if (parent.skipReason) fields.skipReason = parent.skipReason;
  if (parent.requires) fields.requires = parent.requires;
  if (parent.authHint) fields.authHint = parent.authHint;
  if (parent.missingCredentials?.length) fields.missingCredentials = [...parent.missingCredentials];
  if (parent.timeoutMs !== undefined) fields.timeoutMs = parent.timeoutMs;
  return fields;
}

function namedTraitFields(
  parent: SourceDescriptor,
  provider: EngineProvider,
): Partial<SourceDescriptor> {
  const traits = providerDescriptorTraits(provider) ?? {};
  const accepts = traits.acceptsUnknownCategory ?? parent.acceptsUnknownCategory;
  const publicImage = traits.requiresPublicImage ?? parent.requiresPublicImage;
  const fields: Partial<SourceDescriptor> = {};
  if (accepts !== undefined) fields.acceptsUnknownCategory = accepts;
  if (publicImage !== undefined) fields.requiresPublicImage = publicImage;
  return fields;
}

function createNamedDescriptor(
  target: NamedTarget,
  provider: EngineProvider,
): SourceDescriptor {
  const { parent, raw } = target;
  const description = nonEmptyString(provider.description) ?? nonEmptyString(parent.description);
  return {
    id: raw,
    group: parent.group,
    name: raw,
    displayName: provider.displayName,
    ...(description ? { description } : {}),
    kind: parent.kind,
    provider,
    account: parent.account,
    aliases: [],
    capabilities: parent.capabilities.map((cap) => ({ ...cap })),
    enabled: parent.enabled,
    available: parent.available,
    ...parentOptionalFields(parent),
    ...namedTraitFields(parent, provider),
    parentId: parent.id,
  };
}

function mergeNamedCategories(catalog: SourceCatalog, descriptor: SourceDescriptor): void {
  for (const cap of descriptor.capabilities) {
    const entry = catalog.categoryByName.get(cap.category);
    if (entry && !entry.sources.includes(descriptor.id)) entry.sources.push(descriptor.id);
  }
}

/**
 * 只登记指定具名源（参数是完整 `<父源id>:<引擎名>`）。
 * 由适配器判断支持范围；父源不存在、引擎名非法或非支持源时不做任何操作。
 */
export function addNamedSource(catalog: SourceCatalog, id: string): void {
  const target = namedTarget(catalog, id);
  if (!target) return;
  const provider = createNamedConfiguredProvider(target.parent.provider!, target.raw, target.engine);
  if (!provider) return;
  const descriptor = createNamedDescriptor(target, provider);
  catalog.sources.push(descriptor);
  catalog.byId.set(descriptor.id, descriptor);
  mergeNamedCategories(catalog, descriptor);
}

/** 加载期只读取该插件的元数据，使用与本地能力目录相同的判定，不扫描其他提供方。 */
export function describeExtensionEngine(
  provider: EngineProvider,
  ctx: EngineProviderContext,
): SourceDescriptor {
  const reverse = readReverseRouteConfig(ctx, {});
  const ownedBy = new Map<string, string>();
  const warnings: string[] = [];
  const entries = collectProviderEntries([provider], ctx, reverse, warnings, [], ownedBy);
  for (const message of warnings) ctx.logger?.warn(message);
  const sources: SourceDescriptor[] = [];
  appendProviderDescriptors(entries, reverse.reverseCategory, ownedBy, sources);
  return sources[0]!;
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
  const entries = collectProviderEntries(activeProviders(ctx), ctx, reverse, warnings, conflicts, ownedBy);
  appendProviderDescriptors(entries, reverse.reverseCategory, ownedBy, sources);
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
  for (const ref of collectRoutingSourceRefs(ctx.config)) addNamedSource(catalog, ref);
  for (const source of catalog.sources) {
    if (source.kind !== "searxng" || !source.parentId) continue;
    source.configuredRoutingCategories = configuredNamedRoutingCategories(ctx.config, source.id);
  }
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

/** 来源正式标识字段：ID、正式名称与正式别名；显式选源与本地能力发现共用。 */
export function sourceIdentityFields(
  source: Pick<SourceDescriptor, "id" | "name" | "aliases">,
): string[] {
  return [source.id, source.name, ...source.aliases];
}

function findSourceMatches(catalog: SourceCatalog, lower: string): SourceDescriptor[] {
  const matches = new Map<string, SourceDescriptor>();
  for (const source of catalog.sources) {
    const matched = sourceIdentityFields(source)
      .some((value) => value.toLowerCase() === lower);
    if (!matched) continue;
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
