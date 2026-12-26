/**
 * 抓取正文共享处理：输出钳制、文本/HTML/PDF 转换、直接抓取错误码与安全日志。
 *
 * FetchService 与插件 ctx.fetch / ctx.browser 共用这里的实现，避免两套正文路径漂移。
 * 不在此处拼接底层错误消息或 URL 路径/查询串。
 */

import { ErrorCodes } from "../utils/errors.js";
import { abortError, raceWithAbort, type DeadlineHandle } from "../utils/timeout.js";
import { baseContentType, renderTextBody } from "./convert.js";
import type { DirectFetchResult, FetchErrorKind } from "./direct.js";
import { htmlToMarkdown, type HtmlToMdOptions } from "./html2md.js";
import { pdfToText } from "./pdf.js";

/** max_chars 参数钳制上限：防止 agent 传超大值把整页塞进 LLM context。 */
export const MAX_OUTPUT_CHARS_LIMIT = 200000;

/** 截断标记；capOutput 用它兜住标题、PDF 头、渲染注释等“预算外”文本。 */
const TRUNCATION_MARKER = "\n\n…(内容已截断)";
/** 只有 limit 至少能放下标记 + 一点正文时才追加标记，否则直接硬切。 */
const MIN_MARKER_LIMIT = TRUNCATION_MARKER.length + 10;

export function clampMaxChars(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(Math.floor(value), MAX_OUTPUT_CHARS_LIMIT);
}

/**
 * 把最终输出硬性压到 limit 以内。
 *
 * 内部各路径（PDF/HTML/文本转换）只截正文，标题、PDF 头、渲染注释、截断提示都算在
 * 预算之外；这里做最后兜底，保证 `text.length <= limit`。
 * limit 太小放不下标记时直接切，绝不返回空字符串（limit >= 1 至少 1 个字符）。
 */
export function capOutput(text: string, limit: number | undefined): string {
  if (limit === undefined || text.length <= limit) return text;
  if (limit >= MIN_MARKER_LIMIT) {
    return text.slice(0, limit - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
  }
  return text.slice(0, limit);
}

/** 日志只保留协议 + 主机 + 端口；路径、查询串、片段与用户信息一律不输出。 */
export function safeLogUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "非法 URL";
    return parsed.host ? `${parsed.protocol}//${parsed.host}/` : "非法 URL";
  } catch {
    return "非法 URL";
  }
}

const DIRECT_ERROR_CODES: Readonly<Partial<Record<FetchErrorKind, string>>> = {
  blocked_private_ip: ErrorCodes.FETCH_BLOCKED,
  not_html: ErrorCodes.FETCH_NOT_HTML,
  unsupported_type: ErrorCodes.FETCH_UNSUPPORTED_TYPE,
  too_large: ErrorCodes.FETCH_TOO_LARGE,
  timeout: ErrorCodes.FETCH_TIMEOUT,
  invalid_url: ErrorCodes.FETCH_INVALID_URL,
  http: ErrorCodes.FETCH_HTTP_STATUS,
};

export function directErrorCode(direct: DirectFetchResult): string {
  if (direct.errorKind === undefined) return ErrorCodes.FETCH_NETWORK;
  if (direct.errorKind === "http" && direct.status === undefined) return ErrorCodes.FETCH_NETWORK;
  return DIRECT_ERROR_CODES[direct.errorKind] ?? ErrorCodes.FETCH_NETWORK;
}

const DIRECT_FAILURE_DETAILS: Readonly<Record<FetchErrorKind, string>> = {
  invalid_url: "URL 不合法",
  blocked_private_ip: "SSRF 防护：已阻止内网地址访问。",
  timeout: "目标站响应过慢。",
  http: "HTTP 请求失败",
  network: "网络请求失败",
  too_large: "内容超过大小上限。",
  not_html: "响应不是 HTML。",
  unsupported_type: "该内容类型无法处理。",
  empty: "响应体为空",
};

/** 由错误类别与状态码构造稳定文案，绝不拼接底层 errorMessage 或重定向 Location。 */
export function directFailureSummary(direct: DirectFetchResult): string {
  const kind = direct.errorKind;
  if (kind === undefined) return "抓取失败：未知错误";
  const status = direct.status !== undefined ? ` ${direct.status}` : "";
  const httpDetail =
    kind === "http" && direct.status !== undefined ? `HTTP ${direct.status}` : undefined;
  return `抓取失败（${kind}${status}）：${httpDetail ?? DIRECT_FAILURE_DETAILS[kind]}`;
}

const BROWSER_ERROR_REASONS: ReadonlyMap<string, string> = new Map([
  [ErrorCodes.FETCH_TIMEOUT, "浏览器渲染超时"],
  [ErrorCodes.FETCH_BLOCKED, "SSRF 防护：已阻止内网请求"],
  [ErrorCodes.FETCH_NOT_HTML, "响应不是 HTML。"],
  [ErrorCodes.FETCH_UNSUPPORTED_TYPE, "该内容类型无法处理。"],
  [ErrorCodes.FETCH_TOO_LARGE, "渲染页面超过大小上限（max_bytes）"],
  [ErrorCodes.FETCH_RENDER_FAIL, "浏览器渲染失败"],
  [ErrorCodes.FETCH_HTTP_STATUS, "HTTP 请求失败"],
  [ErrorCodes.FETCH_NETWORK, "网络请求失败"],
  [ErrorCodes.FETCH_INVALID_URL, "URL 不合法"],
  [ErrorCodes.BROWSER_UNAVAILABLE, "浏览器功能未启用（browser.enabled=false）"],
  [ErrorCodes.BROWSER_ERROR, "浏览器内部错误"],
]);

/** 浏览器失败只保留白名单错误码对应的稳定原因，不回显底层消息或 URL。 */
export function browserFailureReason(code: string | undefined): string {
  if (code === undefined) return "渲染过程发生错误";
  return BROWSER_ERROR_REASONS.get(code) ?? "渲染过程发生错误";
}

/** 统一白名单：浏览器结果里的未知/任意 code 一律收敛为 BROWSER_ERROR。 */
export function browserErrorCode(code: string | undefined): string {
  if (code !== undefined && BROWSER_ERROR_REASONS.has(code)) return code;
  return ErrorCodes.BROWSER_ERROR;
}

export function appendTruncationNote(
  text: string,
  truncated: boolean | undefined,
  maxBytes: number,
  subject: "响应体" | "页面",
): string {
  if (!truncated) return text;
  return `${text}\n\n> 注：${subject}超过 ${(maxBytes / 1024 / 1024).toFixed(1)}MB，内容已截断。`;
}

export interface DirectTextContent {
  base: string;
  text: string;
  empty: boolean;
  /** 上游响应体超 max_bytes，或表格转换按行/列上限截断（不可续读）。 */
  truncated: boolean;
}

/** 文本类响应：轻转换后直出；空响应给出非空提示，截断提示由调用方统一受输出上限约束。 */
export function renderDirectText(
  direct: DirectFetchResult,
  maxBytes: number,
  limit: number,
): DirectTextContent {
  const base = baseContentType(direct.contentType);
  const rendered = renderTextBody(base, direct.text ?? "", limit);
  if (rendered.text.trim() === "") {
    const detail = direct.status !== undefined ? `；HTTP ${direct.status}` : "";
    return { base, text: `（响应体为空${detail}）`, empty: true, truncated: false };
  }
  const text = appendTruncationNote(rendered.text, direct.truncated, maxBytes, "响应体");
  return {
    base,
    text,
    empty: false,
    truncated: rendered.truncated || direct.truncated === true,
  };
}

export interface HtmlContentResult {
  text: string;
  markdown: string;
  contentChars: number;
}

/** HTML → markdown；标题统一拼在正文前，供 FetchService 与插件提取共用。 */
export function renderHtmlContent(html: string, opts: HtmlToMdOptions): HtmlContentResult {
  const md = htmlToMarkdown(html, opts);
  const text = md.title ? `# ${md.title}\n\n${md.markdown}` : md.markdown;
  return { text, markdown: md.markdown, contentChars: md.contentChars };
}

export function hasPdfContentType(direct: DirectFetchResult): boolean {
  return baseContentType(direct.contentType) === "application/pdf";
}

export function looksLikePdf(direct: DirectFetchResult): boolean {
  if (hasPdfContentType(direct)) return true;
  const bytes = direct.bytes;
  if (!bytes || bytes.length < 5) return false;
  return bytes.subarray(0, 5).toString("latin1") === "%PDF-";
}

export type PdfContentOutcome =
  | { status: "content"; text: string; pages: number }
  | { status: "empty"; pages: number }
  | { status: "failed" };

/** 在请求期限内抽取 PDF 文本并按正文上限裁剪；中止/超时继续向上抛出。 */
export async function extractPdfContent(
  bytes: Buffer,
  deadline: DeadlineHandle,
  limit: number,
): Promise<PdfContentOutcome> {
  const pdf = await raceWithAbort(pdfToText(bytes), deadline.signal, deadline.timedOut);
  if (deadline.expired()) throw abortError(deadline.timedOut());
  if (!pdf.ok) return { status: "failed" };
  const body = pdf.text.trim();
  if (body.length === 0) return { status: "empty", pages: pdf.pages };
  const clipped = body.length > limit ? `${body.slice(0, limit)}\n\n…(内容已截断)` : body;
  return {
    status: "content",
    pages: pdf.pages,
    text: `# PDF 正文（共 ${pdf.pages} 页）\n\n${clipped}`,
  };
}
