import type { Page } from "playwright";
import type { BrowserIsolatedSession, BrowserPool } from "./pool.js";
import type { Logger } from "../logger.js";
import { assertPublicHttpUrl } from "../fetch/ssrf.js";
import type { BrowserSettings, SsrfSettings } from "../settings/index.js";
import { ErrorCodes } from "../utils/errors.js";
import {
  abortError,
  raceWithAbort,
  refreshDeadline,
  startDeadline,
  type DeadlineHandle,
} from "../utils/timeout.js";
import { safeOrigin, type UrlBlockReason } from "./request-guard.js";

/** fetch 路由③ 渲染所需的设置切片。 */
export interface RenderSettings {
  browser: BrowserSettings;
  ssrf: SsrfSettings;
}

export interface RenderWaitOptions {
  /** 等正文至少达到该字符数；0 = 只等一次，不轮询。默认 1。 */
  minTextChars?: number;
  /** networkidle 的等待上限；默认 3000ms。 */
  networkIdleTimeoutMs?: number;
  /** 正文轮询的等待上限；默认 2000ms。 */
  settleTimeoutMs?: number;
  /** 读取取消；已取消排队任务不再启动浏览器操作。 */
  signal?: AbortSignal;
  /** 宿主已持有的请求期限；提供时借用且不新建/释放计时器，独立调用才自建。 */
  deadline?: DeadlineHandle;
  /**
   * 每次渲染使用独立 context 并在结束（成功/失败/取消）时回收；
   * 供插件渲染使用，不与共享渲染页或其它插件共享 cookie / 存储。
   */
  isolate?: boolean;
  /** 最终 HTML 的 UTF-8 字节上限（max_bytes）；超过则失败，不返回超大页面。 */
  maxBytes?: number;
}

export interface RenderResult {
  ok: boolean;
  html?: string;
  finalUrl?: string;
  errorMessage?: string;
  /** 稳定错误码（如 FETCH_TOO_LARGE）；缺省由调用方按失败处理。 */
  errorCode?: string;
}

/**
 * fetch 渲染共用同一个共享 page（无 MCP session 时），并发抓取会互相导航。
 * FlareSolverr 有进程级信号量，playwright 没有；这里串行化，避免 A 的
 * `page.content()` 读到 B 的页面。隔离渲染每次使用独立 context，不进入该串行链。
 */
let renderChain: Promise<unknown> = Promise.resolve();

/** 取消后等待 page/context 关闭的上限，避免挂起的关闭永久阻塞后续渲染。 */
const CLOSE_TIMEOUT_MS = 500;

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

async function waitBounded(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve()
        .then(() => promise)
        .catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function closePageBounded(page: Page, timeoutMs = CLOSE_TIMEOUT_MS): Promise<void> {
  await waitBounded(Promise.resolve().then(() => page.close()), timeoutMs);
}

async function closeIsolatedBounded(
  session: BrowserIsolatedSession,
  timeoutMs = CLOSE_TIMEOUT_MS,
): Promise<void> {
  await waitBounded(Promise.resolve().then(() => session.close()), timeoutMs);
}

function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = renderChain.then(fn, fn);
  renderChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

interface RenderControl {
  signal: AbortSignal;
  timeoutMs: number;
  timedOut(): boolean;
  wait<T>(promise: Promise<T>): Promise<T>;
  ensureActive(): void;
  logger: Logger;
}

interface AcquiredRender {
  page: Page;
  isolated?: BrowserIsolatedSession;
}

function canceledRenderResult(): RenderResult {
  return { ok: false, errorMessage: "浏览器渲染已取消" };
}

function abortedRenderResult(control: RenderControl): RenderResult {
  if (!control.timedOut()) return canceledRenderResult();
  return {
    ok: false,
    errorCode: ErrorCodes.FETCH_TIMEOUT,
    errorMessage: `浏览器渲染超时（>${control.timeoutMs}ms）`,
  };
}

function blockedRenderResult(reason: UrlBlockReason | undefined): RenderResult | undefined {
  if (reason === "private_ip") {
    return { ok: false, errorCode: ErrorCodes.FETCH_BLOCKED, errorMessage: "SSRF 防护：已阻止内网请求" };
  }
  if (reason === "invalid_url") {
    return { ok: false, errorCode: ErrorCodes.FETCH_INVALID_URL, errorMessage: "请求被安全策略阻止" };
  }
  return undefined;
}

function isInvalidSchemeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /net::ERR_(?:UNSAFE_REDIRECT|UNKNOWN_URL_SCHEME|INVALID_URL|DISALLOWED_URL_SCHEME|UNSAFE_PORT)/.test(
    message,
  );
}

/** 对外只返回稳定错误，不回显 Playwright 底层错误、URL 路径/查询串或凭据。 */
function renderErrorResult(
  pool: BrowserPool,
  page: Page | undefined,
  error: unknown,
): RenderResult {
  const blocked = page ? blockedRenderResult(pool.blockedReason?.(page)) : undefined;
  if (blocked) return blocked;
  if (isInvalidSchemeError(error)) {
    return { ok: false, errorCode: ErrorCodes.FETCH_INVALID_URL, errorMessage: "请求被安全策略阻止" };
  }
  return { ok: false, errorMessage: "浏览器渲染失败" };
}

/** 导航前的本地校验：协议与用户凭据；错误文本不回显带凭据的 URL。 */
function inspectRenderUrl(url: string): RenderResult | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.username !== "" || parsed.password !== "") {
      return {
        ok: false,
        errorCode: ErrorCodes.FETCH_INVALID_URL,
        errorMessage: "URL 不允许包含用户名或密码",
      };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        errorCode: ErrorCodes.FETCH_INVALID_URL,
        errorMessage: "仅支持 http/https URL",
      };
    }
    return undefined;
  } catch {
    return { ok: false, errorCode: ErrorCodes.FETCH_INVALID_URL, errorMessage: "非法 URL" };
  }
}

async function checkRenderUrl(
  url: string,
  deps: RenderSettings,
  control: RenderControl,
): Promise<RenderResult | undefined> {
  const invalid = inspectRenderUrl(url);
  if (invalid) return invalid;
  // SSRF：浏览器渲染会自行解析并访问 URL（含重定向），导航前校验
  const check = await control.wait(
    assertPublicHttpUrl(url, {
      exemptCidrs: deps.ssrf.private_ip_exempt_cidrs,
      enabled: deps.ssrf.block_private_ips,
    }),
  );
  if (check.ok) return undefined;
  if (check.reason === "private_ip") {
    return {
      ok: false,
      errorCode: ErrorCodes.FETCH_BLOCKED,
      errorMessage: `SSRF 防护：拒绝内网地址 ${hostnameOf(url)}`,
    };
  }
  return { ok: false, errorCode: ErrorCodes.FETCH_INVALID_URL, errorMessage: "非法 URL" };
}

async function waitForPageState(
  page: Page,
  state: "domcontentloaded" | "networkidle",
  timeout: number,
  debugMessage: string,
  control: RenderControl,
): Promise<void> {
  try {
    await control.wait(page.waitForLoadState(state, { timeout }));
  } catch (err) {
    if (control.signal.aborted) throw err;
    control.logger.debug(debugMessage);
  }
}

async function waitForSelectorIfConfigured(
  page: Page,
  deps: RenderSettings,
  control: RenderControl,
): Promise<void> {
  const sel = deps.browser.wait_for_selector;
  if (!sel || sel.trim().length === 0) return;
  try {
    await control.wait(page.waitForSelector(sel.trim(), { timeout: deps.browser.timeout_ms }));
  } catch (err) {
    if (control.signal.aborted) throw err;
    control.logger.debug(`wait_for_selector 超时: ${sel}`);
  }
}

async function readBodyTextLength(page: Page, control: RenderControl): Promise<number> {
  try {
    return await control.wait(
      page.evaluate(() => document.body?.innerText?.trim().length ?? 0),
    );
  } catch (err) {
    if (control.signal.aborted) throw err;
    return 0;
  }
}

async function pollBodyText(
  page: Page,
  minChars: number,
  settleTimeout: number,
  control: RenderControl,
): Promise<void> {
  const deadline = Date.now() + settleTimeout;
  for (;;) {
    control.ensureActive();
    const length = await readBodyTextLength(page, control);
    if (length >= minChars || Date.now() >= deadline) return;
    await control.wait(page.waitForTimeout(150));
  }
}

async function waitForBodyText(
  page: Page,
  opts: RenderWaitOptions,
  control: RenderControl,
): Promise<void> {
  const minChars = opts.minTextChars ?? 1;
  if (minChars > 0) {
    await pollBodyText(page, minChars, opts.settleTimeoutMs ?? 2000, control);
  }
}

function resolveIdleTimeout(opts: RenderWaitOptions, deps: RenderSettings): number {
  return Math.min(opts.networkIdleTimeoutMs ?? 3000, deps.browser.timeout_ms);
}

async function cleanupCanceledRender(pool: BrowserPool, page: Page | undefined): Promise<void> {
  if (!page) return;
  // 中止挂起的导航/读取会留下半完成页面：先解除渲染页引用，再尝试关闭；
  // 关闭做有界等待，避免 page.close 挂起永久阻塞全局渲染串行链。
  pool.discardRenderPage(page);
  if (typeof page.close === "function") {
    await closePageBounded(page);
  }
}

async function acquireIsolatedSession(
  pool: BrowserPool,
  signal: AbortSignal | undefined,
): Promise<BrowserIsolatedSession> {
  if (signal?.aborted) throw abortError();
  const pending = pool.acquireIsolatedSession({ signal });
  if (!signal) return pending;
  try {
    return await raceWithAbort(pending, signal);
  } catch (error) {
    // 取消抢在获取之前完成时，迟到会话必须关闭回收。
    pending.then((session) => closeIsolatedBounded(session), () => {});
    throw error;
  }
}

async function acquirePageSession(
  pool: BrowserPool,
  opts: RenderWaitOptions,
  control: RenderControl,
): Promise<AcquiredRender> {
  if (!opts.isolate) {
    const session = await control.wait(pool.acquireRenderSession());
    return { page: session.page };
  }
  const isolated = await acquireIsolatedSession(pool, control.signal);
  return { page: isolated.page, isolated };
}

async function releaseAcquiredRender(
  pool: BrowserPool,
  acquired: AcquiredRender,
  canceled: boolean,
): Promise<void> {
  if (acquired.isolated) {
    await closeIsolatedBounded(acquired.isolated);
    return;
  }
  if (canceled) await cleanupCanceledRender(pool, acquired.page);
}

async function navigateAndWait(
  page: Page,
  url: string,
  logUrl: string,
  opts: RenderWaitOptions,
  deps: RenderSettings,
  control: RenderControl,
): Promise<void> {
  // 先只等导航提交，避免重脚本站点的 DOMContentLoaded 把整次 fetch 拖到 30s。
  // 之后用有界等待补 DCL / networkidle / 正文轮询。
  await control.wait(
    page.goto(url, {
      waitUntil: "commit",
      timeout: Math.min(deps.browser.timeout_ms, 10000),
    }),
  );
  control.ensureActive();
  await waitForPageState(
    page,
    "domcontentloaded",
    Math.min(5000, deps.browser.timeout_ms),
    `domcontentloaded 超时（5s），继续读取当前 DOM: ${logUrl}`,
    control,
  );
  control.ensureActive();
  const idleTimeout = resolveIdleTimeout(opts, deps);
  await waitForPageState(
    page,
    "networkidle",
    idleTimeout,
    `networkidle 超时（${idleTimeout}ms），继续读取当前 DOM: ${logUrl}`,
    control,
  );
  control.ensureActive();
  await waitForSelectorIfConfigured(page, deps, control);
  await waitForBodyText(page, opts, control);
}

function renderedTooLarge(html: string, maxBytes: number | undefined): RenderResult | undefined {
  if (maxBytes === undefined) return undefined;
  if (Buffer.byteLength(html, "utf8") <= maxBytes) return undefined;
  return {
    ok: false,
    errorCode: ErrorCodes.FETCH_TOO_LARGE,
    errorMessage: `渲染页面超过 ${maxBytes} 字节上限（max_bytes）`,
  };
}

async function captureHtml(
  page: Page,
  opts: RenderWaitOptions,
  control: RenderControl,
): Promise<RenderResult> {
  control.ensureActive();
  const html = await control.wait(page.content());
  control.ensureActive();
  const tooLarge = renderedTooLarge(html, opts.maxBytes);
  if (tooLarge) return tooLarge;
  return { ok: true, html, finalUrl: page.url() };
}

async function renderAcquiredPage(
  pool: BrowserPool,
  acquired: AcquiredRender,
  deps: RenderSettings,
  url: string,
  logUrl: string,
  opts: RenderWaitOptions,
  control: RenderControl,
): Promise<RenderResult> {
  pool.clearBlockedReason?.(acquired.page);
  control.ensureActive();
  await navigateAndWait(acquired.page, url, logUrl, opts, deps, control);
  return await captureHtml(acquired.page, opts, control);
}

async function executeRender(
  pool: BrowserPool,
  deps: RenderSettings,
  url: string,
  opts: RenderWaitOptions,
  control: RenderControl,
): Promise<RenderResult> {
  let acquired: AcquiredRender | undefined;
  let canceled = false;
  const logUrl = safeOrigin(url);
  try {
    control.ensureActive();
    const rejected = await checkRenderUrl(url, deps, control);
    if (rejected) return rejected;
    control.ensureActive();
    acquired = await acquirePageSession(pool, opts, control);
    return await renderAcquiredPage(pool, acquired, deps, url, logUrl, opts, control);
  } catch (err) {
    if (control.signal.aborted) {
      canceled = true;
      return abortedRenderResult(control);
    }
    return renderErrorResult(pool, acquired?.page, err);
  } finally {
    if (acquired) await releaseAcquiredRender(pool, acquired, canceled);
  }
}

function makeControl(deadline: DeadlineHandle, timeoutMs: number, logger: Logger): RenderControl {
  const signal = deadline.signal;
  return {
    signal,
    timeoutMs,
    timedOut: (): boolean => deadline.timedOut(),
    wait: <T>(promise: Promise<T>): Promise<T> =>
      raceWithAbort(promise, signal, deadline.timedOut),
    ensureActive: (): void => {
      refreshDeadline(signal);
      if (signal.aborted) throw abortError(deadline.timedOut());
    },
    logger,
  };
}

function selectRenderDeadline(
  opts: RenderWaitOptions,
  timeoutMs: number,
): { deadline: DeadlineHandle; owned: boolean } | undefined {
  if (opts.deadline) return { deadline: opts.deadline, owned: false };
  if (opts.signal?.aborted) return undefined;
  return { deadline: startDeadline(timeoutMs, opts.signal), owned: true };
}

/**
 * fetch 路由③：用 playwright 渲染页面（复杂 SPA）。
 *
 * - `goto(commit)` + 有界 `domcontentloaded`：不把首屏脚本阻塞等同整页失败；
 * - `networkidle` 只做有界等待，超时继续（轮询正文）；
 * - 可选 `wait_for_selector`（配置），等异步内容出现；
 * - 轮询 `body.innerText` 长度，给 SPA 异步渲染留时间；
 * - `isolate=true` 时每次使用独立 context 并结束回收，不进入共享渲染串行链。
 */
export async function renderWithPlaywright(
  pool: BrowserPool,
  deps: RenderSettings,
  logger: Logger,
  url: string,
  opts: RenderWaitOptions = {},
): Promise<RenderResult> {
  if (!pool.enabled) {
    return { ok: false, errorMessage: "浏览器功能未启用（browser.enabled=false）" };
  }
  const timeoutMs = deps.browser.timeout_ms;
  const selected = selectRenderDeadline(opts, timeoutMs);
  if (!selected) return canceledRenderResult();
  const control = makeControl(selected.deadline, timeoutMs, logger);
  const run = () => executeRender(pool, deps, url, opts, control);
  try {
    return opts.isolate ? await run() : await serialize(run);
  } finally {
    if (selected.owned) selected.deadline.dispose();
  }
}
