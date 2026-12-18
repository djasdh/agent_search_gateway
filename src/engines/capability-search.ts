/**
 * 能力检索：在内存中的源目录上按名称、别名、类别、描述与示例匹配能力项。
 *
 * 纯只读函数：不调用 provider/runtime、不改写目录；结果只输出安全白名单字段。
 * 匹配使用 NFKC + 小写归一化、中文子串、跨字段多词 AND 与有界中英文拼写容错。
 */

import type {
  CategoryDefinitionEntry,
  SourceCatalog,
  SourceDescriptor,
} from "./source-catalog.js";
import { nativeCategoryDefinition } from "../search/categories.js";

export interface CapabilityMatch {
  sourceId: string;
  displayName: string;
  description?: string;
  category: string;
  descriptionOfCapability?: string;
  examples?: string[];
  requiresQuery: boolean;
  available: boolean;
  [key: string]: unknown;
}

export interface CapabilitySearchResult {
  total: number;
  results: CapabilityMatch[];
  [key: string]: unknown;
}

interface SearchableField {
  text: string;
  weight: number;
}

interface ScoredMatch {
  item: CapabilityMatch;
  available: boolean;
  exactId: boolean;
  score: number;
}

type CategoryInfo = Pick<CategoryDefinitionEntry, "name" | "description" | "requiresQuery" | "aliases">;

const DEFAULT_LIMIT = 10;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;
const MAX_QUERY_CHARS = 512;
const MAX_TERMS = 32;
const MAX_FIELD_CHARS = 2048;
const MAX_FIELD_ITEMS = 64;
const MAX_WORDS = 256;
const MIN_FUZZY_LENGTH = 4;
const MIN_CJK_FUZZY_LENGTH = 3;
const MAX_FUZZY_TERM_CHARS = 32;
const CJK_TERM_RE = /^[\u3400-\u9fff]+$/;
const CJK_RUN_RE = /[\u3400-\u9fff]+/g;
const MAX_OUTPUT_TEXT_CHARS = 500;
const MAX_OUTPUT_EXAMPLES = 10;

const EXACT_FIELD_SCORE = 1000;
const SUBSTRING_SCORE = 300;
const FUZZY_SCORE = 100;
const FUZZY_PENALTY = 10;

const WEIGHT_ID = 100;
const WEIGHT_NAME = 90;
const WEIGHT_ALIAS = 80;
const WEIGHT_CATEGORY = 95;
const WEIGHT_CAP_DESCRIPTION = 60;
const WEIGHT_DESCRIPTION = 50;
const WEIGHT_EXAMPLE = 45;
const WEIGHT_CATEGORY_ALIAS = 75;

function normalizeText(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}

function tokenizeQuery(raw: unknown): { normalized: string; terms: string[] } {
  if (typeof raw !== "string") return { normalized: "", terms: [] };
  const normalized = normalizeText(raw.slice(0, MAX_QUERY_CHARS)).trim();
  if (!normalized) return { normalized: "", terms: [] };
  const terms = normalized
    .split(/[\s,，、;；]+/)
    .filter(Boolean)
    .slice(0, MAX_TERMS);
  return { normalized, terms };
}

function normalizeLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.trunc(limit)));
}

function addField(fields: SearchableField[], value: unknown, weight: number): void {
  if (typeof value !== "string") return;
  const text = normalizeText(value.slice(0, MAX_FIELD_CHARS)).trim();
  if (!text) return;
  fields.push({ text, weight });
}

function addListFields(
  fields: SearchableField[],
  values: readonly string[] | undefined,
  weight: number,
): void {
  if (!Array.isArray(values)) return;
  for (const value of values.slice(0, MAX_FIELD_ITEMS)) addField(fields, value, weight);
}

function fromCategoryMap(
  catalog: SourceCatalog,
  name: string,
): CategoryDefinitionEntry | undefined {
  if (!catalog.categoryByName) return undefined;
  return catalog.categoryByName.get(name);
}

function fromCategoryList(
  catalog: SourceCatalog,
  name: string,
): CategoryDefinitionEntry | undefined {
  if (!Array.isArray(catalog.categories)) return undefined;
  return catalog.categories.find((entry) => entry.name === name);
}

function categoryDefinition(
  catalog: SourceCatalog,
  name: string,
): CategoryInfo | undefined {
  return fromCategoryMap(catalog, name) ?? fromCategoryList(catalog, name) ?? nativeCategoryDefinition(name);
}

function buildFields(
  source: SourceDescriptor,
  cap: SourceDescriptor["capabilities"][number],
  definition: CategoryInfo | undefined,
  description: string | undefined,
): SearchableField[] {
  const fields: SearchableField[] = [];
  addField(fields, source.id, WEIGHT_ID);
  addField(fields, source.name, WEIGHT_NAME);
  addField(fields, source.displayName, WEIGHT_NAME);
  addListFields(fields, source.aliases, WEIGHT_ALIAS);
  addField(fields, description, WEIGHT_DESCRIPTION);
  addField(fields, cap.category, WEIGHT_CATEGORY);
  addField(fields, definition?.name, WEIGHT_CATEGORY);
  addListFields(fields, definition?.aliases, WEIGHT_CATEGORY_ALIAS);
  addField(fields, definition?.description, WEIGHT_DESCRIPTION);
  addField(fields, cap.description, WEIGHT_CAP_DESCRIPTION);
  addListFields(fields, cap.examples, WEIGHT_EXAMPLE);
  return fields;
}

function isTransposition(a: string, b: string, i: number, j: number): boolean {
  return i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
}

/** 限制最大编辑距离的 OSA（相邻换位记 1）；超限提前返回 max + 1。 */
function boundedDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = Number(a[i - 1] !== b[j - 1]);
      let value = Math.min(prev[j]! + 1, current[j - 1]! + 1, prev[j - 1]! + cost);
      if (isTransposition(a, b, i, j)) value = Math.min(value, prev2[j - 2]! + 1);
      current[j] = value;
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = current;
  }
  return prev[b.length]!;
}

function latinFuzzyLimit(term: string): number {
  if (term.length < MIN_FUZZY_LENGTH || term.length > MAX_FUZZY_TERM_CHARS) return 0;
  return term.length >= 7 ? 2 : 1;
}

function isCjkTerm(term: string): boolean {
  if (term.length < MIN_CJK_FUZZY_LENGTH || term.length > MAX_FUZZY_TERM_CHARS) return false;
  return CJK_TERM_RE.test(term);
}

function fuzzyLimit(term: string): number {
  if (/^[a-z][a-z0-9]*$/.test(term)) return latinFuzzyLimit(term);
  if (isCjkTerm(term)) return 1;
  return 0;
}

function fieldWords(text: string): string[] {
  return text.slice(0, MAX_FIELD_CHARS).match(/[a-z0-9]+/g)?.slice(0, MAX_WORDS) ?? [];
}

function wordEligible(word: string, term: string, limit: number): boolean {
  // 容错额度由查询词长度决定（见 latinFuzzyLimit）；字段词只需落在编辑距离可达的长度窗口内。
  // 不能对字段词另设最小长度，否则 4 字查询词无法通过 1 次插入/删除命中 3 字段词。
  return Math.abs(word.length - term.length) <= limit;
}

function closestWordDistance(text: string, term: string, limit: number): number {
  let best = limit + 1;
  for (const word of fieldWords(text)) {
    if (!wordEligible(word, term, limit)) continue;
    const distance = boundedDistance(term, word, limit);
    if (distance <= limit && distance < best) best = distance;
  }
  return best;
}

function suffixEqual(a: string, b: string, start: number): boolean {
  for (let offset = start; offset < a.length; offset++) {
    if (a[offset] !== b[offset]) return false;
  }
  return true;
}

function firstMismatch(a: string, b: string): number {
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return index;
  }
  return -1;
}

function sameLengthSingleEdit(a: string, b: string): boolean {
  const at = firstMismatch(a, b);
  if (at < 0) return true;
  if (suffixEqual(a, b, at + 1)) return true;
  if (at + 1 >= a.length) return false;
  const swapped = a[at] === b[at + 1] && a[at + 1] === b[at];
  return swapped && suffixEqual(a, b, at + 2);
}

function oneExtraChar(a: string, b: string): boolean {
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (skipped) return false;
    skipped = true;
    i++;
  }
  return true;
}

function singleEditApart(a: string, b: string): boolean {
  if (a.length === b.length) return sameLengthSingleEdit(a, b);
  if (a.length === b.length + 1) return oneExtraChar(a, b);
  if (b.length === a.length + 1) return oneExtraChar(b, a);
  return false;
}

function windowSizes(length: number, limit: number): number[] {
  const sizes: number[] = [];
  // 查询词已达 CJK 容错门槛；候选窗口只需在 1 次编辑可达范围内，
  // 不能再按 MIN_CJK_FUZZY_LENGTH 排除更短的字段片段（否则 3 字查询词漏掉 2 字段词）。
  const minSize = Math.max(1, length - limit);
  for (let size = minSize; size <= length + limit; size++) sizes.push(size);
  return sizes;
}

function scanWindows(text: string, term: string, size: number, fallback: number): number {
  for (let start = 0; start + size <= text.length; start++) {
    if (singleEditApart(term, text.slice(start, start + size))) return 1;
  }
  return fallback;
}

function cjkRuns(text: string): string[] {
  return text.match(CJK_RUN_RE)?.slice(0, MAX_WORDS) ?? [];
}

function closestWindowDistance(text: string, term: string, limit: number): number {
  const sizes = windowSizes(term.length, limit);
  for (const run of cjkRuns(text)) {
    for (const size of sizes) {
      const hit = scanWindows(run, term, size, limit + 1);
      if (hit <= limit) return hit;
    }
  }
  return limit + 1;
}

function fuzzyDistance(text: string, term: string): number | undefined {
  const limit = fuzzyLimit(term);
  if (limit === 0) return undefined;
  const best = isCjkTerm(term)
    ? closestWindowDistance(text, term, limit)
    : closestWordDistance(text, term, limit);
  return best <= limit ? best : undefined;
}

function fieldMatchScore(term: string, field: SearchableField): number {
  if (field.text === term) return EXACT_FIELD_SCORE + field.weight;
  if (field.text.includes(term)) return SUBSTRING_SCORE + field.weight;
  const fuzzy = fuzzyDistance(field.text, term);
  if (fuzzy === undefined) return 0;
  return FUZZY_SCORE + field.weight - fuzzy * FUZZY_PENALTY;
}

function scoreTerms(terms: readonly string[], fields: readonly SearchableField[]): number | undefined {
  let total = 0;
  for (const term of terms) {
    let best = 0;
    for (const field of fields) {
      const score = fieldMatchScore(term, field);
      if (score > best) best = score;
    }
    if (best === 0) return undefined;
    total += best;
  }
  return total;
}

function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1)}…`;
}

function boundedText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.trim().length === 0) return undefined;
  return clipText(value, MAX_OUTPUT_TEXT_CHARS);
}

function optionalExamples(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, MAX_OUTPUT_EXAMPLES)
    .map((item) => clipText(item, MAX_OUTPUT_TEXT_CHARS));
  return list.length > 0 ? list : undefined;
}

function isSourceAvailable(source: SourceDescriptor): boolean {
  return source.enabled !== false && source.available === true && !source.skipReason;
}

function resolveRequiresQuery(
  cap: SourceDescriptor["capabilities"][number],
  definition: CategoryInfo | undefined,
): boolean {
  if (typeof cap.requiresQuery === "boolean") return cap.requiresQuery;
  return definition?.requiresQuery ?? true;
}

function safeDisplayName(source: SourceDescriptor): string {
  const value = typeof source.displayName === "string" && source.displayName
    ? source.displayName
    : source.id;
  return clipText(value, MAX_OUTPUT_TEXT_CHARS);
}

function buildMatchItem(
  source: SourceDescriptor,
  cap: SourceDescriptor["capabilities"][number],
  definition: CategoryInfo | undefined,
  description: string | undefined,
): CapabilityMatch {
  const item: CapabilityMatch = {
    sourceId: source.id,
    displayName: safeDisplayName(source),
    category: cap.category,
    requiresQuery: resolveRequiresQuery(cap, definition),
    available: isSourceAvailable(source),
  };
  const sourceDesc = boundedText(description);
  if (sourceDesc !== undefined) item.description = sourceDesc;
  const capDesc = boundedText(cap.description) ?? boundedText(definition?.description);
  if (capDesc !== undefined) item.descriptionOfCapability = capDesc;
  const examples = optionalExamples(cap.examples);
  if (examples !== undefined) item.examples = examples;
  return item;
}

function isExactPair(source: SourceDescriptor, category: string, normalizedQuery: string): boolean {
  return normalizedQuery === normalizeText(`${source.id}:${category}`);
}

function isExactId(source: SourceDescriptor, category: string, normalizedQuery: string): boolean {
  if (normalizedQuery === normalizeText(source.id)) return true;
  return isExactPair(source, category, normalizedQuery);
}

function matchCapability(
  catalog: SourceCatalog,
  source: SourceDescriptor,
  cap: SourceDescriptor["capabilities"][number],
  normalizedQuery: string,
  terms: readonly string[],
): ScoredMatch | undefined {
  const definition = categoryDefinition(catalog, cap.category);
  const description = source.description;
  const exactPair = terms.length > 0 && isExactPair(source, cap.category, normalizedQuery);
  let score = exactPair ? EXACT_FIELD_SCORE + WEIGHT_ID : 0;
  if (terms.length > 0 && !exactPair) {
    const fields = buildFields(source, cap, definition, description);
    const matched = scoreTerms(terms, fields);
    if (matched === undefined) return undefined;
    score = matched;
  }
  return {
    item: buildMatchItem(source, cap, definition, description),
    available: isSourceAvailable(source),
    exactId: terms.length > 0 && isExactId(source, cap.category, normalizedQuery),
    score,
  };
}

function collectSourceMatches(
  catalog: SourceCatalog,
  source: SourceDescriptor,
  query: { normalized: string; terms: string[] },
  seen: Set<string>,
  matches: ScoredMatch[],
): void {
  for (const cap of source.capabilities ?? []) {
    if (!cap || typeof cap.category !== "string") continue;
    const key = `${source.id}\u0000${cap.category}`;
    if (seen.has(key)) continue;
    const match = matchCapability(catalog, source, cap, query.normalized, query.terms);
    if (!match) continue;
    seen.add(key);
    matches.push(match);
  }
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareMatches(a: ScoredMatch, b: ScoredMatch): number {
  const availability = Number(b.available) - Number(a.available);
  if (availability !== 0) return availability;
  const exact = Number(b.exactId) - Number(a.exactId);
  if (exact !== 0) return exact;
  if (a.score !== b.score) return b.score - a.score;
  const bySource = compareText(a.item.sourceId, b.item.sourceId);
  if (bySource !== 0) return bySource;
  return compareText(a.item.category, b.item.category);
}

/** 在源目录中检索能力项；空白 query 返回全部能力的稳定清单。 */
export function searchCapabilities(
  catalog: SourceCatalog,
  query?: string,
  limit?: number,
): CapabilitySearchResult {
  const parsed = tokenizeQuery(query);
  const seen = new Set<string>();
  const matches: ScoredMatch[] = [];
  const sources = Array.isArray(catalog?.sources) ? catalog.sources : [];
  for (const source of sources) {
    if (!source) continue;
    collectSourceMatches(catalog, source, parsed, seen, matches);
  }
  matches.sort(compareMatches);
  return {
    total: matches.length,
    results: matches.slice(0, normalizeLimit(limit)).map((entry) => entry.item),
  };
}
