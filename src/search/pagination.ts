import type { SearchDisplay } from "../engines/provider.js";
import { ErrorCodes, withCode } from "../utils/errors.js";
import { publicCandidate, type CleanedResult, type PublicSearchCandidate } from "./clean.js";
import type { SearchPageStore } from "./page-store.js";
import type { SearchFailure, SearchOutcome, SearchParams } from "./service-types.js";

/** 第一页响应级展示元数据；仅保留已校验的四个业务字段，缺省为空数组。 */
export interface SearchPageExtras {
  answers: NonNullable<SearchDisplay["answers"]>;
  corrections: string[];
  suggestions: string[];
  infoboxes: NonNullable<SearchDisplay["infoboxes"]>;
}

interface StoredPage {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  text: string;
  /** 只保存公开候选字段，避免把出处/展示等内部对象持久化。 */
  results: PublicSearchCandidate[];
  /** 保存时结果是否部分完成；旧快照缺省按完整处理。 */
  partial?: boolean;
  /** 本次成功结果的必要提示；随每个分页快照保存，旧快照缺省视为无提示。 */
  warnings?: string[];
  /** 仅第一页保存已校验的响应级展示元数据；其它页不重复写入。 */
  answers?: SearchPageExtras["answers"];
  corrections?: SearchPageExtras["corrections"];
  suggestions?: SearchPageExtras["suggestions"];
  infoboxes?: SearchPageExtras["infoboxes"];
}

function emptyPageExtras(): SearchPageExtras {
  return { answers: [], corrections: [], suggestions: [], infoboxes: [] };
}

function projectAnswer(value: unknown): SearchPageExtras["answers"][number] | undefined {
  if (typeof value === "string") return value;
  if (!isPlainRecord(value) || typeof value.answer !== "string") return undefined;
  return typeof value.url === "string"
    ? { answer: value.answer, url: value.url }
    : { answer: value.answer };
}

function projectStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function projectInfoboxUrl(value: unknown): { title?: string; url?: string } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const url: { title?: string; url?: string } = {};
  if (typeof value.title === "string") url.title = value.title;
  if (typeof value.url === "string") url.url = value.url;
  return url;
}

function projectInfobox(value: unknown): SearchPageExtras["infoboxes"][number] | undefined {
  if (!isPlainRecord(value)) return undefined;
  const infobox: SearchPageExtras["infoboxes"][number] = {};
  if (typeof value.infobox === "string") infobox.infobox = value.infobox;
  if (typeof value.content === "string") infobox.content = value.content;
  if (Array.isArray(value.urls)) {
    const urls = value.urls
      .map(projectInfoboxUrl)
      .filter((item): item is { title?: string; url?: string } => item !== undefined);
    infobox.urls = urls;
  }
  return infobox;
}

/** 仅投影四个已校验业务字段，不透传 display.items、内部调度或诊断数据。 */
export function projectPageExtras(display: unknown): SearchPageExtras {
  if (!isPlainRecord(display)) return emptyPageExtras();
  const answers = Array.isArray(display.answers)
    ? display.answers
      .map(projectAnswer)
      .filter((item): item is SearchPageExtras["answers"][number] => item !== undefined)
    : [];
  const infoboxes = Array.isArray(display.infoboxes)
    ? display.infoboxes
      .map(projectInfobox)
      .filter((item): item is SearchPageExtras["infoboxes"][number] => item !== undefined)
    : [];
  return {
    answers,
    corrections: projectStringList(display.corrections),
    suggestions: projectStringList(display.suggestions),
    infoboxes,
  };
}

function failure(code: NonNullable<SearchOutcome["code"]>, message: string): SearchFailure<PublicSearchCandidate> {
  return { ok: false, code, text: withCode(code, message) };
}

type SearchPagination = NonNullable<SearchOutcome["pagination"]>;

/** 统一分页页尾，分页快照与按字段展示共用同一格式。 */
export function paginationFooter(pagination: SearchPagination): string {
  const { search_id, page, page_size, total, total_pages } = pagination;
  return `搜索 ID：\`${search_id}\` · 第 ${page}/${total_pages} 页 · 共 ${total} 条 · 每页 ${page_size} 条 · 有效期 7 天`;
}

function present(search_id: string, stored: StoredPage): SearchOutcome<PublicSearchCandidate> {
  const { text, results, page, total_pages, page_size, total } = stored;
  const partial = stored.partial === true;
  const extras = page === 1 ? projectPageExtras(stored) : emptyPageExtras();
  const pagination: SearchPagination = {
    search_id,
    page,
    page_size,
    total,
    total_pages,
    partial,
    ...extras,
  };
  return {
    ok: true,
    // 分页读取只暴露公开候选；MCP 只交付 text，Python 桥接收取同一投影。
    results,
    text: `${text}\n\n${paginationFooter(pagination)}`,
    partial,
    pagination,
    warnings: stored.warnings ?? [],
  };
}

/** 冻结同一次召回的顺序和页宽；保存每页渲染结果，重启后无需重建来源或重排。 */
export function saveSearchPages(
  store: SearchPageStore,
  ranked: CleanedResult[],
  pageSize: number,
  render: (results: CleanedResult[], offset: number) => string,
  partial?: boolean,
  display?: SearchDisplay,
  warnings?: readonly string[],
): SearchOutcome<PublicSearchCandidate> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    return failure(ErrorCodes.SEARCH_INVALID, "每页条数必须是正整数。");
  }
  const total = ranked.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const firstExtras = projectPageExtras(display);
  const makePage = (page: number): StoredPage => {
    const offset = (page - 1) * pageSize;
    const pageResults = ranked.slice(offset, offset + pageSize);
    return {
      page,
      page_size: pageSize,
      total,
      total_pages: totalPages,
      ...(page === 1 ? firstExtras : {}),
      results: pageResults.map(publicCandidate),
      text: render(pageResults, offset),
      partial,
      warnings: [...(warnings ?? [])],
    };
  };
  const first = makePage(1);
  const pages = [JSON.stringify(first)];
  for (let page = 2; page <= totalPages; page++) pages.push(JSON.stringify(makePage(page)));
  try {
    const searchId = store.save(pages);
    if (typeof searchId !== "string" || searchId.length === 0) {
      throw new Error("搜索结果存储未返回有效 ID");
    }
    return present(searchId, first);
  } catch {
    return failure(ErrorCodes.SEARCH_PAGE_STORAGE, "保存搜索结果失败，请检查网关数据目录和磁盘空间。");
  }
}

function isPageRequest(params: SearchParams): boolean {
  const allowed = new Set(["query", "page", "signal"]);
  return typeof params.query === "string" && params.query.trim().length > 0 &&
    Number.isSafeInteger(params.page) && Number(params.page) > 0 &&
    Object.entries(params).every(([key, value]) => value === undefined || allowed.has(key));
}

function isIntAtLeast(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PAGE_NUMBER_FIELDS: ReadonlyArray<readonly [keyof StoredPage, number]> = [
  ["page", 1],
  ["page_size", 1],
  ["total", 0],
  ["total_pages", 1],
];

const EXTRA_FIELDS = ["answers", "corrections", "suggestions", "infoboxes"] as const;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function hasValidOptionalFields(value: Record<string, unknown>): boolean {
  return (value.partial === undefined || typeof value.partial === "boolean") &&
    (value.warnings === undefined || isStringArray(value.warnings)) &&
    EXTRA_FIELDS.every((key) => value[key] === undefined || Array.isArray(value[key]));
}

function isStoredPage(value: unknown): value is StoredPage {
  if (!isPlainRecord(value)) return false;
  return PAGE_NUMBER_FIELDS.every(([key, minimum]) => isIntAtLeast(value[key], minimum)) &&
    typeof value.text === "string" &&
    Array.isArray(value.results) &&
    hasValidOptionalFields(value);
}

/** 只有显式 page 进入此路径；任何读取失败都不能回退到一次新的付费查询。 */
export function readSearchPage(store: SearchPageStore | undefined, params: SearchParams): SearchOutcome<PublicSearchCandidate> {
  if (!isPageRequest(params)) {
    return failure(ErrorCodes.SEARCH_INVALID, "翻页只接受 query（搜索 ID）和 page（从 1 开始的整数）。");
  }
  if (!store) return failure(ErrorCodes.SEARCH_PAGE_STORAGE, "当前宿主未启用搜索结果存储。");
  const id = params.query.trim();
  try {
    const raw = store.read(id, params.page!);
    if (raw === undefined) {
      return failure(ErrorCodes.SEARCH_PAGE_NOT_FOUND, "搜索 ID 不存在或已过期（有效期 7 天），请重新搜索。");
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isStoredPage(parsed)) {
      return failure(ErrorCodes.SEARCH_PAGE_STORAGE, "读取已保存的搜索结果失败，请检查网关数据目录或稍后重试。");
    }
    return present(id, parsed);
  } catch (error) {
    if (error instanceof RangeError) return failure(ErrorCodes.SEARCH_PAGE_OUT_OF_RANGE, "页码超出搜索结果范围。");
    return failure(ErrorCodes.SEARCH_PAGE_STORAGE, "读取已保存的搜索结果失败，请检查网关数据目录或稍后重试。");
  }
}
