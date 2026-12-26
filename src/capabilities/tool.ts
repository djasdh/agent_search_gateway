/**
 * MCP `search_capabilities` 的目录构建、元数据清洗与文本渲染。
 *
 * 只按所选工具构建本地能力目录：搜索目录复用正式搜索源的配置切片与注册表，
 * 抓取目录复用已加载扩展的 fetch provider 与内置通用抓取能力纯元数据。
 * 不调用搜索、不执行源预检、不访问任何上游。公开说明、能力名与别名/示例在检索前清洗，
 * 避免敏感值经关键词匹配回显，同时不改动 search 的 sourceId / name / category / 源别名等路由标识。
 */

import type { Logger } from "../logger.js";
import { searchServiceDepsFromSettings } from "../search/runtime-service.js";
import type { Secrets, Settings } from "../settings/index.js";
import { collectSecretStrings, redactString } from "../utils/redact.js";
import type { EngineProviderContext } from "../engines/provider.js";
import type { ObjectPlugin } from "../extensions/objects.js";
import type { ExtensionObjectDefinition } from "../extensions/manifest.js";
import {
  buildSourceCatalog,
  type ResolvedSourceCapability,
  type SourceCatalog,
  type SourceDescriptor,
} from "../engines/source-catalog.js";
import { builtinFetchCapabilities } from "../fetch/capabilities.js";
import { nativeFetchProviders } from "../fetch/providers/native.js";
import type {
  FetchCapability,
  FetchProvider,
} from "../fetch/plugins/types.js";
import { sourcePolicy } from "../sources/policy.js";
import { isNativeCommercialSearch, sourceStatusAvailable } from "../sources/runtime.js";
import { createSourceState, type SourceState } from "../sources/state.js";
import {
  CapabilityPageError,
  discoverCapabilities,
  includesTool,
  type CapabilitySearchResult,
  type NativeFetchCapabilitySource,
} from "./catalog.js";

const MAX_FIELD_CHARS = 160;
const MAX_NAME_CHARS = 100;
const MAX_TEXT_CHARS = 3600;
const MAX_TEXT_LINES = 20;
const SENSITIVE_KEY_RE = /(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)/i;
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\u0000-\u001f\u007f]+/g;

type CatalogInput = NonNullable<Parameters<typeof discoverCapabilities>[0]>;
type SearchOptions = NonNullable<Parameters<typeof discoverCapabilities>[1]>;
type SearchCapabilityOptions = SearchOptions & {
  settings: Settings;
  secrets: Secrets;
  logger: Logger;
  /** 已加载扩展的 fetch provider；仅在检索抓取目录时读取。 */
  fetchProviders?: readonly FetchProvider[];
  /** 已加载的对象插件；仅在检索对象目录时读取。 */
  objectPlugins?: ReadonlyMap<string, ObjectPlugin>;
  /** 运行期共享来源状态；缺省时用临时内存状态计算可用性。 */
  sourceState?: SourceState;
};
type CapabilityResultItem = CapabilitySearchResult["results"][number];
type CapabilityToolResult = {
  structuredContent: CapabilitySearchResult;
  text: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSensitiveConfigKey(key: string): boolean {
  return key === "headers" || key === "env" || SENSITIVE_KEY_RE.test(key);
}

function addSensitiveValue(value: string, out: string[]): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  out.push(trimmed);
  const bearer = /^bearer\s+(.+)$/i.exec(trimmed);
  if (bearer?.[1]) out.push(bearer[1].trim());
}

function collectConfigSecrets(value: unknown, out: string[], sensitive = false): void {
  if (typeof value === "string") {
    if (sensitive) addSensitiveValue(value, out);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectConfigSecrets(item, out, sensitive);
    return;
  }
  collectObjectConfigSecrets(value, out, sensitive);
}

function collectObjectConfigSecrets(
  value: unknown,
  out: string[],
  sensitive: boolean,
): void {
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    collectConfigSecrets(item, out, sensitive || isSensitiveConfigKey(key));
  }
}

/** 收集密钥树与配置中敏感字段的真实值，仅用于公开说明字段的检索前清洗。 */
function capabilitySecretValues(settings: Settings, secrets: Secrets): string[] {
  const values = collectSecretStrings(secrets);
  collectConfigSecrets(settings, values);
  return values.filter((value) => value.trim().length > 0);
}

function sanitizePublicText(value: string, secretValues: readonly string[]): string {
  return redactString(value, secretValues)
    .replace(ANSI_RE, "")
    .replace(CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeTextList(
  values: readonly string[],
  secretValues: readonly string[],
): string[] {
  return values.map((value) => sanitizePublicText(value, secretValues));
}

/** 只清洗公开文本字段；category 等类别路由标识原样保留。 */
function sanitizeSearchCapability(
  capability: ResolvedSourceCapability,
  secretValues: readonly string[],
): ResolvedSourceCapability {
  return {
    ...capability,
    ...(capability.description !== undefined
      ? { description: sanitizePublicText(capability.description, secretValues) }
      : {}),
    ...(capability.aliases !== undefined
      ? { aliases: sanitizeTextList(capability.aliases, secretValues) }
      : {}),
    ...(capability.examples !== undefined
      ? { examples: sanitizeTextList(capability.examples, secretValues) }
      : {}),
  };
}

function sanitizeSource(
  source: SourceDescriptor,
  secretValues: readonly string[],
): SourceDescriptor {
  return {
    ...source,
    displayName: sanitizePublicText(source.displayName, secretValues),
    capabilities: source.capabilities.map((capability) =>
      sanitizeSearchCapability(capability, secretValues),
    ),
    ...(source.description !== undefined
      ? { description: sanitizePublicText(source.description, secretValues) }
      : {}),
  };
}

/** 只清洗公开说明字段；sourceId、name、category、源别名等搜索路由字段原样保留。 */
function sanitizeCatalogMetadata(
  catalog: SourceCatalog,
  secretValues: readonly string[],
): SourceCatalog {
  const sources = catalog.sources.map((source) => sanitizeSource(source, secretValues));
  return {
    ...catalog,
    sources,
    byId: new Map(sources.map((source) => [source.id, source])),
  };
}

/** 抓取能力 name 与 aliases 仅用于本地发现，不作为 search 路由标识，需一并清洗。 */
function sanitizeFetchCapability(
  capability: FetchCapability,
  secretValues: readonly string[],
): FetchCapability {
  return {
    ...capability,
    name: sanitizePublicText(capability.name, secretValues),
    ...(capability.description !== undefined
      ? { description: sanitizePublicText(capability.description, secretValues) }
      : {}),
    ...(capability.aliases !== undefined
      ? { aliases: sanitizeTextList(capability.aliases, secretValues) }
      : {}),
    ...(capability.examples !== undefined
      ? { examples: sanitizeTextList(capability.examples, secretValues) }
      : {}),
  };
}

function sanitizeFetchProvider(
  provider: FetchProvider,
  secretValues: readonly string[],
): FetchProvider {
  return {
    ...provider,
    displayName: sanitizePublicText(provider.displayName, secretValues),
    ...(provider.description !== undefined
      ? { description: sanitizePublicText(provider.description, secretValues) }
      : {}),
    ...(provider.aliases !== undefined
      ? { aliases: sanitizeTextList(provider.aliases, secretValues) }
      : {}),
    capabilities: provider.capabilities.map((capability) =>
      sanitizeFetchCapability(capability, secretValues),
    ),
  };
}

/** 原生商业抓取源对外只暴露“普通网页正文（Markdown）”这一项能力元数据。 */
const NATIVE_FETCH_CAPABILITIES: readonly FetchCapability[] = [
  {
    name: "html",
    description: "提取普通网页正文并转换为 Markdown",
    aliases: ["普通网页正文", "网页正文", "网页抓取", "markdown", "web_page"],
    examples: ["https://example.com/article"],
  },
];

/** 原生商业搜索源默认关闭：仅隐藏这些内置商业源，插件/对象/其他旧非商业源保持可见。 */
function filterNativeSearchSources(catalog: SourceCatalog): SourceCatalog {
  const sources = catalog.sources.filter(
    (source) => !isNativeCommercialSearch(source.id) || source.enabled !== false,
  );
  return { ...catalog, sources, byId: new Map(sources.map((source) => [source.id, source])) };
}

/** 可用性结合凭据（source.available）与共享来源状态（配额/冷却）。 */
function applySearchSourceStatus(
  catalog: SourceCatalog,
  options: SearchCapabilityOptions,
  state: SourceState,
): SourceCatalog {
  const sources = catalog.sources.map((source) => {
    if (!source.available) return source;
    const policy = sourcePolicy(options.settings, options.secrets, "search", source.id);
    const available = sourceStatusAvailable(state, policy);
    return available === source.available ? source : { ...source, available };
  });
  return { ...catalog, sources, byId: new Map(sources.map((source) => [source.id, source])) };
}

function nativeFetchMetadata(
  options: SearchCapabilityOptions,
  state: SourceState,
  secretValues: readonly string[],
): NativeFetchCapabilitySource[] {
  return nativeFetchProviders(options.settings, options.secrets)
    .filter((provider) => provider.enabled === true)
    .map((provider) => {
      const policy = sourcePolicy(options.settings, options.secrets, "fetch", provider.id);
      const available =
        provider.available === true && sourceStatusAvailable(state, policy);
      const displayName = sanitizePublicText(provider.displayName || provider.id, secretValues);
      const vendor = provider.id.startsWith("native:") ? provider.id.slice("native:".length) : provider.id;
      return {
        id: provider.id,
        displayName,
        description: sanitizePublicText(`${displayName}：提取普通网页正文并转换为 Markdown`, secretValues),
        aliases: [vendor, "普通网页正文", "网页正文", "markdown"],
        available,
        capabilities: NATIVE_FETCH_CAPABILITIES.map((capability) =>
          sanitizeFetchCapability(capability, secretValues),
        ),
      };
    });
}

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value;
}

function compactText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(ANSI_RE, "")
    .replace(CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncateText(cleaned, maxChars);
}

function capabilityPurpose(item: CapabilityResultItem): string {
  const source = compactText(item.description, MAX_FIELD_CHARS);
  const capability = compactText(item.capability.description, MAX_FIELD_CHARS);
  const parts = source ? [source] : [];
  if (capability && capability !== source) parts.push(capability);
  return truncateText(parts.join("；"), MAX_FIELD_CHARS) || "未提供说明";
}

function sourceLabel(item: CapabilityResultItem): string {
  const sourceId = compactText(item.sourceId, MAX_NAME_CHARS) || "未知源";
  const displayName = compactText(item.displayName, MAX_NAME_CHARS);
  return displayName && displayName !== sourceId ? `${sourceId}（${displayName}）` : sourceId;
}

function fetchCapabilityLabel(capability: Extract<CapabilityResultItem, { tool: "fetch" }>["capability"]): string {
  return `能力 ${compactText(capability.name, MAX_NAME_CHARS) || "未命名"}`;
}

function objectCapabilityLabel(capability: Extract<CapabilityResultItem, { tool: "object" }>["capability"]): string {
  const type = compactText(capability.type, MAX_NAME_CHARS) || "未命名类型";
  const searchable = capability.searchable ? "是" : "否";
  const syntax = compactText(capability.refSyntax, MAX_FIELD_CHARS);
  return `类型 ${type}｜可搜索 ${searchable}` + (syntax ? `｜引用 ${syntax}` : "");
}

function searchCapabilityLabel(capability: Extract<CapabilityResultItem, { tool: "search" }>["capability"]): string {
  const category = compactText(capability.category, MAX_NAME_CHARS) || "未分类";
  const requiresQuery = capability.requiresQuery ? "是" : "否";
  return `类别 ${category}｜需关键词 ${requiresQuery}`;
}

function capabilityLabel(item: CapabilityResultItem): string {
  if (item.tool === "fetch") return fetchCapabilityLabel(item.capability);
  if (item.tool === "object") return objectCapabilityLabel(item.capability);
  return searchCapabilityLabel(item.capability);
}

function capabilityToolLabel(tool: CapabilityResultItem["tool"]): string {
  if (tool === "fetch") return "抓取";
  if (tool === "object") return "对象";
  return "搜索";
}

function capabilityLine(item: CapabilityResultItem): string {
  const tool = capabilityToolLabel(item.tool);
  const available = item.available ? "是" : "否";
  return `- [${tool}] ${sourceLabel(item)}｜${capabilityLabel(item)}｜可用 ${available}｜用途：${capabilityPurpose(item)}`;
}

function selectTextLines(results: readonly CapabilityResultItem[], headerChars: number): string[] {
  const lines: string[] = [];
  let used = headerChars;
  for (const item of results) {
    if (lines.length >= MAX_TEXT_LINES) break;
    const line = capabilityLine(item);
    if (used + line.length + 1 > MAX_TEXT_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines;
}

function finiteCount(value: unknown, fallback: number, minimum = 0): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(minimum, Math.trunc(value))
    : fallback;
}

/** 渲染精简安全文本：包括可读对象的引用语法，避免调用方猜测地址。 */
function renderCapabilityText(payload: CapabilitySearchResult): string {
  const results = payload.results;
  const total = finiteCount(payload.total, results.length);
  const page = finiteCount(payload.page, 1, 1);
  const totalPages = finiteCount(payload.total_pages, 1, 1);
  const pageSize = finiteCount(payload.page_size, results.length, 1);
  const header =
    `共 ${total} 条能力，第 ${page}/${totalPages} 页，每页 ${pageSize} 条，本页显示 ${results.length} 条；` +
    "search：sourceId→engines、capability.category→categories；fetch 按 URL 自动分发，可用 sourceId→source 指定优先来源。";
  if (results.length === 0) return `${header}\n未找到匹配的能力。`;
  const lines = selectTextLines(results, header.length);
  const omitted = results.length - lines.length;
  if (omitted > 0) lines.push(`…其余 ${omitted} 条已省略。`);
  return `${header}\n${lines.join("\n")}`;
}

/** 构建与正式搜索相同的 provider 上下文与源目录（不探测、不预检、不搜索）。 */
function buildCapabilityCatalog(settings: Settings, secrets: Secrets, logger: Logger) {
  const deps = searchServiceDepsFromSettings(settings, secrets);
  const ctx: EngineProviderContext = {
    config: {
      search: deps.search,
      request: {},
      ...(deps.fetch ? { fetch: { max_bytes: deps.fetch.max_bytes } } : {}),
    },
    secrets: { search: deps.secrets.search },
    logger,
  };
  return buildSourceCatalog(ctx, {
    reverseCategory: deps.search.reverse_image.category,
  });
}

function sanitizeObjectDefinition(
  item: ExtensionObjectDefinition,
  secretValues: readonly string[],
): ExtensionObjectDefinition {
  return {
    ...item,
    ...(item.description !== undefined
      ? { description: sanitizePublicText(item.description, secretValues) }
      : {}),
    ...(item.aliases !== undefined
      ? { aliases: sanitizeTextList(item.aliases, secretValues) }
      : {}),
    ...(item.ref_syntax !== undefined
      ? { ref_syntax: sanitizePublicText(item.ref_syntax, secretValues) }
      : {}),
    ...(item.examples !== undefined
      ? { examples: sanitizeTextList(item.examples, secretValues) }
      : {}),
  };
}

/** 对象类型与 pluginId 是引用标识，保持原样；公开文本字段检索前清洗。 */
function sanitizeObjectPlugin(
  plugin: ObjectPlugin,
  secretValues: readonly string[],
): ObjectPlugin {
  return {
    ...plugin,
    ...(plugin.displayName !== undefined
      ? { displayName: sanitizePublicText(plugin.displayName, secretValues) }
      : {}),
    ...(plugin.description !== undefined
      ? { description: sanitizePublicText(plugin.description, secretValues) }
      : {}),
    ...(plugin.available !== undefined ? { available: plugin.available } : {}),
    objects: plugin.objects.map((item) => sanitizeObjectDefinition(item, secretValues)),
  };
}

function sanitizeObjectPlugins(
  plugins: ReadonlyMap<string, ObjectPlugin>,
  secretValues: readonly string[],
): Map<string, ObjectPlugin> {
  const entries = [...plugins].map(([id, plugin]) => [
    id,
    sanitizeObjectPlugin(plugin, secretValues),
  ] as const);
  return new Map(entries);
}

function selectedCatalogInput(
  options: SearchCapabilityOptions,
  secretValues: readonly string[],
  state: SourceState,
): CatalogInput {
  const input: CatalogInput = {};
  if (includesTool(options.tool, "search")) {
    const catalog = applySearchSourceStatus(
      filterNativeSearchSources(buildCapabilityCatalog(options.settings, options.secrets, options.logger)),
      options,
      state,
    );
    input.search = sanitizeCatalogMetadata(catalog, secretValues);
  }
  if (includesTool(options.tool, "fetch")) {
    const providers = options.fetchProviders ?? [];
    input.fetch = providers.map((provider) => sanitizeFetchProvider(provider, secretValues));
    input.nativeFetch = nativeFetchMetadata(options, state, secretValues);
    input.builtinFetch = builtinFetchCapabilities.map((capability) =>
      sanitizeFetchCapability(capability, secretValues),
    );
  }
  if (includesTool(options.tool, "object")) {
    const plugins = options.objectPlugins ?? new Map<string, ObjectPlugin>();
    input.objectPlugins = sanitizeObjectPlugins(plugins, secretValues);
  }
  return input;
}

export async function searchCapabilityCatalog(
  options: SearchCapabilityOptions,
): Promise<CapabilityToolResult> {
  const secretValues = capabilitySecretValues(options.settings, options.secrets);
  let ownedState: SourceState | undefined;
  const state = options.sourceState ?? (ownedState = createSourceState());
  try {
    const input = selectedCatalogInput(options, secretValues, state);
    const structuredContent = await discoverCapabilities(input, options);
    return {
      structuredContent,
      text: renderCapabilityText(structuredContent),
    };
  } finally {
    ownedState?.close();
  }
}

export function capabilityErrorMessage(error?: unknown): string {
  if (error instanceof CapabilityPageError) {
    return `[${error.code}] ${error.message}`;
  }
  return "能力目录查询失败，请检查配置或稍后重试。";
}
