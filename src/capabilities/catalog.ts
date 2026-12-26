/** 本地与仓库能力发现：只检索公开元数据，不执行搜索、抓取或对象读取。 */

import { runInNewContext } from "node:vm";
import {
  sourceIdentityFields,
  type CategoryDefinitionEntry,
  type ResolvedSourceCapability,
  type SourceCatalog,
  type SourceDescriptor,
} from "../engines/source-catalog.js";
import { BUILTIN_FETCH_SOURCE_ID } from "../fetch/capabilities.js";
import type { FetchCapability, FetchProvider } from "../fetch/plugins/types.js";
import type { ObjectPlugin } from "../extensions/objects.js";
import type { ExtensionObjectDefinition } from "../extensions/manifest.js";
import { nativeCategoryDefinition } from "../search/categories.js";
import type { EmbeddingProvider } from "../search/embedding/provider.js";
import { lexicalRanks, reciprocalRankFusion } from "./ranking.js";
import { semanticRanks } from "./semantic.js";

export interface RepositoryCapabilityMetadata {
  repository: string;
  adapterId: string;
  version: string;
  packageSha256: string;
  verification: string;
  requires: { commands: string[]; credentials: string[] };
  installed: boolean;
  loaded: boolean;
}

type BaseItem = { sourceId: string; displayName: string; description?: string; available: boolean } &
  Partial<RepositoryCapabilityMetadata>;
type SearchCapabilityResult = Pick<ResolvedSourceCapability, "category" | "requiresQuery" | "description" | "aliases" | "examples">;
type FetchCapabilityResult = Pick<FetchCapability, "name" | "description" | "aliases" | "examples">;
type ObjectCapabilityResult = {
  type: string;
  searchable: boolean;
  aliases?: string[];
  description?: string;
  refSyntax?: string;
  examples?: string[];
};

export interface CapabilitySearchResult {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  results: Array<
    | (BaseItem & { tool: "search"; capability: SearchCapabilityResult })
    | (BaseItem & { tool: "fetch"; capability: FetchCapabilityResult })
    | (BaseItem & { tool: "object"; capability: ObjectCapabilityResult })
  >;
}

/** 能力目录显式页码超出范围：消息只含页码与总数，不暴露目录内容或私有配置。 */
export class CapabilityPageError extends Error {
  readonly code = "CAPABILITY_PAGE_OUT_OF_RANGE";
  readonly page: number;
  readonly totalPages: number;
  readonly total: number;

  constructor(page: number, totalPages: number, total: number, unit = "能力") {
    super(`页码 ${page} 超出能力目录范围：共 ${totalPages} 页（${total} 条${unit}）。`);
    this.name = "CapabilityPageError";
    this.page = page;
    this.totalPages = totalPages;
    this.total = total;
  }
}

type ResultItem = CapabilitySearchResult["results"][number];
type CategoryInfo = Pick<CategoryDefinitionEntry, "name" | "description" | "requiresQuery" | "aliases">;
export type CapabilityTool = "fetch" | "search" | "object";

/** 原生商业抓取源的独立元数据；与 FetchProvider 解耦，不要求 match/fetch 实现。 */
export interface NativeFetchCapabilitySource {
  id: string;
  displayName: string;
  description?: string;
  aliases?: readonly string[];
  available: boolean;
  capabilities: readonly FetchCapability[];
}

interface DiscoverInput {
  search?: SourceCatalog;
  fetch?: readonly FetchProvider[];
  nativeFetch?: readonly NativeFetchCapabilitySource[];
  builtinFetch?: readonly FetchCapability[];
  objectPlugins?: ReadonlyMap<string, ObjectPlugin>;
}
interface Candidate {
  item: ResultItem; capKey: string; normalizedSourceId: string; normalizedCombinedId: string;
  fields: string[]; normalizedFields: string[]; sourceIdentities: string[];
  exactId: boolean; score: number; tieBreak?: readonly string[];
}

export interface CapabilityMatchCandidate {
  item: ResultItem;
  capKey: string;
  fields: string[];
  dedupeKey?: string;
  tieBreak?: readonly string[];
}

export interface CapabilityMatchOptions {
  query?: string;
  limit?: number;
  page?: number;
  tool?: CapabilityTool;
  match?: "regex" | "exact" | "fuzzy";
  embeddingProvider?: EmbeddingProvider | null;
  signal?: AbortSignal;
}

const DEFAULT_LIMIT = 10, MAX_LIMIT = 50, MAX_FIELD_CHARS = 2048, MAX_OUTPUT_TEXT_CHARS = 500;
const DEFAULT_PAGE = 1;
const MAX_OUTPUT_ITEMS = 10, MAX_REGEX_CHARS = 256, REGEX_TIMEOUT_MS = 50;
const BUILTIN_FETCH_DISPLAY_NAME = "通用网页抓取";
const REGEX_SCRIPT = `
const regexp = new RegExp(pattern, "iu");
fields.map((row) => row.some((value) => regexp.test(value)));
`;

function normalizeText(value: string): string { return value.normalize("NFKC").toLowerCase(); }
function normalizeLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit)));
}
function normalizePage(page: number | undefined): number {
  if (page === undefined) return DEFAULT_PAGE;
  if (!Number.isSafeInteger(page) || page < DEFAULT_PAGE) {
    throw new RangeError("page 必须为从 1 开始的正整数。");
  }
  return page;
}
function clipText(value: string): string {
  return value.length <= MAX_OUTPUT_TEXT_CHARS ? value : `${value.slice(0, MAX_OUTPUT_TEXT_CHARS - 1)}…`;
}
function boundedText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? clipText(value) : undefined;
}
function boundedList(value: readonly string[] | undefined, maxItems = MAX_OUTPUT_ITEMS): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, maxItems)
    .map(clipText);
  return list.length > 0 ? list : undefined;
}
function optionalField<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;
}
function addField(fields: string[], value: unknown): void {
  if (typeof value !== "string") return;
  const text = value.slice(0, MAX_FIELD_CHARS).trim();
  if (text) fields.push(text);
}
function addListFields(fields: string[], values: readonly string[] | undefined): void {
  for (const value of values ?? []) addField(fields, value);
}

/** 供仓库发现复用同一字段裁剪与清洗规则。 */
export function collectCapabilityMatchFields(
  values: readonly unknown[],
  lists: readonly (readonly string[] | undefined)[] = [],
): string[] {
  const fields: string[] = [];
  for (const value of values) addField(fields, value);
  for (const list of lists) addListFields(fields, list);
  return fields;
}
function categoryDefinition(catalog: SourceCatalog, name: string): CategoryInfo | undefined {
  return catalog.categoryByName.get(name) ??
    catalog.categories.find((entry) => entry.name === name) ??
    nativeCategoryDefinition(name);
}
function firstText(...values: unknown[]): string | undefined {
  return values.map(boundedText).find((text) => text !== undefined);
}
function mergeAliases(capability: { aliases?: readonly string[] }, definition: CategoryInfo | undefined): string[] | undefined {
  return boundedList([...new Set([...(capability.aliases ?? []), ...(definition?.aliases ?? [])])]);
}
function searchCapabilityResult(
  capability: ResolvedSourceCapability,
  definition: CategoryInfo | undefined,
  pluginDescription?: string,
): SearchCapabilityResult {
  return {
    category: capability.category,
    requiresQuery: capability.requiresQuery ?? definition?.requiresQuery ?? true,
    ...optionalField(
      "description",
      firstText(capability.description, pluginDescription, definition?.description),
    ),
    ...optionalField("aliases", mergeAliases(capability, definition)),
    ...optionalField("examples", boundedList(capability.examples)),
  };
}
function fetchCapabilityResult(capability: FetchCapability): FetchCapabilityResult {
  return {
    name: clipText(capability.name),
    ...optionalField("description", boundedText(capability.description)),
    ...optionalField("aliases", boundedList(capability.aliases)),
    ...optionalField("examples", boundedList(capability.examples)),
  };
}
function searchFields(source: SourceDescriptor, capability: ResolvedSourceCapability, definition: CategoryInfo | undefined): string[] {
  const fields: string[] = [];
  for (const value of [
    source.id, source.name, source.displayName, source.description,
    capability.category, definition?.name, definition?.description, capability.description,
  ]) addField(fields, value);
  addListFields(fields, source.aliases);
  addListFields(fields, definition?.aliases);
  addListFields(fields, capability.aliases);
  addListFields(fields, capability.examples);
  return fields;
}
function normalizeSourceIdentities(values: readonly string[]): string[] {
  const keys = values.map(normalizeText).filter((value) => value.length > 0);
  return [...new Set(keys)];
}

function makeCandidate(
  item: ResultItem,
  capKey: string,
  fields: string[],
  sourceIdentities: readonly string[] = [],
  tieBreak?: readonly string[],
): Candidate {
  const combinedId = `${item.sourceId}:${capKey}`;
  const allFields = [...fields, combinedId];
  return {
    item, capKey,
    normalizedSourceId: normalizeText(item.sourceId),
    normalizedCombinedId: normalizeText(combinedId),
    fields: allFields,
    normalizedFields: allFields.map(normalizeText),
    sourceIdentities: normalizeSourceIdentities(sourceIdentities),
    exactId: false,
    score: 0,
    ...(tieBreak !== undefined ? { tieBreak } : {}),
  };
}
function addCandidate(seen: Map<string, Candidate>, candidate: Candidate): void {
  const { item, capKey } = candidate;
  const key = `${item.tool}\u0000${item.sourceId}\u0000${capKey}`;
  if (!seen.has(key)) seen.set(key, candidate);
}
export function isSearchSourceAvailable(source: SourceDescriptor): boolean {
  return source.enabled !== false && source.available === true && !source.skipReason;
}

const CONFIGURED_NAMED_ROUTE_DESCRIPTION = "配置路由类别（未验证上游引擎支持）";

function configuredRequiresQuery(
  internal: ResolvedSourceCapability | undefined,
  definition: CategoryInfo | undefined,
): boolean {
  if (internal !== undefined && internal.requiresQuery !== undefined) {
    return internal.requiresQuery;
  }
  if (definition !== undefined) return definition.requiresQuery;
  return true;
}

function configuredCatalogCapability(
  source: SourceDescriptor,
  catalog: SourceCatalog,
  category: string,
): ResolvedSourceCapability {
  const internal = source.capabilities.find((cap) => cap.category === category);
  const definition = catalog.categoryByName.get(category);
  return {
    category,
    own: internal !== undefined && internal.own,
    requiresQuery: configuredRequiresQuery(internal, definition),
    multiCategory: internal !== undefined && internal.multiCategory,
    description: CONFIGURED_NAMED_ROUTE_DESCRIPTION,
  };
}

/** 具名 SearXNG 子源在公开目录只展示路由配置显式列出的类别；内部调度与召回保留全量能力。 */
function catalogCapabilities(
  source: SourceDescriptor,
  catalog: SourceCatalog,
): readonly ResolvedSourceCapability[] {
  if (source.kind !== "searxng" || !source.parentId) return source.capabilities;
  const categories = source.configuredRoutingCategories ?? [];
  return categories.map((category) => configuredCatalogCapability(source, catalog, category));
}

function addSearchSource(source: SourceDescriptor, catalog: SourceCatalog, seen: Map<string, Candidate>): void {
  const description = boundedText(source.description);
  const displayName = clipText(source.displayName || source.id);
  const available = isSearchSourceAvailable(source);
  const pluginDescription = source.pluginId ? description : undefined;
  for (const capability of catalogCapabilities(source, catalog)) {
    const definition = categoryDefinition(catalog, capability.category);
    const item = {
      tool: "search", sourceId: source.id, displayName,
      ...optionalField("description", description), available,
      capability: searchCapabilityResult(capability, definition, pluginDescription),
    } as ResultItem;
    addCandidate(seen, makeCandidate(
      item, capability.category, searchFields(source, capability, definition),
      sourceIdentityFields(source),
    ));
  }
}
function checkHook(hook: FetchProvider["enabled"], provider: FetchProvider): boolean {
  if (!hook) return true;
  try {
    return hook.call(provider, {}) !== false;
  } catch {
    return false;
  }
}

function addFetchCapabilities(
  sourceId: string, displayName: string, description: string | undefined,
  available: boolean, sourceFields: unknown[], capabilities: readonly FetchCapability[],
  sourceIdentities: readonly string[], seen: Map<string, Candidate>,
): void {
  for (const capability of capabilities ?? []) {
    const item = {
      tool: "fetch", sourceId, displayName,
      ...optionalField("description", description), available,
      capability: fetchCapabilityResult(capability),
    } as ResultItem;
    const fields: string[] = [];
    for (const value of sourceFields) addField(fields, value);
    addField(fields, capability.name);
    addField(fields, capability.description);
    addListFields(fields, capability.aliases);
    addListFields(fields, capability.examples);
    addCandidate(seen, makeCandidate(item, capability.name, fields, sourceIdentities));
  }
}

export function isFetchProviderAvailable(provider: FetchProvider): boolean {
  const enabled = checkHook(provider.enabled, provider);
  const available = checkHook(provider.available, provider);
  return enabled && available;
}
function addFetchProvider(provider: FetchProvider, seen: Map<string, Candidate>): void {
  const aliases = provider.aliases ?? [];
  addFetchCapabilities(
    provider.id, clipText(provider.displayName || provider.id), boundedText(provider.description),
    isFetchProviderAvailable(provider),
    [provider.id, provider.displayName, provider.description, ...aliases],
    provider.capabilities ?? [], [provider.id, provider.displayName, ...aliases], seen,
  );
}

function addNativeFetchSource(source: NativeFetchCapabilitySource, seen: Map<string, Candidate>): void {
  const aliases = source.aliases ?? [];
  addFetchCapabilities(
    source.id, clipText(source.displayName || source.id), boundedText(source.description),
    source.available === true,
    [source.id, source.displayName, source.description, ...aliases],
    source.capabilities ?? [], [source.id, source.displayName, ...aliases], seen,
  );
}

function addFetchSources(input: DiscoverInput, seen: Map<string, Candidate>): void {
  for (const provider of input.fetch ?? []) addFetchProvider(provider, seen);
  for (const source of input.nativeFetch ?? []) addNativeFetchSource(source, seen);
  addFetchCapabilities(
    BUILTIN_FETCH_SOURCE_ID, BUILTIN_FETCH_DISPLAY_NAME, undefined, true,
    [BUILTIN_FETCH_SOURCE_ID, BUILTIN_FETCH_DISPLAY_NAME], input.builtinFetch ?? [],
    [BUILTIN_FETCH_SOURCE_ID, BUILTIN_FETCH_DISPLAY_NAME], seen,
  );
}

/** 未限定 tool 时包含全部目录；指定后只包含对应工具。 */
export function includesTool(selected: CapabilityTool | undefined, expected: CapabilityTool): boolean {
  return selected === undefined || selected === expected;
}

function objectCapabilityResult(definition: ExtensionObjectDefinition): ObjectCapabilityResult {
  return {
    type: definition.type,
    searchable: definition.searchable === true,
    ...optionalField("aliases", boundedList(definition.aliases)),
    ...optionalField("description", boundedText(definition.description)),
    ...optionalField("refSyntax", boundedText(definition.ref_syntax)),
    ...optionalField("examples", boundedList(definition.examples)),
  };
}

function objectFields(plugin: ObjectPlugin, definition: ExtensionObjectDefinition): string[] {
  const fields: string[] = [];
  for (const value of [
    plugin.pluginId, plugin.displayName, plugin.description,
    definition.type, definition.description, definition.ref_syntax,
  ]) addField(fields, value);
  addListFields(fields, definition.aliases);
  addListFields(fields, definition.examples);
  return fields;
}

function addObjectPlugin(plugin: ObjectPlugin, seen: Map<string, Candidate>): void {
  const displayName = clipText(plugin.displayName || plugin.pluginId);
  const description = boundedText(plugin.description);
  for (const definition of plugin.objects) {
    const type = definition.type;
    if (type.trim().length === 0) continue;
    const item: ResultItem = {
      tool: "object", sourceId: plugin.pluginId, displayName,
      ...optionalField("description", description), available: plugin.available !== false,
      capability: objectCapabilityResult(definition),
    };
    addCandidate(seen, makeCandidate(
      item, type, objectFields(plugin, definition),
      [plugin.pluginId, plugin.displayName ?? ""],
    ));
  }
}

function addObjectPlugins(input: DiscoverInput, seen: Map<string, Candidate>): void {
  for (const plugin of input.objectPlugins?.values() ?? []) addObjectPlugin(plugin, seen);
}

function collectCandidates(input: DiscoverInput, tool: CapabilityTool | undefined): Candidate[] {
  const seen = new Map<string, Candidate>();
  if (includesTool(tool, "search")) {
    for (const source of input.search?.sources ?? []) addSearchSource(source, input.search!, seen);
  }
  if (includesTool(tool, "fetch")) addFetchSources(input, seen);
  if (includesTool(tool, "object")) addObjectPlugins(input, seen);
  return [...seen.values()];
}

function isExactIdentifier(candidate: Candidate, normalizedQuery: string): boolean {
  return normalizedQuery === candidate.normalizedSourceId ||
    normalizedQuery === candidate.normalizedCombinedId;
}

function matchExact(candidates: Candidate[], normalizedQuery: string): Candidate[] {
  const matches: Candidate[] = [];
  for (const candidate of candidates) {
    if (!candidate.normalizedFields.includes(normalizedQuery)) continue;
    candidate.exactId = isExactIdentifier(candidate, normalizedQuery);
    matches.push(candidate);
  }
  return matches;
}

function matchRegex(candidates: Candidate[], pattern: string): Candidate[] {
  if (pattern.length > MAX_REGEX_CHARS) {
    throw new Error(`正则表达式长度不能超过 ${MAX_REGEX_CHARS} 个字符`);
  }
  const fields = candidates.map((candidate) => candidate.fields);
  const flags = runInNewContext(REGEX_SCRIPT, { pattern, fields }, { timeout: REGEX_TIMEOUT_MS }) as boolean[];
  const normalizedQuery = normalizeText(pattern);
  const matches: Candidate[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    if (flags[index] !== true) continue;
    const candidate = candidates[index]!;
    candidate.exactId = isExactIdentifier(candidate, normalizedQuery);
    matches.push(candidate);
  }
  return matches;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareTieBreak(a: Candidate, b: Candidate): number {
  const left = a.tieBreak ?? [];
  const right = b.tieBreak ?? [];
  const count = Math.min(left.length, right.length);
  for (let index = 0; index < count; index += 1) {
    const diff = compareText(left[index]!, right[index]!);
    if (diff !== 0) return diff;
  }
  return 0;
}

function compareIdentity(a: Candidate, b: Candidate): number {
  return (
    compareText(a.item.sourceId, b.item.sourceId) ||
    compareText(a.capKey, b.capKey) ||
    compareText(a.item.tool, b.item.tool) ||
    compareTieBreak(a, b)
  );
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return Number(b.exactId) - Number(a.exactId) ||
    Number(b.item.available) - Number(a.item.available) ||
    b.score - a.score || compareIdentity(a, b);
}

function addMatchCandidate(
  seen: Map<string, Candidate>,
  input: CapabilityMatchCandidate,
  tool: CapabilityTool | undefined,
): void {
  if (!includesTool(tool, input.item.tool)) return;
  const key = input.dedupeKey ?? `${input.item.tool}\u0000${input.item.sourceId}\u0000${input.capKey}`;
  if (seen.has(key)) return;
  seen.set(key, makeCandidate(input.item, input.capKey, input.fields, [], input.tieBreak));
}

function paginateCandidates(
  matched: readonly Candidate[],
  options: CapabilityMatchOptions,
): CapabilitySearchResult {
  const pageSize = normalizeLimit(options.limit);
  const page = normalizePage(options.page);
  const total = matched.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  if (page > totalPages) throw new CapabilityPageError(page, totalPages, total);
  const offset = (page - 1) * pageSize;
  return {
    page,
    page_size: pageSize,
    total,
    total_pages: totalPages,
    results: matched.slice(offset, offset + pageSize).map((candidate) => candidate.item),
  };
}

function projectCandidates(inputs: readonly CapabilityMatchCandidate[], tool?: CapabilityTool): Candidate[] {
  const seen = new Map<string, Candidate>();
  for (const input of inputs) addMatchCandidate(seen, input, tool);
  return [...seen.values()];
}

interface FuzzyMatch {
  candidates: Candidate[];
  query: string;
  rankings: number[][];
}

function prepareFuzzy(candidates: Candidate[], query: string, normalized: string): FuzzyMatch | Candidate[] {
  // 本地目录精确命中正式来源名或别名时，不能把说明中提及它的其他来源也交给搜索。
  const identities = candidates.filter((candidate) => candidate.sourceIdentities.includes(normalized));
  if (identities.length) return identities;
  for (const candidate of candidates) {
    candidate.exactId = candidate.normalizedSourceId === normalized ||
      normalizeText(candidate.item.adapterId ?? "") === normalized;
  }
  // 已投影的仓库记录保留标识相同或包含该标识的镜像，精确匹配排在前面。
  if (candidates.some((candidate) => candidate.exactId)) {
    return candidates.filter((candidate) => candidate.exactId ||
      candidate.normalizedFields.some((field) => field.includes(normalized)));
  }
  // 统一各路相同分值的先后顺序，也使注册顺序变化时仍能复用索引。
  candidates.sort(compareIdentity);
  for (const candidate of candidates) candidate.exactId = normalizeText(candidate.capKey) === normalized;
  const rankings = lexicalRanks(normalized, candidates.map((candidate) => candidate.normalizedFields));
  return { candidates, query, rankings };
}

/** 先处理完整标识与非模糊模式；只有普通模糊查询需要建索引。 */
function prepareMatch(candidates: Candidate[], options: CapabilityMatchOptions): FuzzyMatch | Candidate[] {
  const query = typeof options.query === "string" ? options.query.trim() : "";
  if (!query) return candidates;
  if (options.match === "regex") return matchRegex(candidates, query);
  const normalized = normalizeText(query);
  const qualified = candidates.filter((candidate) => candidate.normalizedCombinedId === normalized);
  if (qualified.length || !candidates.length) return qualified;
  if (options.match === "exact") return matchExact(candidates, normalized);
  return prepareFuzzy(candidates, query, normalized);
}

function fusedMatches(match: FuzzyMatch): Candidate[] {
  const scores = reciprocalRankFusion(match.rankings);
  return match.candidates.filter((candidate, index) => {
    candidate.score = scores.get(index) ?? 0;
    return candidate.exactId || candidate.score > 0;
  });
}

function sortedMatches(match: FuzzyMatch | Candidate[]): Candidate[] {
  return (Array.isArray(match) ? match : fusedMatches(match)).sort(compareCandidates);
}

async function discover(candidates: Candidate[], options: CapabilityMatchOptions): Promise<Candidate[]> {
  const { embeddingProvider, signal } = options;
  signal?.throwIfAborted();
  const match = prepareMatch(candidates, options);
  if (!Array.isArray(match) && embeddingProvider && !match.candidates.some((candidate) => candidate.exactId)) {
    // 仅提交可检索元数据，排除补入的组合标识以及仓库收据、凭据要求等字段。
    const documents = match.candidates.map(({ fields }) => [...new Set(fields.slice(0, -1))].join("\n"));
    const ranks = await semanticRanks(match.query, documents, embeddingProvider, signal);
    signal?.throwIfAborted();
    match.rankings.push(ranks);
  }
  return sortedMatches(match);
}

/** 同步调用只使用词法检索，保留已投影能力记录的原有调用方式。 */
export function matchCapabilityCandidates(
  inputs: readonly CapabilityMatchCandidate[],
  options: CapabilityMatchOptions = {},
): CapabilitySearchResult {
  const match = prepareMatch(projectCandidates(inputs, options.tool), options);
  return paginateCandidates(sortedMatches(match), options);
}

/** 一次性完成筛选、去重、匹配与排序并返回全量匹配项，供调用方自行分组/分页。 */
export function matchAllCapabilityCandidates(
  inputs: readonly CapabilityMatchCandidate[],
  options: CapabilityMatchOptions = {},
): CapabilitySearchResult["results"] {
  const match = prepareMatch(projectCandidates(inputs, options.tool), options);
  return sortedMatches(match).map((candidate) => candidate.item);
}

/** 适配器聚合须在完整的混合排序结果上执行，不能先在能力层截断。 */
export async function matchAllCapabilityCandidatesAsync(
  inputs: readonly CapabilityMatchCandidate[],
  options: CapabilityMatchOptions = {},
): Promise<CapabilitySearchResult["results"]> {
  const matched = await discover(projectCandidates(inputs, options.tool), options);
  return matched.map((candidate) => candidate.item);
}

/** 仓库投影与本地发现共用异步混合检索。 */
export async function matchCapabilityCandidatesAsync(
  inputs: readonly CapabilityMatchCandidate[],
  options: CapabilityMatchOptions = {},
): Promise<CapabilitySearchResult> {
  return paginateCandidates(await discover(projectCandidates(inputs, options.tool), options), options);
}

/** 在本地搜索源与抓取能力目录中检索；结果只含白名单字段。 */
export async function discoverCapabilities(
  input: DiscoverInput = {},
  options: CapabilityMatchOptions = {},
): Promise<CapabilitySearchResult> {
  return paginateCandidates(await discover(collectCandidates(input, options.tool), options), options);
}
