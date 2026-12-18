/**
 * 插件可见的通用抓取与浏览器渲染能力（ctx.fetch / ctx.browser）。
 *
 * 边界：
 * - 底层始终显式跳过取件插件选择，不递归进入插件分发；
 * - 复用 directFetch 的 SSRF / 协议 / 凭据 / 重定向 / 大小上限检查与正文提取；
 * - 不调用外部 FlareSolverr，不自动写持久缓存，不落盘内嵌图片或暴露本地路径；
 * - 浏览器渲染每次使用隔离 context，结束（含中止、迟到）即回收；
 * - 日志与错误只输出稳定信息，不拼接底层消息、URL 路径/查询串或凭据；
 * - 请求期限统一由 withRequestDeadline 持有。
 */

import type { Logger } from "../logger.js";
import type { BrowserPool } from "../browser/pool.js";
import { renderWithPlaywright, type RenderResult } from "../browser/render.js";
import { analyzeJsShell } from "../fetch/content.js";
import { formatBytes } from "../fetch/convert.js";
import { directFetch, type DirectFetchResult } from "../fetch/direct.js";
import {
  appendTruncationNote,
  browserErrorCode,
  browserFailureReason,
  capOutput,
  clampMaxChars,
  directErrorCode,
  directFailureSummary,
  extractPdfContent,
  looksLikePdf,
  renderDirectText,
  renderHtmlContent,
  safeLogUrl,
  type HtmlContentResult,
} from "../fetch/page-content.js";
import type { BrowserSettings, FetchSettings } from "../settings/index.js";
import { ssrfOf } from "../settings/index.js";
import { ErrorCodes } from "../utils/errors.js";
import {
  abortError,
  isAbortLikeError,
  raceWithAbort,
  refreshDeadline,
  type DeadlineHandle,
} from "../utils/timeout.js";
import {
  HttpRequestError,
  withRequestDeadline,
  type PluginRequestOptions,
} from "./http.js";
import { currentSignal, type ServiceSignal } from "./service-signal.js";

/** 页面渲染策略：默认 auto 允许在本地浏览器可用时回退。 */
export type PluginPageRenderMode = "auto" | "always" | "never";

export interface PluginPageOptions extends PluginRequestOptions {
  /** 最终输出字符上限；缺省使用 fetch.max_output_chars。 */
  maxChars?: number;
  render?: PluginPageRenderMode;
}

export interface PluginFetch {
  /** 抓取 URL 并提取正文（HTML/文本/PDF 正文；无正文二进制给出 files.download 引导）。 */
  page(
    url: string,
    options?: PluginRequestOptions & { maxChars?: number; render?: PluginPageRenderMode },
  ): Promise<string>;
  /** 从已有 HTML 提取正文，不做任何网络访问。 */
  extract(html: string, baseUrl?: string): Promise<string>;
}

export interface PluginBrowser {
  /** 用隔离 context 渲染 URL，只返回渲染后的 HTML。 */
  render(url: string, options?: PluginRequestOptions): Promise<string>;
}

export interface PageDependencies {
  fetch: FetchSettings;
  browser: BrowserSettings;
  pool?: BrowserPool;
  logger: Logger;
}

interface PageContext {
  deps: PageDependencies;
  deadline: DeadlineHandle;
  url: string;
  limit: number;
  mode: PluginPageRenderMode;
}

const INVALID_OPTIONS_CODE = "HTTP_INVALID_OPTIONS";

/** 宿主自建的稳定错误；只有这个私有子类会被原样透传给插件。 */
class PluginHostError extends HttpRequestError {}

function stableError(
  code: string,
  message: string,
  name = "HttpRequestError",
): PluginHostError {
  return new PluginHostError(code, message, name);
}

function invalidOption(message: string): PluginHostError {
  return stableError(INVALID_OPTIONS_CODE, message);
}

function isOptionsObject(value: unknown): value is PluginRequestOptions {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validatedMaxChars(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw invalidOption("maxChars 必须是正安全整数");
  }
  return clampMaxChars(value);
}

function validatedRender(value: unknown): PluginPageRenderMode | undefined {
  if (value === undefined) return undefined;
  if (value === "auto" || value === "always" || value === "never") return value;
  throw invalidOption("render 必须是 auto、always 或 never");
}

function validatePageOptions(raw: PluginPageOptions | undefined): PluginPageOptions {
  if (raw !== undefined && !isOptionsObject(raw)) throw invalidOption("请求选项不合法");
  const options = raw ?? {};
  const maxChars = validatedMaxChars(options.maxChars);
  const render = validatedRender(options.render);
  return {
    ...options,
    ...(maxChars !== undefined ? { maxChars } : {}),
    ...(render !== undefined ? { render } : {}),
  };
}

function validateRequestOptions(options: PluginRequestOptions | undefined): PluginRequestOptions {
  if (options !== undefined && !isOptionsObject(options)) throw invalidOption("请求选项不合法");
  return options ?? {};
}

function signalAbortError(signal: AbortSignal): PluginHostError {
  const reason = signal.reason;
  const reasonName = reason instanceof Error ? reason.name : undefined;
  if (reasonName === "TimeoutError") {
    return stableError(ErrorCodes.FETCH_TIMEOUT, "请求超时", "TimeoutError");
  }
  return stableError(ErrorCodes.FETCH_TIMEOUT, "请求已取消", "AbortError");
}

/** 只有宿主自建的 PluginHostError 可以透传；底层异常与任意 code 一律收敛。 */
function normalizePluginError(error: unknown, deadline: DeadlineHandle): unknown {
  if (deadline.expired()) return error;
  if (error instanceof PluginHostError) return error;
  if (isAbortLikeError(error)) {
    return abortError((error as { name?: unknown }).name === "TimeoutError");
  }
  return stableError(ErrorCodes.FETCH_NETWORK, "内容处理失败");
}

function assertDeadline(deadline: DeadlineHandle): void {
  refreshDeadline(deadline.signal);
  if (!deadline.expired()) return;
  throw abortError(deadline.timedOut());
}

function safeBaseUrl(baseUrl: string | undefined): string {
  if (!baseUrl) return "";
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "";
  }
}

function extractHtml(
  settings: FetchSettings,
  html: string,
  baseUrl: string | undefined,
  limit: number,
): HtmlContentResult {
  // 不传 resolveImage：插件提取不落盘 data: 图片，避免产生宿主文件路径或持久副作用。
  return renderHtmlContent(html, {
    structural: settings.structural,
    baseUrl: safeBaseUrl(baseUrl),
    maxOutputChars: limit,
  });
}

function directFailure(direct: DirectFetchResult, fetch: FetchSettings): HttpRequestError {
  let message = directFailureSummary(direct);
  if (direct.errorKind === "too_large") {
    message += ` 当前上限 ${formatBytes(fetch.max_download_bytes)}（max_download_bytes）。`;
  }
  return stableError(directErrorCode(direct), message);
}

async function tryPdfText(
  bytes: Buffer,
  deadline: DeadlineHandle,
  limit: number,
): Promise<string | undefined> {
  try {
    const pdf = await extractPdfContent(bytes, deadline, limit);
    return pdf.status === "content" ? pdf.text : undefined;
  } catch {
    assertDeadline(deadline);
    return undefined;
  }
}

function binaryGuidance(direct: DirectFetchResult): string {
  const contentType = direct.contentType ?? "application/octet-stream";
  const size = direct.bytes?.length ?? 0;
  return `该内容为二进制（${contentType}，${size} 字节），无法提取正文。请使用 ctx.files.download 下载后处理。`;
}

async function renderBinaryContent(
  ctx: PageContext,
  direct: DirectFetchResult,
): Promise<string> {
  const bytes = direct.bytes ?? Buffer.alloc(0);
  if (looksLikePdf(direct)) {
    const pdfText = await tryPdfText(bytes, ctx.deadline, ctx.limit);
    if (pdfText !== undefined) return pdfText;
  }
  return binaryGuidance(direct);
}

function browserBudgetMs(deps: PageDependencies): number {
  return Math.min(deps.browser.timeout_ms, deps.fetch.timeout_ms);
}

function browserFetchSettings(deps: PageDependencies): FetchSettings {
  const timeoutMs = browserBudgetMs(deps);
  if (timeoutMs === deps.fetch.timeout_ms) return deps.fetch;
  return { ...deps.fetch, timeout_ms: timeoutMs };
}

/** 浏览器回退在原有抓取期限内运行，并额外受更短的浏览器预算约束；不重置原期限。 */
async function withBrowserDeadline<T>(
  deps: PageDependencies,
  parent: DeadlineHandle,
  run: (deadline: DeadlineHandle) => Promise<T>,
): Promise<T> {
  assertDeadline(parent);
  const budgetMs = browserBudgetMs(deps);
  if (budgetMs >= parent.remainingMs()) {
    return raceWithAbort(run(parent), parent.signal, parent.timedOut);
  }
  let active: DeadlineHandle | undefined;
  try {
    return await withRequestDeadline(
      browserFetchSettings(deps),
      parent.signal,
      undefined,
      (deadline) => {
        active = deadline;
        return run(deadline);
      },
    );
  } catch (error) {
    if (!active?.expired()) throw error;
    const canceled = active.canceled();
    throw stableError(
      ErrorCodes.FETCH_TIMEOUT,
      canceled ? "请求已取消" : `请求超时（>${budgetMs}ms）`,
      canceled ? "AbortError" : "TimeoutError",
    );
  }
}

function renderHtmlByPlaywright(
  deps: PageDependencies,
  url: string,
  deadline: DeadlineHandle,
): Promise<RenderResult> {
  const pool = deps.pool;
  if (!pool || !pool.enabled) {
    return Promise.resolve({
      ok: false,
      errorCode: ErrorCodes.BROWSER_UNAVAILABLE,
      errorMessage: "浏览器功能未启用（browser.enabled=false）",
    });
  }
  return renderWithPlaywright(
    pool,
    { browser: deps.browser, ssrf: ssrfOf(deps.fetch) },
    deps.logger,
    url,
    {
      minTextChars: 1,
      signal: deadline.signal,
      deadline,
      isolate: true,
      maxBytes: deps.fetch.max_bytes,
    },
  );
}

function browserFailureFallback(extracted: HtmlContentResult, reason: string): string {
  if (extracted.markdown.trim().length > 0) {
    return `${extracted.text}\n\n> 注：浏览器渲染失败（${reason}），已返回直连内容。`;
  }
  throw stableError(ErrorCodes.FETCH_RENDER_FAIL, `浏览器渲染失败：${reason}`);
}

function directHtmlFallback(
  extracted: HtmlContentResult,
  likely: boolean,
  mode: PluginPageRenderMode,
): string {
  if (mode === "always") {
    return browserFailureFallback(extracted, "浏览器功能未启用（browser.enabled=false）");
  }
  if (!likely) return extracted.text;
  if (extracted.markdown.trim().length === 0) {
    const reason =
      mode === "never" ? "已禁用浏览器渲染（render=never）" : "本地浏览器不可用";
    throw stableError(ErrorCodes.FETCH_RENDER_FAIL, `页面正文为空，疑似依赖 JavaScript；${reason}`);
  }
  const note =
    mode === "never"
      ? "如需完整内容请使用 render=auto 或 render=always。"
      : "自动渲染不可用（未启用本地浏览器）。";
  return `${extracted.text}\n\n> 注：页面疑似依赖 JavaScript，${note}`;
}

function chooseHtmlResult(
  extracted: HtmlContentResult,
  rendered: HtmlContentResult,
  mode: PluginPageRenderMode,
): string {
  const useRendered = mode === "always" || rendered.contentChars > extracted.contentChars;
  if (!useRendered) return extracted.text;
  return `${rendered.text}\n\n> 注：此页面通过浏览器渲染获取。`;
}

function shouldUseLocalPool(
  deps: PageDependencies,
  mode: PluginPageRenderMode,
  likely: boolean,
): boolean {
  if (deps.pool === undefined || !deps.pool.enabled) return false;
  return mode === "always" || (mode === "auto" && likely);
}

async function renderHtmlWithFallback(
  ctx: PageContext,
  direct: DirectFetchResult,
  extracted: HtmlContentResult,
): Promise<string> {
  return withBrowserDeadline(ctx.deps, ctx.deadline, async (deadline) => {
    const renderUrl = direct.finalUrl ?? ctx.url;
    const render = await renderHtmlByPlaywright(ctx.deps, renderUrl, deadline);
    assertDeadline(deadline);
    if (!render.ok || render.html === undefined) {
      return browserFailureFallback(extracted, browserFailureReason(render.errorCode));
    }
    const rendered = extractHtml(
      ctx.deps.fetch,
      render.html,
      render.finalUrl ?? renderUrl,
      ctx.limit,
    );
    assertDeadline(deadline);
    if (rendered.markdown.trim().length === 0) {
      return browserFailureFallback(extracted, "渲染结果无正文");
    }
    return chooseHtmlResult(extracted, rendered, ctx.mode);
  });
}

function directHtmlExtract(
  ctx: PageContext,
  direct: DirectFetchResult,
  html: string,
): HtmlContentResult {
  const extracted = extractHtml(ctx.deps.fetch, html, direct.finalUrl ?? ctx.url, ctx.limit);
  if (!direct.truncated) return extracted;
  const text = appendTruncationNote(extracted.text, true, ctx.deps.fetch.max_bytes, "页面");
  return { ...extracted, text };
}

async function pageHtmlResult(
  ctx: PageContext,
  direct: DirectFetchResult,
): Promise<string> {
  const html = direct.html ?? "";
  const extracted = directHtmlExtract(ctx, direct, html);
  assertDeadline(ctx.deadline);
  const likely = analyzeJsShell(html, extracted.contentChars).likely;
  if (!shouldUseLocalPool(ctx.deps, ctx.mode, likely)) {
    return directHtmlFallback(extracted, likely, ctx.mode);
  }
  return renderHtmlWithFallback(ctx, direct, extracted);
}

async function pageContentResult(
  ctx: PageContext,
  direct: DirectFetchResult,
): Promise<string> {
  if (direct.kind === "text") {
    return renderDirectText(direct, ctx.deps.fetch.max_bytes, ctx.limit).text;
  }
  if (direct.kind === "binary") return renderBinaryContent(ctx, direct);
  return pageHtmlResult(ctx, direct);
}

async function fetchDirect(
  deps: PageDependencies,
  url: string,
  deadline: DeadlineHandle,
): Promise<DirectFetchResult> {
  // 显式跳过取件插件选择：底层通用抓取不再次进入插件分发，避免递归调用。
  const direct = await directFetch(
    { fetch: deps.fetch, plugins: {} },
    url,
    deps.logger,
    { skipProviderSelection: true, deadline },
  );
  assertDeadline(deadline);
  return direct;
}

async function runPage(
  deps: PageDependencies,
  url: string,
  options: PluginPageOptions,
  deadline: DeadlineHandle,
): Promise<string> {
  const limit = clampMaxChars(options.maxChars) ?? deps.fetch.max_output_chars;
  const ctx: PageContext = {
    deps,
    deadline,
    url,
    limit,
    mode: options.render ?? "auto",
  };
  try {
    deps.logger.debug(`plugin fetch.page: ${safeLogUrl(url)}`);
    assertDeadline(deadline);
    const direct = await fetchDirect(deps, url, deadline);
    if (!direct.ok) throw directFailure(direct, deps.fetch);
    const result = await pageContentResult(ctx, direct);
    assertDeadline(deadline);
    return capOutput(result, limit);
  } catch (error) {
    throw normalizePluginError(error, deadline);
  }
}

function makePage(deps: PageDependencies, serviceSignal: ServiceSignal) {
  return async function page(
    url: string,
    options: PluginPageOptions = {},
  ): Promise<string> {
    const validated = validatePageOptions(options);
    // 每次调用只解析一次当前请求信号；共享加载等待者各自持有独立信号。
    const signal = currentSignal(serviceSignal);
    return withRequestDeadline(deps.fetch, signal, validated, (deadline) =>
      runPage(deps, url, validated, deadline),
    );
  };
}

function assertExtractActive(signal: AbortSignal): void {
  refreshDeadline(signal);
  if (signal.aborted) throw signalAbortError(signal);
}

function validateExtractInput(html: unknown, baseUrl: unknown): void {
  if (typeof html !== "string") {
    throw stableError(ErrorCodes.FETCH_UNSUPPORTED_TYPE, "HTML 内容无效");
  }
  if (baseUrl !== undefined && typeof baseUrl !== "string") {
    throw invalidOption("baseUrl 必须是字符串");
  }
}

function extractWithLimits(
  deps: PageDependencies,
  signal: AbortSignal,
  html: string,
  baseUrl: string | undefined,
): string {
  assertExtractActive(signal);
  const maxBytes = deps.fetch.max_bytes;
  if (Buffer.byteLength(html, "utf8") > maxBytes) {
    throw stableError(
      ErrorCodes.FETCH_TOO_LARGE,
      `输入 HTML 超过 ${formatBytes(maxBytes)} 上限（max_bytes）`,
    );
  }
  const limit = deps.fetch.max_output_chars;
  const extracted = extractHtml(deps.fetch, html, baseUrl, limit);
  assertExtractActive(signal);
  return capOutput(extracted.text, limit);
}

function normalizeExtractError(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signalAbortError(signal);
  if (error instanceof PluginHostError) return error;
  return stableError(ErrorCodes.FETCH_NETWORK, "页面内容提取失败");
}

async function extractRequest(
  deps: PageDependencies,
  signal: AbortSignal,
  html: string,
  baseUrl?: string,
): Promise<string> {
  validateExtractInput(html, baseUrl);
  try {
    return extractWithLimits(deps, signal, html, baseUrl);
  } catch (error) {
    throw normalizeExtractError(error, signal);
  }
}

/** 绑定调用方生命周期信号，返回插件可见的 ctx.fetch。 */
export function bindFetch(deps: PageDependencies, signal: ServiceSignal): PluginFetch {
  return {
    page: makePage(deps, signal),
    extract: (html: string, baseUrl?: string): Promise<string> => {
      const requestSignal = currentSignal(signal);
      return extractRequest(deps, requestSignal, html, baseUrl);
    },
  };
}

function renderedHtmlOrThrow(result: RenderResult): string {
  if (result.ok && result.html !== undefined) return result.html;
  const code = browserErrorCode(result.errorCode);
  const reason = browserFailureReason(result.errorCode);
  throw stableError(code, `浏览器渲染失败：${reason}`);
}

async function renderBrowserText(
  deps: PageDependencies,
  url: string,
  deadline: DeadlineHandle,
): Promise<string> {
  if (!deps.pool?.enabled) {
    throw stableError(
      ErrorCodes.BROWSER_UNAVAILABLE,
      "浏览器功能未启用（browser.enabled=false）",
    );
  }
  deps.logger.debug(`plugin browser.render: ${safeLogUrl(url)}`);
  assertDeadline(deadline);
  const result = await renderHtmlByPlaywright(deps, url, deadline);
  assertDeadline(deadline);
  return renderedHtmlOrThrow(result);
}

/** 绑定调用方生命周期信号，返回插件可见的 ctx.browser；仅在 pool.enabled 时可用。 */
export function bindBrowser(deps: PageDependencies, signal: ServiceSignal): PluginBrowser {
  const settings = browserFetchSettings(deps);
  return {
    async render(url: string, options?: PluginRequestOptions): Promise<string> {
      const validated = validateRequestOptions(options);
      const requestSignal = currentSignal(signal);
      return withRequestDeadline(settings, requestSignal, validated, async (deadline) => {
        try {
          return await renderBrowserText(deps, url, deadline);
        } catch (error) {
          throw normalizePluginError(error, deadline);
        }
      });
    },
  };
}
