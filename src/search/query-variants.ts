/** 查询变体：显式 variants 优先，match=fuzzy 时补充安全的有限自动变体。 */
export const MAX_QUERY_VARIANTS = 3;
export const MAX_AUTO_VARIANT_INPUT = 4096;

const SEARCH_OPERATORS = new Set([
  "site",
  "inurl",
  "allinurl",
  "intitle",
  "allintitle",
  "intext",
  "allintext",
  "filetype",
  "ext",
  "before",
  "after",
  "source",
  "lang",
  "cache",
  "related",
  "define",
]);
const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico"];

export type VariantValidation =
  | { ok: true; variants: string[] }
  | { ok: false; message: string };

/** 校验显式 variants：最多 3 项，每项为非空字符串；保留去首尾空白后的值。 */
export function validateVariants(value: unknown): VariantValidation {
  if (value === undefined) return { ok: true, variants: [] };
  if (!Array.isArray(value) || value.length > MAX_QUERY_VARIANTS) {
    return { ok: false, message: `variants 必须是最多 ${MAX_QUERY_VARIANTS} 项的非空字符串数组。` };
  }
  const variants: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      return { ok: false, message: "variants 每项必须是非空字符串。" };
    }
    variants.push(item.trim());
  }
  return { ok: true, variants };
}

const BOOLEAN_OPERATORS = new Set(["and", "or", "not"]);
const PROTOCOL_RELATIVE_URL = /(?:^|\s)\/\/[^\s/]/u;
const HYPHEN_SEPARATORS = /[-_\u2010\u2011]+/gu;

function hasUrlLike(query: string): boolean {
  const lower = query.toLowerCase();
  return (
    lower.includes("://") ||
    lower.includes("www.") ||
    lower.includes("data:") ||
    PROTOCOL_RELATIVE_URL.test(lower)
  );
}

function hasImageLike(query: string): boolean {
  const lower = query.toLowerCase();
  return IMAGE_EXTENSIONS.some((extension) => lower.includes(extension));
}

function hasOperatorSyntax(token: string): boolean {
  return (
    token.includes('"') ||
    token.includes("(") ||
    token.includes(")") ||
    token.includes("|") ||
    token.startsWith("+") ||
    token.startsWith("-")
  );
}

function hasOperatorPrefix(lower: string): boolean {
  const colon = lower.indexOf(":");
  return colon > 0 && SEARCH_OPERATORS.has(lower.slice(0, colon));
}

function isOperatorToken(raw: string): boolean {
  const lower = raw.toLowerCase();
  if (hasOperatorSyntax(raw) || hasOperatorPrefix(lower)) return true;
  return BOOLEAN_OPERATORS.has(lower);
}

function hasSearchOperator(query: string): boolean {
  return query.toLowerCase().split(/\s+/u).some(isOperatorToken);
}

function isProtectedQuery(normalized: string): boolean {
  if (normalized.includes("@")) return true;
  return (
    hasUrlLike(normalized) || hasImageLike(normalized) || hasSearchOperator(normalized)
  );
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function autoVariantCandidates(query: string): string[] {
  if (query.length > MAX_AUTO_VARIANT_INPUT) return [];
  const nfkc = query.normalize("NFKC");
  if (isProtectedQuery(nfkc)) return [];
  const collapsed = collapseWhitespace(nfkc);
  const separated = collapseWhitespace(nfkc.replace(HYPHEN_SEPARATORS, " "));
  return [nfkc, collapsed, separated];
}

function appendUnique(list: string[], value: string, base: string, max: number): void {
  if (list.length >= max) return;
  if (!value || value === base || list.includes(value)) return;
  list.push(value);
}

export interface QueryVariantInput {
  query: string;
  explicit: readonly string[];
  fuzzy: boolean;
  /** 图片/反图等场景不生成自动变体。 */
  allowAuto: boolean;
}

/** 返回实际检索序列：原文第一，随后显式 variants，再由自动变体补足到 3 个额外查询。 */
export function resolveQueryVariants(input: QueryVariantInput): string[] {
  const base = input.query;
  const extras: string[] = [];
  for (const variant of input.explicit) appendUnique(extras, variant, base, MAX_QUERY_VARIANTS);
  if (input.fuzzy && input.allowAuto) {
    for (const candidate of autoVariantCandidates(base)) {
      appendUnique(extras, candidate, base, MAX_QUERY_VARIANTS);
    }
  }
  return [base, ...extras];
}
