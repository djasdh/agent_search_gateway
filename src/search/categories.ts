/**
 * 类别模型（M-01 / C-01）：网关统一声明原生类别；搜索源通过能力声明认领原生类别
 * 或声明自有类别。这里不保存任何源的调度顺序。
 */

export interface NativeCategoryDefinition {
  /** 规范名（小写）。 */
  name: string;
  /** 面向用户的中文说明。 */
  description: string;
  /** 输入要求：多数类别需要关键词；以图搜图可用图片 URL / image_path。 */
  requiresQuery: boolean;
  /** 可接受的别名（仅用于解析规范名，不合并有语义差异的类别）。 */
  aliases?: readonly string[];
}

/**
 * 首期原生类别清单（D-01）。
 *
 * 保留既有 SearXNG 标准类别与网关以图搜图类别；`science` 与 `academic` 语义不同，
 * 不合并（ADR-0013 决定 CNKI 并入 science，但旧调用 `academic` 仍按原生类别保留透传）。
 */
export const NATIVE_CATEGORIES: readonly NativeCategoryDefinition[] = [
  { name: "general", description: "通用网页搜索", requiresQuery: true },
  { name: "news", description: "新闻资讯", requiresQuery: true },
  { name: "finance", description: "财经与市场", requiresQuery: true },
  { name: "images", description: "图片搜索", requiresQuery: true },
  { name: "videos", description: "视频搜索", requiresQuery: true },
  { name: "science", description: "学术与科研", requiresQuery: true },
  { name: "academic", description: "学术（历史独立类别）", requiresQuery: true },
  { name: "map", description: "地图", requiresQuery: true },
  { name: "music", description: "音乐", requiresQuery: true },
  { name: "it", description: "IT 与技术", requiresQuery: true },
  { name: "files", description: "文件", requiresQuery: true },
  { name: "social_media", description: "社交媒体", requiresQuery: true, aliases: ["social media"] },
  { name: "other", description: "其他", requiresQuery: true },
  { name: "search_by_image", description: "以图搜图", requiresQuery: false },
];

const NATIVE_BY_NAME = new Map<string, NativeCategoryDefinition>();
const NATIVE_ALIASES = new Map<string, string>();
for (const def of NATIVE_CATEGORIES) {
  NATIVE_BY_NAME.set(def.name, def);
  NATIVE_ALIASES.set(def.name, def.name);
  for (const alias of def.aliases ?? []) NATIVE_ALIASES.set(alias.toLowerCase(), def.name);
}

/** 规整类别名（去空白、小写、处理原生别名）；未知类别原样返回小写。 */
export function normalizeCategory(name: string): string {
  const lower = name.trim().toLowerCase();
  return NATIVE_ALIASES.get(lower) ?? lower;
}

export function nativeCategoryDefinition(name: string): NativeCategoryDefinition | undefined {
  return NATIVE_BY_NAME.get(normalizeCategory(name));
}

export function isNativeCategory(name: string): boolean {
  return NATIVE_BY_NAME.has(normalizeCategory(name));
}

export function isKnownNativeAlias(name: string): boolean {
  return NATIVE_ALIASES.has(name.trim().toLowerCase());
}

export interface ParsedCategoryToken {
  /** 规范化后的类别名。 */
  category: string;
  /** 原始请求 token（保留大小写，转发 SearXNG 时用）。 */
  raw: string;
  /** 通过 `${sourceId}:${category}` 限定到某个已注册源时的源标识。 */
  sourceId?: string;
}

export interface ParsedCategories {
  tokens: ParsedCategoryToken[];
  /** 去重后的规范化类别名（保持请求顺序）。 */
  normalized: string[];
  /** 限定到的源（若有多个相互冲突的限定则列入 ambiguousSources）。 */
  sourceFilters: string[];
  ambiguousSources: string[];
  /** 是否含非 general 类别（ADR-0008 兼容）。 */
  hasNonGeneral: boolean;
}

function splitRaw(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * 解析请求类别与源限定名（D-02）。
 *
 * 限定格式使用已注册的完整源标识前缀 `${sourceId}:${category}`；源标识本身可能含冒号，
 * 因此按最长前缀匹配，不做短名猜测（冲突短名不自动改归属）。
 */
export function parseCategories(
  value: string | undefined,
  registeredSourceIds: readonly string[] = [],
): ParsedCategories {
  const ids = [...registeredSourceIds].filter((id) => id.length > 0).sort((a, b) => b.length - a.length);
  const tokens: ParsedCategoryToken[] = [];
  for (const raw of splitRaw(value)) {
    const lower = raw.toLowerCase();
    let sourceId: string | undefined;
    let rest = raw;
    for (const id of ids) {
      const prefix = `${id}:`.toLowerCase();
      if (lower.startsWith(prefix)) {
        sourceId = id;
        rest = raw.slice(prefix.length);
        break;
      }
    }
    const category = normalizeCategory(rest);
    if (!category) continue;
    tokens.push({ category, raw, ...(sourceId ? { sourceId } : {}) });
  }
  const normalized: string[] = [];
  for (const token of tokens) {
    if (!normalized.includes(token.category)) normalized.push(token.category);
  }
  const sourceFilters: string[] = [];
  for (const token of tokens) {
    if (token.sourceId && !sourceFilters.includes(token.sourceId)) sourceFilters.push(token.sourceId);
  }
  const ambiguousSources = sourceFilters.length > 1 ? sourceFilters : [];
  return {
    tokens,
    normalized,
    sourceFilters,
    ambiguousSources,
    hasNonGeneral: tokens.some((token) => token.category !== "general"),
  };
}

/** 原始类别列表（保留大小写，不解析限定）——兼容旧调用。 */
export function splitCategoryList(value: string | undefined): string[] {
  return splitRaw(value);
}
