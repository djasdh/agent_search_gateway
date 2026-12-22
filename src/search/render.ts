import type { SearchDisplay, SearchDisplayItem } from "../engines/provider.js";
import type { CleanedResult } from "./clean.js";
import { resultEngines } from "./fusion.js";

export interface RenderInput {
  query: string;
  offset?: number;
  display?: SearchDisplay;
  maxResultChars?: number;
  results: CleanedResult[];
  latencyMs: number;
  skipped?: number; // 被广告过滤丢弃的数量
  /** 请求条数被系统上限截断时的上限值；有值即说明「已达上限」。 */
  cappedAt?: number;
  /** 截断前的候选总数（去重后）；用于说明「还有更多候选」。 */
  availableCount?: number;
}

function engineLabel(engines: string[]): string {
  return engines.length > 0 ? ` · ${engines.join("/")}` : "";
}

function dateLabel(publishedDate?: string): string {
  if (!publishedDate) return "";
  const d = new Date(publishedDate);
  if (Number.isNaN(d.getTime())) return "";
  return ` · ${d.toISOString().slice(0, 10)}`;
}

function scoreLabel(score?: number): string {
  if (score === undefined) return "";
  return ` · score ${score.toFixed(2)}`;
}

function metaOf(r: CleanedResult, view: SearchDisplayItem): string {
  const engines = view.engines?.length ? view.engines : resultEngines(r);
  return `${engineLabel(engines)}${dateLabel(view.publishedDate)}${scoreLabel(r.fusionScore ?? r.score)}`;
}

function answerText(a: string | { answer: string; url?: string }): string {
  return typeof a === "string" ? a : a.answer ?? "";
}

function answerSourceUrl(a: string | { answer: string; url?: string }): string | undefined {
  if (typeof a !== "object" || a === null) return undefined;
  return a.url || undefined;
}

function renderAnswerItem(a: string | { answer: string; url?: string }): string[] {
  const text = answerText(a);
  const url = answerSourceUrl(a);
  return [text ? `- ${text}` : "", ...(url ? [`  - 来源: ${url}`] : [])];
}

function renderAnswers(answers?: SearchDisplay["answers"]): string[] {
  const list = answers ?? [];
  if (list.length === 0) return [];
  return ["## 直接回答", ...list.flatMap(renderAnswerItem)];
}

function renderCorrections(corrections?: string[]): string[] {
  const list = corrections ?? [];
  if (list.length === 0) return [];
  return ["## 拼写纠正", ...list.map((c) => `- 你是不是想搜「${c}」?`)];
}

function renderSuggestions(suggestions?: string[]): string[] {
  const list = suggestions ?? [];
  if (list.length === 0) return [];
  return ["## 建议", ...list.map((s) => `- ${s}`)];
}

function renderInfoboxUrls(urls?: { title?: string; url?: string }[]): string[] {
  const lines: string[] = [];
  for (const u of urls ?? []) {
    if (u.title && u.url) lines.push(`- [${u.title}](${u.url})`);
  }
  return lines;
}

function renderInfobox(ib: NonNullable<SearchDisplay["infoboxes"]>[number]): string[] {
  const lines: string[] = [];
  if (ib.infobox) lines.push(`## ${ib.infobox}`);
  if (ib.content) lines.push(ib.content);
  lines.push(...renderInfoboxUrls(ib.urls));
  return [lines.join("\n")];
}

function renderInfoboxes(infoboxes?: SearchDisplay["infoboxes"]): string[] {
  const list = infoboxes ?? [];
  return list.flatMap(renderInfobox);
}

function renderMetadata(data: SearchDisplay): string[] {
  return [
    ...renderAnswers(data.answers),
    ...renderCorrections(data.corrections),
    ...renderSuggestions(data.suggestions),
    ...renderInfoboxes(data.infoboxes),
  ];
}

/** markdown 链接/图片题注里需转义的字符（标题可能自带 `[`/`]`）。 */
function escapeLabel(s: string): string {
  return s.replace(/[[\]]/g, (m) => `\\${m}`);
}

function excerpt(text: string, maxResultChars: number): string {
  if (maxResultChars <= 0 || text.length <= maxResultChars) return text;
  return text.slice(0, maxResultChars) + "…";
}

/** 与网页/图片结果已有的 URL 链接指向同一地址时，不再重复显示 web@ 引用。 */
function isDuplicateWebRef(r: CleanedResult): boolean {
  return Boolean(r.url) && r.ref === `web@${r.url}`;
}

/** 普通网页单行的默认 0–0 无信息量；对象结果的显式行范围（含第 1 行）需保留并转一基。 */
function lineRangeLabel(r: CleanedResult): string {
  const [start, end] = r.range;
  if (r.url && start === 0 && end === 0) return "";
  const first = start + 1;
  const last = end + 1;
  return first === last ? `第 ${first} 行` : `第 ${first}–${last} 行`;
}

function locatorOf(r: CleanedResult): string {
  const parts: string[] = [];
  if (!isDuplicateWebRef(r)) parts.push(`\`${r.ref}\``);
  const range = lineRangeLabel(r);
  if (range) parts.push(range);
  if (r.version) parts.push(r.version);
  return parts.join(" · ");
}

/** 网页命中只有标题时，在其链接下补充其它来源提供的摘要。 */
function titleSupplement(r: CleanedResult, content?: string): string {
  if (r.origins.length > 1 && content && !r.text.includes(content)) return content;
  return "";
}

function hitBody(r: CleanedResult, { title, content }: SearchDisplayItem): string {
  if (!r.url || !title) return r.text;
  if (r.text === title) return titleSupplement(r, content);
  if (content && r.text === `${title} ${content}`) return content;
  return r.text;
}

interface ResultRenderContext {
  r: CleanedResult;
  view: SearchDisplayItem;
  index: number;
  meta: string;
  locator: string;
  body: string;
}

function imageHeading(view: SearchDisplayItem, index: number): string {
  const src = view.imgSrc ?? view.thumbnailSrc ?? "";
  const label = escapeLabel(view.title || "图片");
  const thumbNote = !view.imgSrc && view.thumbnailSrc ? " · 缩略图" : "";
  return `${index + 1}. ![${label}](${src})${thumbNote}`;
}

function imageDetailLine({ r, view, meta }: ResultRenderContext): string {
  const details: string[] = [];
  if (r.url) details.push(`[来源页](${r.url})`);
  if (view.resolution) details.push(view.resolution);
  if (view.imgFormat) details.push(view.imgFormat);
  if (view.imgSource) details.push(view.imgSource);
  if (details.length === 0) return meta.replace(/^ · /, "");
  return `${details.join(" · ")}${meta}`;
}

/** 图片结果：markdown 图片 + 来源页/尺寸/格式/引擎 + 原始定位与命中文本。 */
function renderImageResult(context: ResultRenderContext): string {
  const { view, locator, body, index } = context;
  const lines = [imageHeading(view, index)];
  const details = imageDetailLine(context);
  if (details) lines.push(`   ${details}`);
  if (locator) lines.push(`   ${locator}`);
  if (body) lines.push(`   ${body}`);
  return lines.join("\n");
}

function renderWebResult(context: ResultRenderContext): string {
  const { r, view, index, meta, locator, body } = context;
  const labelText = view.title || body;
  const lines = [`${index + 1}. [${escapeLabel(labelText)}](${r.url})${meta}`];
  if (locator) lines.push(`   ${locator}`);
  if (view.title && body) lines.push(`   ${body}`);
  return lines.join("\n");
}

function renderObjectResult(context: ResultRenderContext): string {
  const { view, index, meta, locator, body } = context;
  const prefix = view.title ? `${view.title} · ` : "";
  const lines = [`${index + 1}. ${prefix}${locator}${meta}`];
  if (body) lines.push(`   ${body}`);
  return lines.join("\n");
}

function renderResult(r: CleanedResult, index: number, maxResultChars: number): string {
  const view = r.display ?? {};
  const context: ResultRenderContext = {
    r,
    view,
    index,
    meta: metaOf(r, view),
    locator: locatorOf(r),
    body: excerpt(hitBody(r, view), maxResultChars),
  };
  if (view.imgSrc || view.thumbnailSrc) return renderImageResult(context);
  if (r.url) return renderWebResult(context);
  return renderObjectResult(context);
}

/** 渲染本次搜索的结果列表。 */
export function renderResults(results: CleanedResult[], maxResultChars = 500, offset = 0): string {
  if (results.length === 0) {
    return "*没有找到结果。*\n\n可以尝试：\n- 换更短或更宽泛的关键词\n- 去掉时间/语言过滤\n- 检查拼写";
  }
  return results.map((r, index) => renderResult(r, offset + index, maxResultChars)).join("\n\n");
}

function headerLine(resultCount: number, skipped: number | undefined, latencyMs: number): string {
  const parts = [`${resultCount} 个结果`];
  if (skipped && skipped > 0) parts.push(`(已过滤 ${skipped} 条)`);
  parts.push(`${latencyMs}ms`);
  return `*${parts.join(" · ")}*`;
}

function truncationNotes(
  resultCount: number,
  cappedAt: number | undefined,
  availableCount: number | undefined,
): string[] {
  const notes: string[] = [];
  if (cappedAt !== undefined) notes.push(`请求条数超过系统上限，已按 ${cappedAt} 条处理。`);
  if (availableCount !== undefined && availableCount > resultCount) {
    notes.push(`已显示 ${resultCount}/${availableCount} 条，可用更精确的关键词获取其余结果。`);
  }
  return notes;
}

function appendNotes(lines: string[], notes: string[]): void {
  if (notes.length === 0) return;
  lines.push("", ...notes.map((note) => `*${note}*`));
}

/**
 * 渲染为纯 md 文本（无 front matter）。
 * 结构：# 标题 → 元数据置顶 → ## 结果。
 *
 * 注意：不渲染 `unresponsive_engines`。引擎不可用/降级由 service 层的静默重试
 * 兜底，对用户隐藏（否则会暴露降级过程）。
 */
export function renderSearchMarkdown(input: RenderInput): string {
  const { query, display = {}, results, latencyMs, skipped, cappedAt, availableCount } = input;
  const lines = [`# Search: ${query}`, headerLine(results.length, skipped, latencyMs), ""];
  const metadata = renderMetadata(display);
  if (metadata.length) lines.push(...metadata, "");
  lines.push("## 结果", "", renderResults(results, input.maxResultChars, input.offset));
  appendNotes(lines, truncationNotes(results.length, cappedAt, availableCount));
  return lines.join("\n");
}
