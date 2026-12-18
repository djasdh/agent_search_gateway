/** `match:"fuzzy"` 时按本地能力目录解析显式 engines / categories。 */
import Fuse from "fuse.js";
import {
  lookupSource,
  type SourceCatalog,
  type SourceDescriptor,
} from "../engines/source-catalog.js";
import { normalizeCategory } from "./categories.js";
import { splitList } from "./service-helpers.js";
import type { SearchParams } from "./service-types.js";

type Resolved = { ok: true; value: string } | { ok: false; message: string };

type FieldResult =
  | { ok: true; value: string | undefined }
  | { ok: false; message: string };

interface MatchDoc<T> {
  item: T;
  fields: string[];
}

interface CategoryCandidate {
  name: string;
  fields: string[];
}

export type FuzzySelection =
  | { ok: true; params: SearchParams }
  | { ok: false; message: string };

const FUZZY_OPTIONS = {
  keys: ["fields"],
  useTokenSearch: true,
  tokenMatch: "all" as const,
  ignoreLocation: true,
  threshold: 0.34,
  includeScore: true,
  isCaseSensitive: false,
};

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function normalizeText(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}

function fuzzyMatch<T>(
  items: readonly T[],
  fieldsOf: (item: T) => readonly string[],
  query: string,
): T[] {
  if (items.length === 0) return [];
  const terms = normalizeText(query).split(/\s+/u).filter((term) => term.length > 0);
  if (terms.length === 0) return [];
  const docs: MatchDoc<T>[] = items.map((item) => ({
    item,
    fields: fieldsOf(item).map(normalizeText).filter((field) => field.length > 0),
  }));
  const fuse = new Fuse(docs, FUZZY_OPTIONS);
  return fuse.search(unique(terms).join(" ")).map((hit) => hit.item.item);
}

function engineFields(source: SourceDescriptor): string[] {
  return [source.id, source.name, source.displayName, ...source.aliases];
}

function resolveEngineToken(catalog: SourceCatalog, token: string): Resolved {
  const exact = lookupSource(catalog, token);
  if (exact.ok) return { ok: true, value: exact.source.id };
  if (exact.reason === "ambiguous") {
    return {
      ok: false,
      message: `显式指定的源 ${token} 有歧义：${exact.matches.join(", ")}`,
    };
  }
  const sources = fuzzyMatch(catalog.sources, engineFields, token);
  const ids = unique(sources.map((source) => source.id));
  if (ids.length === 1) return { ok: true, value: ids[0]! };
  if (ids.length > 1) {
    return {
      ok: false,
      message: `显式指定的源 ${token} 模糊匹配有歧义：${ids.join(", ")}`,
    };
  }
  return {
    ok: false,
    message: `显式指定的源 ${token} 在能力目录中没有匹配`,
  };
}

function splitCategorySource(
  catalog: SourceCatalog,
  token: string,
): { sourceId?: string; rest: string } {
  const lower = token.toLowerCase();
  const ids = [...catalog.byId.keys()].sort((a, b) => b.length - a.length);
  for (const id of ids) {
    const prefix = `${id.toLowerCase()}:`;
    if (lower.startsWith(prefix)) {
      return { sourceId: id, rest: token.slice(prefix.length) };
    }
  }
  return { rest: token };
}

function isKnownCategory(catalog: SourceCatalog, category: string): boolean {
  const normalized = normalizeCategory(category);
  return normalized.length > 0 && catalog.categoryByName.has(normalized);
}

function addAliases(
  map: Map<string, Set<string>>,
  name: string,
  aliases: readonly string[] | undefined,
): void {
  const entry = map.get(name) ?? new Set<string>([name]);
  for (const alias of aliases ?? []) {
    if (alias.trim().length > 0) entry.add(alias);
  }
  map.set(name, entry);
}

function categoryCandidatesFrom(
  map: Map<string, Set<string>>,
): CategoryCandidate[] {
  return [...map.entries()].map(([name, aliases]) => ({
    name,
    fields: [...aliases],
  }));
}

function allCategoryCandidates(catalog: SourceCatalog): CategoryCandidate[] {
  const map = new Map<string, Set<string>>();
  for (const entry of catalog.categories) {
    addAliases(map, entry.name, entry.aliases);
  }
  for (const source of catalog.sources) {
    for (const capability of source.capabilities) {
      addAliases(map, capability.category, capability.aliases);
    }
  }
  return categoryCandidatesFrom(map);
}

function scopedCategoryCandidates(
  catalog: SourceCatalog,
  sourceId: string,
): CategoryCandidate[] {
  const source = catalog.byId.get(sourceId);
  if (!source) return [];
  const map = new Map<string, Set<string>>();
  for (const capability of source.capabilities) {
    const definition = catalog.categoryByName.get(capability.category);
    addAliases(map, capability.category, [
      ...(capability.aliases ?? []),
      ...(definition?.aliases ?? []),
    ]);
  }
  return categoryCandidatesFrom(map);
}

function categoryCandidatesFor(
  catalog: SourceCatalog,
  sourceId: string | undefined,
): CategoryCandidate[] {
  return sourceId
    ? scopedCategoryCandidates(catalog, sourceId)
    : allCategoryCandidates(catalog);
}

function resolveCategoryToken(catalog: SourceCatalog, token: string): Resolved {
  const { sourceId, rest } = splitCategorySource(catalog, token);
  const category = rest.trim();
  if (!category) return { ok: true, value: token };
  if (isKnownCategory(catalog, category)) return { ok: true, value: token };
  const candidates = categoryCandidatesFor(catalog, sourceId);
  const names = unique(
    fuzzyMatch(candidates, (item) => item.fields, category).map((item) => item.name),
  );
  if (names.length === 1) {
    const canonical = names[0]!;
    return { ok: true, value: sourceId ? `${sourceId}:${canonical}` : canonical };
  }
  if (names.length > 1) {
    return {
      ok: false,
      message: `类别 ${token} 模糊匹配有歧义：${names.join(", ")}`,
    };
  }
  return {
    ok: false,
    message: `类别 ${token} 在能力目录中没有匹配`,
  };
}

function resolveTokens(
  tokens: readonly string[],
  resolve: (token: string) => Resolved,
): Resolved {
  const resolved: string[] = [];
  for (const token of tokens) {
    const item = resolve(token);
    if (!item.ok) return item;
    if (!resolved.includes(item.value)) resolved.push(item.value);
  }
  return { ok: true, value: resolved.join(",") };
}

function resolveField(
  value: string | undefined,
  resolve: (token: string) => Resolved,
  label: string,
): FieldResult {
  if (value === undefined) return { ok: true, value: undefined };
  const tokens = splitList(value);
  if (tokens.length === 0) return { ok: false, message: `${label} 不能为空白` };
  return resolveTokens(tokens, resolve);
}

/** 仅替换 fuzzy 成功解析的显式字段；无匹配/歧义返回失败，不回退默认源。 */
export function resolveFuzzySelection(
  catalog: SourceCatalog,
  params: SearchParams,
): FuzzySelection {
  const engines = resolveField(
    params.engines,
    (token) => resolveEngineToken(catalog, token),
    "engines",
  );
  if (!engines.ok) return engines;
  const categories = resolveField(
    params.categories,
    (token) => resolveCategoryToken(catalog, token),
    "categories",
  );
  if (!categories.ok) return categories;
  let next = params;
  if (engines.value !== undefined) next = { ...next, engines: engines.value };
  if (categories.value !== undefined) next = { ...next, categories: categories.value };
  return { ok: true, params: next };
}
