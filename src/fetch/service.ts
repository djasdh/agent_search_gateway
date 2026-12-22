import type { Logger } from "../logger.js";
import type { BrowserPool } from "../browser/pool.js";
import { renderWithPlaywright } from "../browser/render.js";
import { invalidRefMessage, parseRef } from "../engines/ref.js";
import { ObjectResolveError, type ObjectLinks, type ObjectPlugin } from "../extensions/objects.js";
import { ErrorCodes, withCode } from "../utils/errors.js";
import {
  extractSafeErrorMetadata,
  type SafeErrorMetadata,
} from "../utils/error-diagnostics.js";
import {
  abortError,
  raceWithAbort,
  startDeadline,
  type DeadlineHandle,
} from "../utils/timeout.js";
import { FetchCache, type FetchCacheHit, type RenderMode } from "./cache.js";
import { BUILTIN_FETCH_SOURCE_ID } from "./capabilities.js";
import { formatBytes } from "./convert.js";
import { analyzeJsShell, countVisibleChars, type JsShellAnalysis } from "./content.js";
import { parseDataImage } from "./data-uri.js";
import {
  FULL_TEXT_LIMIT,
  normalizeOffset,
  sliceTextPage,
} from "./pagination.js";
import {
  credentialRejectMessage,
  checkUrlAllowed,
  directFetch,
  type DirectFetchResult,
  type FetchErrorKind,
} from "./direct.js";
import { createFlareSolverrClient, type FlareSolverrClient } from "./flaresolverr.js";
import {
  appendTruncationNote,
  browserFailureReason,
  capOutput,
  clampMaxChars,
  directErrorCode,
  directFailureSummary,
  extractPdfContent,
  hasPdfContentType,
  renderDirectText,
  renderHtmlContent,
  safeLogUrl,
} from "./page-content.js";
import type { FetchProvider } from "./plugins/types.js";
import type { FetchStore } from "./store.js";
import {
  FetchProviderSelectionError,
  FetchSourceInvalidError,
  type FetchProviderRegistry,
  type FetchSourceInvalidReason,
} from "./plugins/registry.js";
import {
  isNativeSourceId,
  runNativeFetchAttempts,
  selectNativeCandidates,
  type NativeFetchRunResult,
  type NativeSelection,
  type NativeSourceInvalidReason,
  type NativeStateStage,
} from "./native-routing.js";
import { nativeFetchProviders, type NativeFetchProvider } from "./providers/native.js";
import {
  ssrfOf,
  type BrowserSettings,
  type FetchSettings,
  type FlaresolverrSettings,
  type Secrets,
  type Settings,
} from "../settings/index.js";
import type { SourceState } from "../sources/state.js";

export { capOutput } from "./page-content.js";

/** fetch 的浏览器渲染策略；默认 auto（内容判空后自动升级）。 */
export type FetchRenderMode = "auto" | "always" | "never";

export interface FetchParams {
  url: string;
  /** 每段最大 Unicode 码点数；缺省使用 fetch.max_output_chars。 */
  maxChars?: number;
  /** 起始 Unicode 码点偏移（从 0 开始）；缺省 0。 */
  offset?: number;
  render?: FetchRenderMode;
  /** 普通 URL 的抓取来源：精确插件 id，或 builtin:web 只走内置通用抓取；缺省自动匹配。 */
  source?: string;
  /** 调用方取消信号（MCP handler signal 等）；中止时立即结束等待并返回取消错误。 */
  signal?: AbortSignal;
}

export interface FetchOutcome {
  ok: boolean;
  /** 内置错误码或插件自定义错误码。 */
  code?: string;
  text: string;
  /** 仅回退到后续插件成功后存在：按前面失败的错误码汇总次数。 */
  errorCounts?: Record<string, number>;
  /** 普通 URL 与 web@ 成功时的实际来源：插件 id、native:<vendor> 或 builtin:web。 */
  source?: string;
  /** 成功时可知的 URL（重定向/插件/渲染后的最终 URL，缺省为请求 URL）。 */
  url?: string;
  /** 可续读文本成功时的起始码点偏移。 */
  offset?: number;
  /** 可续读文本成功时的下一段偏移；没有更多内容时为 null。 */
  next_offset?: number | null;
  /** 本段是否因 max_chars 截断，或上游内容本身已截断（不可续读）。 */
  truncated?: boolean;
}

/** 内部抓取结果：额外记录上游截断与二进制元数据，不直接对外透出。 */
interface FetchRunOutcome extends FetchOutcome {
  /** 上游响应体/结构已截断（max_bytes、表格上限或原生源字节上限）。 */
  sourceTruncated?: boolean;
  /** 成功结果是二进制落盘元数据，不做文本分页切片。 */
  binaryMetadata?: boolean;
}

export interface FetchService {
  fetch(params: FetchParams): Promise<FetchOutcome>;
  /** 对象读取内部入口：与 URL fetch 路径严格区分，不新增 Agent 工具/参数。 */
  resolve(ref: string, params?: FetchResolveParams): Promise<FetchResolveOutcome>;
}

export interface FetchResolveParams {
  version?: string;
  /** 仅 web@：起始 Unicode 码点偏移（默认 0）；其他对象忽略。 */
  offset?: number;
  /** 仅 web@：每段最大 Unicode 码点数；其他对象忽略。 */
  maxChars?: number;
  signal?: AbortSignal;
}

/** 对象读取结果：成功时含网关补齐的 ref；web@ 仅交付 text 与分页元数据，不再重复 data，失败时沿用 FetchOutcome 错误格式。 */
export interface FetchResolveOutcome extends FetchOutcome, SafeErrorMetadata {
  ref: string;
  type?: string;
  data?: unknown;
  version?: string;
  links?: ObjectLinks;
}

/** createFetchService 所需设置切片。 */
export interface FetchServiceDeps {
  fetch: FetchSettings;
  flaresolverr: FlaresolverrSettings;
  browser: BrowserSettings;
  /** `/files/<id>` 的对外基址（由根节点按 gateway.host/port 计算）。 */
  files_base_url: string;
  plugins: {
    /** 进程级合并后的注册表（含外部扩展）；未配置或未命中时走通用抓取。 */
    registry?: FetchProviderRegistry;
    /** 已加载的对象插件，按 manifest.id（pluginId）索引。 */
    objects?: ReadonlyMap<string, ObjectPlugin>;
  };
  /**
   * 原生商业抓取源依赖；由根节点注入 settings / secrets / 共享 SourceState。
   * providers 仅用于测试或复用已构造列表，缺省时按契约加载 providers/native.ts。
   */
  native?: {
    settings: Settings;
    secrets: Secrets;
    state: SourceState;
    providers?: readonly NativeFetchProvider[];
  };
}

/** 保留对象命名空间：不走 URL 抓取插件，也不允许插件覆盖。 */
const WEB_OBJECT_TYPE = "web.page";
const FILE_OBJECT_TYPE = "file";

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withSourceTruncated(outcome: FetchRunOutcome, truncated: boolean): FetchRunOutcome {
  return truncated ? { ...outcome, sourceTruncated: true } : outcome;
}

/** 成功结果补齐实际来源与可知 URL；已有更精确值（如渲染后最终 URL）时不覆盖。 */
function withSuccessMeta(outcome: FetchRunOutcome, source: string, url: string): FetchRunOutcome {
  if (!outcome.ok) return outcome;
  return {
    ...outcome,
    ...(outcome.source === undefined ? { source } : {}),
    ...(outcome.url === undefined ? { url } : {}),
  };
}

/** 先拿到完整文本，再按 offset/maxChars 做唯一一次分页切片；二进制元数据不切片。 */
function sliceRunOutcome(
  outcome: FetchRunOutcome,
  offsetInput: number | undefined,
  limit: number,
): FetchOutcome {
  const { sourceTruncated, binaryMetadata, ...rest } = outcome;
  if (binaryMetadata) return rest;
  const page = sliceTextPage(outcome.text, offsetInput, limit);
  const offset = normalizeOffset(offsetInput);
  return {
    ...rest,
    text: page.text,
    offset,
    next_offset: page.nextOffset,
    truncated: page.truncated || sourceTruncated === true,
  };
}

function resolveFailure(
  ref: string,
  code: string,
  message: string,
  metadata: SafeErrorMetadata = {},
): FetchResolveOutcome {
  return {
    ok: false,
    ref,
    code,
    text: withCode(code, message),
    ...metadata,
  };
}

/** 抓取请求被调用方中止：不改 MCP 契约，沿用 FETCH_TIMEOUT 错误码与取消文本。 */
function canceledFetchOutcome(): FetchOutcome {
  const code = ErrorCodes.FETCH_TIMEOUT;
  return { ok: false, code, text: withCode(code, "抓取已取消") };
}

/** 普通抓取触及 fetch.timeout_ms 总期限：沿用 FETCH_TIMEOUT。 */
function timedOutFetchOutcome(timeoutMs: number): FetchOutcome {
  const code = ErrorCodes.FETCH_TIMEOUT;
  return { ok: false, code, text: withCode(code, `抓取超时 (>${timeoutMs}ms)`) };
}

function abortFailure(ref: string): FetchResolveOutcome {
  return resolveFailure(ref, "OBJECT_ABORTED", "对象读取已取消", {
    category: "cancelled",
    retryable: false,
  });
}

function resolveTimeoutFailure(ref: string, timeoutMs: number): FetchResolveOutcome {
  return resolveFailure(ref, "OBJECT_TIMEOUT", `对象读取超时 (>${timeoutMs}ms)`, {
    category: "timeout",
    retryable: true,
    timeoutMs,
  });
}

function resolveWebTimeoutFailure(ref: string, timeoutMs: number): FetchResolveOutcome {
  const outcome = timedOutFetchOutcome(timeoutMs);
  return { ok: false, ref, code: outcome.code, text: outcome.text };
}

function renderFailOutcome(message: string): FetchOutcome {
  const code = ErrorCodes.FETCH_RENDER_FAIL;
  return { ok: false, code, text: withCode(code, message) };
}

interface ProviderAttemptFailure {
  id: string;
  code: string;
  reason: string;
}

const SOURCE_INVALID_REASONS: Readonly<Record<FetchSourceInvalidReason | NativeSourceInvalidReason, string>> = {
  unknown: "未知的抓取来源",
  disabled: "抓取来源已禁用",
  no_match: "抓取来源不匹配该 URL",
  unavailable: "抓取来源不可用",
};

/** 显式来源无效：不出站，区别于执行失败。 */
function sourceInvalidOutcome(
  sourceId: string,
  reason: FetchSourceInvalidReason | NativeSourceInvalidReason,
): FetchOutcome {
  const code = ErrorCodes.FETCH_SOURCE_INVALID;
  return {
    ok: false,
    code,
    text: withCode(code, `${SOURCE_INVALID_REASONS[reason]}：${sourceId}`),
  };
}

function failureLines(attempts: readonly ProviderAttemptFailure[]): string {
  return attempts
    .map((item) => `- 插件 ${item.id}（${item.code}）：${item.reason}`)
    .join("\n");
}

function outcomeFailure(id: string, outcome: FetchOutcome): ProviderAttemptFailure {
  const code = outcome.code ?? ErrorCodes.FETCH_NETWORK;
  const prefix = `[${code}] `;
  const reason = outcome.text.startsWith(prefix)
    ? outcome.text.slice(prefix.length)
    : outcome.text;
  return { id, code, reason };
}

function fallbackSuccessOutcome<T extends FetchOutcome>(
  outcome: T,
  attempts: readonly ProviderAttemptFailure[],
): T {
  if (attempts.length === 0) return outcome;
  const counts = new Map<string, number>();
  for (const { code } of attempts) counts.set(code, (counts.get(code) ?? 0) + 1);
  return { ...outcome, errorCounts: Object.fromEntries(counts) };
}

function allPluginsFailedOutcome(attempts: readonly ProviderAttemptFailure[]): FetchOutcome | undefined {
  const first = attempts[0];
  if (!first) return undefined;
  return {
    ok: false,
    code: first.code,
    text: withCode(first.code, `抓取失败：\n${failureLines(attempts)}`),
  };
}

function isExplicitNativeSource(source: string | undefined): source is string {
  return source !== undefined && isNativeSourceId(source);
}

function nativeProvidersFor(nativeDeps: FetchServiceDeps["native"]): readonly NativeFetchProvider[] {
  if (!nativeDeps) return [];
  return nativeDeps.providers ?? nativeFetchProviders(nativeDeps.settings, nativeDeps.secrets);
}

type NativeNonFailureRunResult = Exclude<NativeFetchRunResult, { status: "failed" | "state_fault" }>;

function nativeNonFailureOutcome(result: NativeNonFailureRunResult, explicitId: string | undefined, timeoutMs: number, url: string): FetchRunOutcome {
  if (result.status === "invalid") return sourceInvalidOutcome(explicitId ?? "native", result.reason);
  if (result.status === "canceled") return canceledFetchOutcome();
  if (result.status === "timedOut") return timedOutFetchOutcome(timeoutMs);
  const success = withSourceTruncated(
    { ok: true, text: result.text, source: result.source, url },
    result.truncated === true,
  );
  return fallbackSuccessOutcome(success, result.attempts);
}

function allNativeAndWebFailedOutcome(attempts: readonly ProviderAttemptFailure[], webOutcome: FetchOutcome): FetchOutcome {
  const webAttempt = outcomeFailure(BUILTIN_FETCH_SOURCE_ID, webOutcome);
  const lines = [
    ...attempts.map((item) => `- 商业源 ${item.id}（${item.code}）：${item.reason}`),
    `- 内置抓取 ${webAttempt.id}（${webAttempt.code}）：${webAttempt.reason}`,
  ].join("\n");
  const first = attempts[0] ?? webAttempt;
  return { ok: false, code: first.code, text: withCode(first.code, `抓取失败：\n${lines}`) };
}

function selectionFailureOutcome(error: unknown, attempts: readonly ProviderAttemptFailure[]): FetchOutcome {
  if (error instanceof FetchSourceInvalidError) return sourceInvalidOutcome(error.sourceId, error.reason);
  if (!(error instanceof FetchProviderSelectionError)) throw error;
  const code = ErrorCodes.FETCH_NETWORK;
  const detail = attempts.length ? `\n已尝试插件：\n${failureLines(attempts)}` : "";
  return { ok: false, code, text: withCode(code, error.message + detail) };
}

function parseSelectableUrl(rawUrl: string): URL | undefined {
  try {
    const url = new URL(rawUrl);
    return credentialRejectMessage(url) ? undefined : url;
  } catch {
    return undefined;
  }
}

function renderFailureDetail(errors: string[]): string {
  return errors.length > 0 ? `（${errors.join("；")}）` : "";
}

const STATIC_FAILURE_HINTS: Readonly<Partial<Record<FetchErrorKind, string>>> = {
  unsupported_type: "\n\n该内容类型无法处理。",
  blocked_private_ip: "\n\n出于安全考虑已阻止内网地址访问。",
  timeout: "\n\n目标站响应过慢。",
};

function invalidRefOutcome(ref: string): FetchResolveOutcome {
  return resolveFailure(
    ref,
    "OBJECT_INVALID_REF",
    invalidRefMessage(ref) ?? `无效的对象引用：${ref}`,
  );
}

function resolveDeadlineFailure(
  ref: string,
  pluginId: string,
  deadline: DeadlineHandle,
  timeoutMs: number,
): FetchResolveOutcome | undefined {
  if (deadline.canceled()) return abortFailure(ref);
  if (!deadline.timedOut()) return undefined;
  if (pluginId === "web") return resolveWebTimeoutFailure(ref, timeoutMs);
  return resolveTimeoutFailure(ref, timeoutMs);
}

function resolveErrorFailure(
  ref: string,
  pluginId: string,
  deadline: DeadlineHandle,
  timeoutMs: number,
  error: unknown,
): FetchResolveOutcome {
  const failure = resolveDeadlineFailure(ref, pluginId, deadline, timeoutMs);
  if (failure) return failure;
  if (pluginId === "web") {
    return resolveFailure(ref, "OBJECT_RESOLVE_FAILED", "web@ 对象读取失败");
  }
  if (pluginId === "file") {
    return resolveFailure(ref, "OBJECT_RESOLVE_FAILED", "file@ 对象读取失败");
  }
  return pluginErrorFailure(ref, error);
}

function fetchDeadlineFailure(
  deadline: DeadlineHandle,
  timeoutMs: number,
): FetchOutcome | undefined {
  if (deadline.canceled()) return canceledFetchOutcome();
  if (deadline.timedOut()) return timedOutFetchOutcome(timeoutMs);
  return undefined;
}

function checkDeadline(deadline: DeadlineHandle): void {
  if (deadline.canceled()) throw abortError();
  if (deadline.expired()) throw abortError(true);
}

function resolvedPluginOutcome(
  ref: string,
  resolved: { type: string; data: unknown; version?: string; links?: ObjectLinks },
): FetchResolveOutcome {
  return {
    ok: true,
    ref,
    type: resolved.type,
    data: resolved.data,
    ...(resolved.version !== undefined ? { version: resolved.version } : {}),
    ...(resolved.links !== undefined ? { links: resolved.links } : {}),
    text: textOfData(resolved.data),
  };
}

function pluginErrorFailure(ref: string, error: unknown): FetchResolveOutcome {
  const metadata = extractSafeErrorMetadata(error);
  if (error instanceof ObjectResolveError) {
    return resolveFailure(ref, error.code, error.message, metadata);
  }
  const rawCode = (error as { code?: unknown } | null | undefined)?.code;
  const code =
    typeof rawCode === "string" && rawCode.trim().length > 0
      ? rawCode.trim()
      : "OBJECT_RESOLVE_FAILED";
  return resolveFailure(ref, code, `对象 ${ref} 读取失败：${errorMessageOf(error)}`, metadata);
}

function textOfData(data: unknown): string {
  if (typeof data === "string") return data;
  try {
    const serialized = JSON.stringify(data);
    return serialized ?? String(data);
  } catch {
    return String(data);
  }
}

function shouldUpgradeToFlareSolverr(
  flaresolverr: FlaresolverrSettings,
  direct: DirectFetchResult,
): boolean {
  if (!flaresolverr.enabled) return false;
  if (direct.ok) return false;
  if (direct.errorKind === "http" && direct.status !== undefined) {
    return flaresolverr.trigger_status.includes(direct.status);
  }
  return false;
}

const RENDER_NOTE = "\n\n> 注：此页面通过浏览器渲染获取。";

/** 内嵌 data: 图片的落盘上限：单张 2MB、单次 10MB / 20 张。 */
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_INLINE_IMAGE_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_IMAGES = 20;

/**
 * 日志/错误文本里抹掉 URL 凭据（https://user:pass@host/ → https://host/），
 * 防止密码被写进日志。解析失败原样返回（无法安全改写）。
 */
export function redactUrl(u: string): string {
  try {
    const parsed = new URL(u);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return u;
  }
}

interface RenderedHtml {
  text: string;
  /** 不含标题的正文 markdown（用于判断是否有图片/链接等非文本内容）。 */
  markdown: string;
  /** 截断前的正文可见字符数（不含标题）。 */
  contentChars: number;
}

type BrowserEngine = "playwright" | "flaresolverr";

interface BrowserRenderOutcome {
  ok: boolean;
  /** 渲染后的 markdown（不含“浏览器渲染获取”注释，便于比较正文长度）。 */
  text?: string;
  url?: string;
  mode?: BrowserEngine;
  errors: string[];
}

type BrowserStep =
  | { kind: "done"; text: string; url?: string; mode: BrowserEngine }
  | { kind: "retry"; error: string }
  | { kind: "canceled" };

interface BrowserEngineEntry {
  engine: BrowserEngine;
  run: (ctx: FetchRunContext) => Promise<BrowserStep>;
}

interface HtmlDirectPage {
  md: RenderedHtml;
  full: string;
  analysis: JsShellAnalysis;
  plugin: string | undefined;
  sourceTruncated: boolean;
  url: string;
}

interface FetchRunContext {
  deadline: DeadlineHandle;
  url: string;
  mode: FetchRenderMode;
  logUrl: string;
  provider: FetchProvider | undefined;
  hideLocalPath: boolean;
}

function buildRunContext(
  params: FetchParams,
  deadline: DeadlineHandle,
  hideLocalPath: boolean,
): FetchRunContext {
  return {
    deadline,
    url: params.url,
    mode: params.render ?? "auto",
    logUrl: safeLogUrl(params.url),
    provider: undefined,
    hideLocalPath,
  };
}


interface ChosenBrowserContent {
  text: string;
  url: string;
  sourceTruncated: boolean;
  useRendered: boolean;
}

function chooseBrowserContent(page: HtmlDirectPage, rendered: BrowserRenderOutcome): ChosenBrowserContent {
  const renderedText = rendered.text ?? "";
  const useRendered = countVisibleChars(renderedText) > countVisibleChars(page.full);
  if (!useRendered) {
    return { text: page.full, url: page.url, sourceTruncated: page.sourceTruncated, useRendered };
  }
  return {
    text: renderedText + RENDER_NOTE,
    url: rendered.url ?? page.url,
    sourceTruncated: false,
    useRendered,
  };
}

export function createFetchService(
  deps: FetchServiceDeps,
  logger: Logger,
  browserPool?: BrowserPool,
  store?: FetchStore,
  /** 进程级共享的 FlareSolverr 客户端；缺省时自建（单测 / 独立使用）。 */
  flareSolverr?: FlareSolverrClient,
): FetchService {
  const fetchSettings = deps.fetch;
  const ssrf = ssrfOf(fetchSettings);
  const fsClient = flareSolverr ?? createFlareSolverrClient({ flaresolverr: deps.flaresolverr, ssrf });
  const cache = new FetchCache(fetchSettings.cache_max_entries, fetchSettings.cache_ttl_ms);
  const objectPlugins = deps.plugins.objects ?? new Map<string, ObjectPlugin>();
  const filesRouteEnabled = fetchSettings.files_route !== false;

  async function renderWithHtml(
    ctx: FetchRunContext,
    html: string,
    baseUrl: string,
  ): Promise<RenderedHtml> {
    const { deadline } = ctx;
    checkDeadline(deadline);
    const imageStore = filesRouteEnabled ? store : undefined;
    let inlineImages = 0;
    let inlineBytes = 0;
    const resolveImage = imageStore
      ? (src: string): string | undefined => {
          if (deadline.expired()) return undefined;
          if (inlineImages >= MAX_INLINE_IMAGES) return undefined;
          const parsed = parseDataImage(src);
          if (!parsed) return undefined;
          if (parsed.bytes.length > MAX_INLINE_IMAGE_BYTES) return undefined;
          if (inlineBytes + parsed.bytes.length > MAX_INLINE_IMAGE_TOTAL_BYTES) return undefined;
          if (deadline.expired()) return undefined;
          inlineImages += 1;
          inlineBytes += parsed.bytes.length;
          const f = imageStore.put(
            parsed.bytes,
            { contentType: parsed.contentType, sourceUrl: baseUrl },
            () => checkDeadline(deadline),
          );
          return `${deps.files_base_url}${f.url}`;
        }
      : undefined;

    const content = renderHtmlContent(html, {
      structural: fetchSettings.structural,
      baseUrl,
      maxOutputChars: FULL_TEXT_LIMIT,
      ...(resolveImage ? { resolveImage } : {}),
    });
    checkDeadline(deadline);
    if (inlineImages > 0) {
      logger.debug(
        `fetch inline images stored: ${inlineImages} (${inlineBytes} bytes) ${safeLogUrl(baseUrl)}`,
      );
    }
    return content;
  }

  const pwPool = browserPool?.enabled ? browserPool : undefined;

  function pageLimit(value: number | undefined): number {
    return clampMaxChars(value) ?? fetchSettings.max_output_chars;
  }

  function directCacheMode(ctx: FetchRunContext): RenderMode | undefined {
    if (ctx.mode === "always") return undefined;
    return ctx.mode === "auto" ? "auto" : "direct";
  }

  function cachedSet(
    ctx: FetchRunContext,
    mode: RenderMode,
    text: string,
    meta: { url?: string; sourceTruncated?: boolean } = {},
  ): void {
    checkDeadline(ctx.deadline);
    cache.setEntry(mode, ctx.url, text, meta);
  }

  function directFailureHint(kind: FetchErrorKind | undefined): string {
    if (kind === "too_large") {
      return `\n\n如需下载请调大 fetch.max_download_bytes（当前上限 ${formatBytes(fetchSettings.max_download_bytes)}）。`;
    }
    return kind === undefined ? "" : STATIC_FAILURE_HINTS[kind] ?? "";
  }

  /** 文本类响应：轻转换（JSON/CSV/XML）后直出；全文受 max_bytes 约束，分页由外层统一切片。 */
  function renderText(direct: DirectFetchResult, ctx: FetchRunContext): FetchRunOutcome {
    checkDeadline(ctx.deadline);
    const url = direct.finalUrl ?? ctx.url;
    const rendered = renderDirectText(direct, fetchSettings.max_bytes, FULL_TEXT_LIMIT);
    const outcome = withSourceTruncated({ ok: true, text: rendered.text, url }, rendered.truncated);
    // 204/205 等空响应体：ok=true 但绝不能返回空字符串，否则 agent 会以为没拿到内容。
    if (rendered.empty) {
      logger.debug(`fetch empty body (${rendered.base || "unknown"}): ${ctx.logUrl}`);
      return outcome;
    }
    // 插件结果不进缓存：评论/直链这类产物会随调用变化，缓存会让续传和直链刷新失效。
    const cacheMode = directCacheMode(ctx);
    const meta = { url, sourceTruncated: rendered.truncated };
    if (!direct.plugin && cacheMode) cachedSet(ctx, cacheMode, rendered.text, meta);
    logger.debug(`fetch done (${rendered.base}): ${ctx.logUrl} (${rendered.text.length} chars)`);
    return outcome;
  }

  async function tryPdfTextOutcome(
    direct: DirectFetchResult,
    bytes: Buffer,
    ctx: FetchRunContext,
  ): Promise<FetchRunOutcome | undefined> {
    // 取件插件产物 = 明确的「取件」语义：不抽正文，直接落盘给链接（D16 / D22）
    if (direct.plugin !== undefined || !hasPdfContentType(direct)) return undefined;
    const { deadline } = ctx;
    const url = direct.finalUrl ?? ctx.url;
    const pdf = await extractPdfContent(bytes, deadline, FULL_TEXT_LIMIT);
    checkDeadline(deadline);
    if (pdf.status === "failed") {
      logger.warn(`PDF 抽取失败，改为落盘: ${ctx.logUrl}`);
      return undefined;
    }
    if (pdf.status === "empty") {
      logger.debug(`fetch pdf 无文本层，改为落盘: ${ctx.logUrl}`);
      return undefined;
    }
    const cacheMode = directCacheMode(ctx);
    if (cacheMode) cachedSet(ctx, cacheMode, pdf.text, { url });
    logger.debug(`fetch pdf done: ${ctx.logUrl} (${pdf.pages}p, ${pdf.text.length} chars)`);
    return { ok: true, text: pdf.text, url };
  }

  function unsupportedBinaryOutcome(contentType: string): FetchOutcome {
    const code = ErrorCodes.FETCH_UNSUPPORTED_TYPE;
    return {
      ok: false,
      code,
      text: withCode(code, `非网页内容（${contentType || "未知"}），且未启用产物落盘。`),
    };
  }

  function storeBinaryOutcome(
    targetStore: FetchStore,
    bytes: Buffer,
    direct: DirectFetchResult,
    contentType: string,
    ctx: FetchRunContext,
  ): FetchRunOutcome {
    const f = targetStore.put(
      bytes,
      { contentType, sourceUrl: direct.finalUrl ?? ctx.url },
      () => checkDeadline(ctx.deadline),
    );
    logger.debug(
      `fetch stored: ${ctx.logUrl} (${f.size} bytes${f.deduped ? ", deduped" : ""})`,
    );
    const lines = [
      "已下载文件（非网页内容，正文未注入上下文）。",
      "",
      `- 类型：${contentType}`,
      `- 大小：${f.size} 字节`,
      `- sha256：${f.id}`,
      ...(ctx.hideLocalPath ? [] : [`- 本地路径：${f.path}`]),
      filesRouteEnabled
        ? `- 下载链接：${deps.files_base_url}${f.url}`
        : `- 文件引用：file@${f.id}`,
    ];
    return { ok: true, text: lines.join("\n"), binaryMetadata: true };
  }

  /**
   * 二进制/PDF：PDF 优先抽正文；抽不到（扫描件/解析失败）或本就是其它二进制 → 落盘 + 双链接。
   * 二进制结果**不进**文本缓存：文件可能被 TTL 清走，缓存里的链接会失效。
   */
  async function renderBinary(
    direct: DirectFetchResult,
    ctx: FetchRunContext,
  ): Promise<FetchRunOutcome> {
    const { deadline } = ctx;
    const contentType = direct.contentType ?? "application/octet-stream";
    const bytes = direct.bytes ?? Buffer.alloc(0);
    checkDeadline(deadline);
    const pdfOutcome = await tryPdfTextOutcome(direct, bytes, ctx);
    if (pdfOutcome) return pdfOutcome;
    if (!store) return unsupportedBinaryOutcome(contentType);
    checkDeadline(deadline);
    return storeBinaryOutcome(store, bytes, direct, contentType, ctx);
  }

  function browserOrder(prefer: BrowserEngine): BrowserEngineEntry[] {
    const playwrightEntry: BrowserEngineEntry | undefined = pwPool
      ? {
          engine: "playwright",
          run: (ctx) => renderPlaywrightStep(pwPool, ctx),
        }
      : undefined;
    const flareEntry: BrowserEngineEntry | undefined = deps.flaresolverr.enabled
      ? {
          engine: "flaresolverr",
          run: (ctx) => renderFlareStep(ctx),
        }
      : undefined;
    const entries =
      prefer === "flaresolverr"
        ? [flareEntry, playwrightEntry]
        : [playwrightEntry, flareEntry];
    return entries.filter((entry): entry is BrowserEngineEntry => entry !== undefined);
  }

  async function attemptBrowserEngine(
    entry: BrowserEngineEntry,
    ctx: FetchRunContext,
  ): Promise<BrowserStep> {
    if (ctx.deadline.expired()) return { kind: "canceled" };
    const cached = cache.getEntry(entry.engine, ctx.url);
    if (cached !== undefined) {
      logger.debug(`fetch cache hit (${entry.engine}): ${ctx.logUrl}`);
      return { kind: "done", text: cached.text, url: cached.url ?? ctx.url, mode: entry.engine };
    }
    return entry.run(ctx);
  }

  async function acceptRenderedHtml(
    engine: BrowserEngine,
    page: { html: string; finalUrl?: string },
    ctx: FetchRunContext,
  ): Promise<BrowserStep> {
    const url = page.finalUrl ?? ctx.url;
    const md = await renderWithHtml(ctx, page.html, url);
    if (ctx.deadline.expired()) return { kind: "canceled" };
    const analysis = analyzeJsShell(page.html, md.contentChars);
    if (md.contentChars > 0 && analysis.reason !== "cf") {
      cachedSet(ctx, engine, md.text, { url });
      return { kind: "done", text: md.text, url, mode: engine };
    }
    const reason = analysis.reason === "cf" ? "仍为 Cloudflare 挑战页" : "渲染结果无正文";
    return { kind: "retry", error: `${engine}: ${reason}` };
  }

  async function renderPlaywrightStep(
    pool: BrowserPool,
    ctx: FetchRunContext,
  ): Promise<BrowserStep> {
    const { deadline } = ctx;
    logger.debug(`fetch render via playwright: ${ctx.logUrl}`);
    const pw = await renderWithPlaywright(
      pool,
      { browser: deps.browser, ssrf },
      logger,
      ctx.url,
      { minTextChars: 1, signal: deadline.signal },
    );
    if (deadline.expired()) return { kind: "canceled" };
    if (!pw.ok || !pw.html) {
      return { kind: "retry", error: `playwright: ${browserFailureReason(pw.errorCode)}` };
    }
    return acceptRenderedHtml("playwright", { html: pw.html, finalUrl: pw.finalUrl }, ctx);
  }

  async function renderFlareStep(ctx: FetchRunContext): Promise<BrowserStep> {
    logger.debug(`fetch render via FlareSolverr: ${ctx.logUrl}`);
    const fs = await fsClient.requestGet(ctx.url, ctx.deadline.signal, ctx.deadline);
    if (ctx.deadline.expired()) return { kind: "canceled" };
    if (!fs.ok) {
      return { kind: "retry", error: "flaresolverr: 渲染失败" };
    }
    if (fs.renderedHtml === undefined) return { kind: "retry", error: "flaresolverr: 失败" };
    return acceptRenderedHtml(
      "flaresolverr",
      { html: fs.renderedHtml, finalUrl: fs.finalUrl },
      ctx,
    );
  }

  /**
   * 按偏好顺序尝试 playwright / FlareSolverr，返回第一份非空正文。
   * CF 挑战页即使有少量文字也不算成功，继续下一个引擎。
   */
  async function renderViaBrowser(
    ctx: FetchRunContext,
    prefer: BrowserEngine,
  ): Promise<BrowserRenderOutcome> {
    const order = browserOrder(prefer);
    if (order.length === 0) return { ok: false, errors: ["浏览器渲染未启用"] };
    const errors: string[] = [];
    for (const entry of order) {
      const step = await attemptBrowserEngine(entry, ctx);
      if (step.kind === "canceled") return { ok: false, errors: ["浏览器渲染已取消"] };
      if (step.kind === "done") {
        return { ok: true, text: step.text, ...(step.url ? { url: step.url } : {}), mode: step.mode, errors };
      }
      errors.push(step.error);
    }
    return { ok: false, errors };
  }

  /** 403 / 405 / 429：沿用 FlareSolverr 优先、playwright 兜底。 */
  async function renderBlocked(ctx: FetchRunContext): Promise<FetchRunOutcome> {
    const rendered = await renderViaBrowser(ctx, "flaresolverr");
    if (rendered.ok && rendered.text) {
      return { ok: true, text: rendered.text + RENDER_NOTE, url: rendered.url ?? ctx.url };
    }
    return renderFailOutcome(
      `浏览器渲染失败${renderFailureDetail(rendered.errors)}。目标站可能有强反爬或网络异常。`,
    );
  }

  function cachedHitOutcome(ctx: FetchRunContext, hit: FetchCacheHit, text: string): FetchRunOutcome {
    return withSourceTruncated(
      { ok: true, text, source: BUILTIN_FETCH_SOURCE_ID, url: hit.url ?? ctx.url },
      hit.sourceTruncated === true,
    );
  }

  function cachedDirectOutcome(
    ctx: FetchRunContext,
    cacheMode: "auto" | "direct",
  ): FetchRunOutcome | undefined {
    const hit = cache.getEntry(cacheMode, ctx.url);
    if (hit === undefined) return undefined;
    logger.debug(`fetch cache hit (${cacheMode}): ${ctx.logUrl}`);
    return cachedHitOutcome(ctx, hit, hit.text);
  }

  function cachedAlwaysOutcome(ctx: FetchRunContext): FetchRunOutcome | undefined {
    const hit =
      cache.getEntry("playwright", ctx.url) ??
      cache.getEntry("flaresolverr", ctx.url);
    if (hit === undefined) return undefined;
    logger.debug(`fetch cache hit (always): ${ctx.logUrl}`);
    return cachedHitOutcome(ctx, hit, hit.text + RENDER_NOTE);
  }

  function cachedFetchOutcome(ctx: FetchRunContext): FetchRunOutcome | undefined {
    // 插件接管判定先于缓存：避免按 URL 回放通用缓存绕过插件；插件结果也不写回通用缓存。
    if (ctx.provider) return undefined;
    if (ctx.mode === "always") return cachedAlwaysOutcome(ctx);
    // 缓存按模式隔离：auto 缓存最终结果，never 复用 direct；always 只复用渲染结果。
    const cacheMode = ctx.mode === "auto" ? "auto" : "direct";
    return cachedDirectOutcome(ctx, cacheMode);
  }

  function hasCredentialUserInfo(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      return parsed.username !== "" || parsed.password !== "";
    } catch {
      return false;
    }
  }

  function directFailureMessage(rawUrl: string, direct: DirectFetchResult): string {
    const code = directErrorCode(direct);
    if (code === ErrorCodes.FETCH_INVALID_URL && hasCredentialUserInfo(rawUrl)) {
      return `抓取失败（${direct.errorKind}）：URL 不允许包含用户名或密码`;
    }
    return `${directFailureSummary(direct)}${directFailureHint(direct.errorKind)}`;
  }

  function directFailureOutcome(
    ctx: FetchRunContext,
    direct: DirectFetchResult,
  ): FetchOutcome {
    // 插件自定义错误码优先，避免被包成 FETCH_NETWORK。
    if (direct.errorCode) {
      const msg = direct.errorMessage ?? "未知错误";
      logger.debug(`fetch failed (plugin code ${direct.errorCode}): ${ctx.logUrl}`);
      return { ok: false, code: direct.errorCode, text: withCode(direct.errorCode, msg) };
    }
    const code = directErrorCode(direct);
    logger.debug(`fetch failed: ${ctx.logUrl} kind=${direct.errorKind}`);
    return { ok: false, code, text: withCode(code, directFailureMessage(ctx.url, direct)) };
  }

  /** direct 失败且 HTTP 状态命中 trigger_status → 浏览器反爬链路；插件错误不降级。 */
  async function blockedFallbackOutcome(
    ctx: FetchRunContext,
    direct: DirectFetchResult,
  ): Promise<FetchRunOutcome | undefined> {
    if (direct.plugin !== undefined) return undefined;
    if (ctx.mode === "never") return undefined;
    if (!shouldUpgradeToFlareSolverr(deps.flaresolverr, direct)) return undefined;
    const blocked = await renderBlocked(ctx);
    checkDeadline(ctx.deadline);
    return blocked;
  }

  async function handleDirectFailure(
    ctx: FetchRunContext,
    direct: DirectFetchResult,
  ): Promise<FetchRunOutcome> {
    const blocked = await blockedFallbackOutcome(ctx, direct);
    if (blocked) return blocked;
    return directFailureOutcome(ctx, direct);
  }

  function autoNoFallbackOutcome(
    ctx: FetchRunContext,
    page: HtmlDirectPage,
  ): FetchRunOutcome {
    if (page.md.markdown.trim().length === 0) {
      return renderFailOutcome(
        "页面正文为空，疑似依赖 JavaScript；自动渲染已关闭（flaresolverr.fallback_on_empty=false）。可改用 render=always。",
      );
    }
    const text = `${page.full}\n\n> 注：页面疑似依赖 JavaScript，但自动渲染已关闭（flaresolverr.fallback_on_empty=false）。`;
    cachedSet(ctx, "auto", text, { url: page.url, sourceTruncated: page.sourceTruncated });
    return withSourceTruncated({ ok: true, text, url: page.url }, page.sourceTruncated);
  }

  function jsNeverOutcome(ctx: FetchRunContext, page: HtmlDirectPage): FetchRunOutcome {
    if (page.md.markdown.trim().length === 0) {
      return renderFailOutcome(
        "页面正文为空，疑似依赖 JavaScript 渲染（render=never）。可改用 render=auto 或 render=always。",
      );
    }
    const text = `${page.full}\n\n> 注：页面疑似依赖 JavaScript；如需完整内容请使用 render=auto 或 render=always。`;
    cachedSet(ctx, "direct", text, { url: page.url, sourceTruncated: page.sourceTruncated });
    return withSourceTruncated({ ok: true, text, url: page.url }, page.sourceTruncated);
  }

  function jsWarningOutcome(
    ctx: FetchRunContext,
    page: HtmlDirectPage,
  ): FetchRunOutcome | undefined {
    if (ctx.mode === "auto" && page.analysis.likely) return autoNoFallbackOutcome(ctx, page);
    if (ctx.mode === "never" && page.analysis.likely) return jsNeverOutcome(ctx, page);
    return undefined;
  }

  function finishDirectHtml(
    ctx: FetchRunContext,
    page: HtmlDirectPage,
    cacheMode: RenderMode | undefined,
  ): FetchRunOutcome {
    const meta = { url: page.url, sourceTruncated: page.sourceTruncated };
    if (cacheMode !== undefined) cachedSet(ctx, cacheMode, page.full, meta);
    logger.debug(`fetch done: ${ctx.logUrl} (${page.md.text.length} chars, render=${ctx.mode})`);
    return withSourceTruncated({ ok: true, text: page.full, url: page.url }, page.sourceTruncated);
  }

  function noBrowserOutcome(ctx: FetchRunContext, page: HtmlDirectPage): FetchRunOutcome {
    // 插件自己负责内容；显式 always 也不改写插件结果。
    if (page.plugin !== undefined) return finishDirectHtml(ctx, page, undefined);
    const warned = jsWarningOutcome(ctx, page);
    if (warned) return warned;
    return finishDirectHtml(ctx, page, ctx.mode === "auto" ? "auto" : "direct");
  }

  async function renderDirectHtml(
    ctx: FetchRunContext,
    direct: DirectFetchResult,
  ): Promise<HtmlDirectPage> {
    const html = direct.html ?? "";
    const url = direct.finalUrl ?? ctx.url;
    const md = await renderWithHtml(ctx, html, url);
    checkDeadline(ctx.deadline);
    const full = appendTruncationNote(md.text, direct.truncated, fetchSettings.max_bytes, "页面");
    return {
      md,
      full,
      analysis: analyzeJsShell(html, md.contentChars),
      plugin: direct.plugin,
      sourceTruncated: direct.truncated === true,
      url,
    };
  }

  function shouldBrowserRender(ctx: FetchRunContext, page: HtmlDirectPage): boolean {
    return (
      page.plugin === undefined &&
      (ctx.mode === "always" ||
        (ctx.mode === "auto" && page.analysis.likely && deps.flaresolverr.fallback_on_empty))
    );
  }

  function browserSuccessOutcome(
    ctx: FetchRunContext,
    page: HtmlDirectPage,
    rendered: BrowserRenderOutcome,
  ): FetchRunOutcome {
    const chosen = chooseBrowserContent(page, rendered);
    // auto 缓存最终结果；always 且 direct 更完整时也写 auto，避免下次重复渲染。
    if (ctx.mode === "auto" || !chosen.useRendered) {
      cachedSet(ctx, "auto", chosen.text, {
        url: chosen.url,
        sourceTruncated: chosen.sourceTruncated,
      });
    }
    logger.debug(
      `fetch done: ${ctx.logUrl} (render=${ctx.mode}, used=${chosen.useRendered ? rendered.mode : "direct"})`,
    );
    return withSourceTruncated({ ok: true, text: chosen.text, url: chosen.url }, chosen.sourceTruncated);
  }

  function browserFailureOutcome(
    ctx: FetchRunContext,
    page: HtmlDirectPage,
    rendered: BrowserRenderOutcome,
  ): FetchRunOutcome {
    const detail = renderFailureDetail(rendered.errors);
    // 渲染失败：direct 有正文（含图片/链接等非文本内容）就保留，绝不让“渲染失败”把已有内容吞掉。
    if (page.md.markdown.trim().length > 0) {
      const text = `${page.full}\n\n> 注：浏览器渲染失败${detail}，已返回直连内容。`;
      const cacheMode = ctx.mode === "auto" ? "auto" : "direct";
      cachedSet(ctx, cacheMode, text, { url: page.url, sourceTruncated: page.sourceTruncated });
      return withSourceTruncated({ ok: true, text, url: page.url }, page.sourceTruncated);
    }
    return renderFailOutcome(
      `页面疑似依赖 JavaScript 或需要登录，浏览器渲染后仍无正文${detail}。`,
    );
  }

  /** 浏览器渲染：CF 挑战优先 FlareSolverr，普通 JS 空壳优先本地 playwright。 */
  async function renderBrowserOutcome(
    ctx: FetchRunContext,
    page: HtmlDirectPage,
  ): Promise<FetchRunOutcome> {
    checkDeadline(ctx.deadline);
    const prefer = page.analysis.reason === "cf" ? "flaresolverr" : "playwright";
    const rendered = await renderViaBrowser(ctx, prefer);
    checkDeadline(ctx.deadline);
    if (rendered.ok && rendered.text) {
      return browserSuccessOutcome(ctx, page, rendered);
    }
    return browserFailureOutcome(ctx, page, rendered);
  }

  async function handleDirectHtml(
    ctx: FetchRunContext,
    direct: DirectFetchResult,
  ): Promise<FetchRunOutcome> {
    const page = await renderDirectHtml(ctx, direct);
    if (shouldBrowserRender(ctx, page)) return renderBrowserOutcome(ctx, page);
    return noBrowserOutcome(ctx, page);
  }

  async function handleDirectResult(
    ctx: FetchRunContext,
    direct: DirectFetchResult,
  ): Promise<FetchRunOutcome> {
    if (!direct.ok) return handleDirectFailure(ctx, direct);
    // 非 HTML 的直出路径：不走 FlareSolverr / playwright（那些是给 HTML 反爬的）。
    if (direct.kind === "binary") {
      const outcome = await renderBinary(direct, ctx);
      checkDeadline(ctx.deadline);
      return outcome;
    }
    if (direct.kind === "text") return renderText(direct, ctx);
    return handleDirectHtml(ctx, direct);
  }

  function requestDirect(ctx: FetchRunContext): Promise<DirectFetchResult> {
    return directFetch(
      { fetch: fetchSettings },
      ctx.url,
      logger,
      {
        ...(ctx.provider ? { provider: ctx.provider } : {}),
        deadline: ctx.deadline,
      },
    );
  }

  /** 单次执行（通用或已选中 provider）；缓存与期限语义一致。 */
  async function runDirectAttempt(ctx: FetchRunContext): Promise<FetchRunOutcome> {
    const cached = cachedFetchOutcome(ctx);
    if (cached) return cached;
    const direct = await requestDirect(ctx);
    checkDeadline(ctx.deadline);
    const outcome = await handleDirectResult(ctx, direct);
    const source = ctx.provider?.id ?? BUILTIN_FETCH_SOURCE_ID;
    return withSuccessMeta(outcome, source, direct.finalUrl ?? ctx.url);
  }

  /**
   * 懒匹配并顺序尝试匹配插件：成功即停；失败只在其余匹配项间回退，绝不落回通用。
   * 返回 undefined 仅表示自动模式没有任何匹配项（调用方走通用抓取）。
   */
  async function fetchWithPlugins(
    registry: FetchProviderRegistry,
    url: URL,
    baseCtx: FetchRunContext,
    source: string | undefined,
  ): Promise<FetchRunOutcome | undefined> {
    const attempts: ProviderAttemptFailure[] = [];
    try {
      for (const provider of registry.candidates(url, source)) {
        checkDeadline(baseCtx.deadline);
        const outcome = await runDirectAttempt({ ...baseCtx, provider });
        checkDeadline(baseCtx.deadline);
        if (outcome.ok) return fallbackSuccessOutcome(outcome, attempts);
        attempts.push(outcomeFailure(provider.id, outcome));
      }
    } catch (error) {
      return selectionFailureOutcome(error, attempts);
    }
    return allPluginsFailedOutcome(attempts);
  }

  function warnNativeStateFault(stage: NativeStateStage, ctx: FetchRunContext): void {
    // 只记录阶段与脱敏 URL，不输出底层异常文本，避免泄露状态库路径/密钥。
    logger.warn(`fetch native state failure (${stage}): ${ctx.logUrl}`);
  }

  async function nativeStateFallback(stage: NativeStateStage, ctx: FetchRunContext): Promise<FetchRunOutcome> {
    warnNativeStateFault(stage, ctx);
    return runDirectAttempt(ctx);
  }

  async function finishNativeFailure(attempts: readonly ProviderAttemptFailure[], ctx: FetchRunContext): Promise<FetchRunOutcome> {
    const webOutcome = await runDirectAttempt(ctx);
    checkDeadline(ctx.deadline);
    if (attempts.length === 0) return webOutcome;
    if (webOutcome.ok) return fallbackSuccessOutcome(webOutcome, attempts);
    return allNativeAndWebFailedOutcome(attempts, webOutcome);
  }

  async function runSelectedNative(
    selection: Extract<NativeSelection, { ok: true }>,
    explicitId: string | undefined,
    url: URL,
    ctx: FetchRunContext,
    nativeDeps: NonNullable<FetchServiceDeps["native"]>,
  ): Promise<FetchRunOutcome> {
    // 沿用协议、凭据与 SSRF 规则；校验失败原样走 Web 保留错误语义，不调用第三方。
    const check = await raceWithAbort(checkUrlAllowed(fetchSettings, url), ctx.deadline.signal, ctx.deadline.timedOut);
    checkDeadline(ctx.deadline);
    if (!check.ok) return runDirectAttempt(ctx);
    const result = await runNativeFetchAttempts({
      candidates: selection.candidates,
      explicit: selection.explicit,
      state: nativeDeps.state,
      deadline: ctx.deadline,
      timeoutMs: fetchSettings.timeout_ms,
      url,
      log: (message) => logger.debug(`${message} ${ctx.logUrl}`),
      warnStateFault: (stage) => warnNativeStateFault(stage, ctx),
    });
    if (result.status === "state_fault") return nativeStateFallback(result.stage, ctx);
    if (result.status === "failed") return finishNativeFailure(result.attempts, ctx);
    return nativeNonFailureOutcome(result, explicitId, fetchSettings.timeout_ms, ctx.url);
  }

  async function missingNativeOutcome(explicitId: string | undefined, ctx: FetchRunContext): Promise<FetchRunOutcome> {
    if (explicitId !== undefined) return sourceInvalidOutcome(explicitId, "unknown");
    return runDirectAttempt(ctx);
  }

  /**
   * 商业源优先路由：成功返回纯正文且不写公共 Web 缓存；
   * 全部失败（含业务拒绝）或状态库故障回退现有 Web 路径，保留其缓存/二进制语义；
   * 显式来源无效直接拒绝，不出站也不回退。
   */
  async function runNativeOrFallback(explicitId: string | undefined, url: URL, ctx: FetchRunContext, providers: readonly NativeFetchProvider[]): Promise<FetchRunOutcome> {
    const nativeDeps = deps.native;
    if (!nativeDeps) return missingNativeOutcome(explicitId, ctx);
    const selection = selectNativeCandidates({
      providers,
      ...(explicitId !== undefined ? { explicitId } : {}),
      settings: nativeDeps.settings,
      secrets: nativeDeps.secrets,
      state: nativeDeps.state,
    });
    if (!selection.ok) {
      if ("stateFault" in selection) return nativeStateFallback(selection.stateFault, ctx);
      return sourceInvalidOutcome(explicitId ?? "native", selection.reason);
    }
    if (selection.candidates.length === 0) return runDirectAttempt(ctx);
    return runSelectedNative(selection, explicitId, url, ctx, nativeDeps);
  }

  async function runUrlFetch(
    params: FetchParams,
    baseCtx: FetchRunContext,
  ): Promise<FetchRunOutcome> {
    const url = parseSelectableUrl(params.url);
    if (!url) return runDirectAttempt(baseCtx);
    const nativeDeps = deps.native;
    const source = params.source;
    if (isExplicitNativeSource(source)) {
      return runNativeOrFallback(source, url, baseCtx, nativeProvidersFor(nativeDeps));
    }
    const registry = deps.plugins.registry;
    if (registry) {
      const pluginOutcome = await fetchWithPlugins(registry, url, baseCtx, source);
      if (pluginOutcome !== undefined) return pluginOutcome;
    } else if (source !== undefined) {
      return sourceInvalidOutcome(source, "unknown");
    }
    // 只有平台插件无匹配（或未配置注册表）时才启用商业源；插件失败不回退商业源/Web。
    if (nativeDeps) {
      return runNativeOrFallback(undefined, url, baseCtx, nativeProvidersFor(nativeDeps));
    }
    return runDirectAttempt(baseCtx);
  }

  async function runFetch(
    params: FetchParams,
    deadline: DeadlineHandle,
    runOptions: { bypassPlugins?: boolean; hideLocalPath?: boolean } = {},
  ): Promise<FetchRunOutcome> {
    checkDeadline(deadline);
    // 入口统一脱敏一次；后续各路径的 URL 都经过 directFetch 的凭据检查，不会带 userinfo。
    const baseCtx = buildRunContext(params, deadline, runOptions.hideLocalPath === true);
    if (runOptions.bypassPlugins || params.source === BUILTIN_FETCH_SOURCE_ID) {
      return runDirectAttempt(baseCtx);
    }
    return runUrlFetch(params, baseCtx);
  }

  /**
   * 对外入口：先取得完整可续读文本（缓存不按 max_chars/offset 分键），
   * 再在这里统一按 offset/maxChars 做唯一一次 Unicode 码点切片。
   */
  async function fetch(params: FetchParams): Promise<FetchOutcome> {
    if (params.signal?.aborted) return canceledFetchOutcome();
    const limit = pageLimit(params.maxChars);
    const deadline = startDeadline(fetchSettings.timeout_ms, params.signal);
    try {
      const outcome = await raceWithAbort(
        runFetch(params, deadline),
        deadline.signal,
        deadline.timedOut,
      );
      const failure = fetchDeadlineFailure(deadline, fetchSettings.timeout_ms);
      if (failure) return failure;
      if (!outcome.ok) return outcome;
      return sliceRunOutcome(outcome, params.offset, limit);
    } catch (error) {
      const failure = fetchDeadlineFailure(deadline, fetchSettings.timeout_ms);
      if (failure) return failure;
      throw error;
    } finally {
      deadline.dispose();
    }
  }

  /** 保留 web@：始终走通用 URL 抓取（跳过 URL 插件接管），不提供版本。 */
  async function resolveWebObject(
    ref: string,
    address: string,
    params: FetchResolveParams,
    deadline: DeadlineHandle,
  ): Promise<FetchResolveOutcome> {
    if (params.version !== undefined) {
      return resolveFailure(
        ref,
        "OBJECT_VERSION_MISMATCH",
        `对象 ${ref} 请求版本 "${params.version}" 无法匹配：web@ 通用抓取不提供版本`,
      );
    }
    const outcome = await runFetch(
      { url: address },
      deadline,
      { bypassPlugins: true, hideLocalPath: true },
    );
    checkDeadline(deadline);
    if (!outcome.ok) {
      return {
        ok: false,
        ref,
        code: outcome.code ?? ErrorCodes.FETCH_NETWORK,
        text: outcome.text,
      };
    }
    const page = sliceRunOutcome(outcome, params.offset, pageLimit(params.maxChars));
    // web.page 的 data 与 text 恒相同：只保留 text 与来源/分页元数据，避免重复正文。
    return { ...page, ok: true, ref, type: WEB_OBJECT_TYPE };
  }

  /** 保留 file@：仅允许 FetchStore 的持久文件，返回脱敏元数据（绝不暴露本地路径）。 */
  function resolveFileObject(
    ref: string,
    address: string,
    params: FetchResolveParams,
  ): FetchResolveOutcome {
    if (!store) {
      return resolveFailure(ref, "OBJECT_NOT_FOUND", "未启用文件存储，无法读取 file@ 对象");
    }
    const stored = store.get(address);
    if (!stored) {
      return resolveFailure(ref, "OBJECT_NOT_FOUND", "文件对象不存在或已过期");
    }
    if (params.version !== undefined && params.version !== stored.id) {
      return resolveFailure(
        ref,
        "OBJECT_VERSION_MISMATCH",
        `对象 ${ref} 请求版本 "${params.version}" 无法匹配：文件对象版本为 "${stored.id}"`,
      );
    }
    const data = {
      ref,
      id: stored.id,
      name: `${stored.id}${stored.ext}`,
      contentType: stored.contentType,
      size: stored.size,
    };
    return {
      ok: true,
      ref,
      type: FILE_OBJECT_TYPE,
      data,
      version: stored.id,
      text: textOfData(data),
    };
  }

  /** 第三方插件对象：按 pluginId 唯一分发，失败、禁用或无权时不回退 URL 或其它插件。 */
  async function resolvePluginObject(
    ref: string,
    parsed: { pluginId: string; address: string },
    params: FetchResolveParams,
    deadline: DeadlineHandle,
  ): Promise<FetchResolveOutcome> {
    const plugin = objectPlugins.get(parsed.pluginId);
    if (!plugin) {
      return resolveFailure(ref, "OBJECT_NOT_FOUND", `未找到对象插件 ${parsed.pluginId}`);
    }
    const resolved = await plugin.resolve(parsed.address, {
      ...(params.version !== undefined ? { version: params.version } : {}),
      signal: deadline.signal,
    });
    checkDeadline(deadline);
    const outcome = resolvedPluginOutcome(ref, resolved);
    checkDeadline(deadline);
    return outcome;
  }

  async function resolveObject(
    ref: string,
    parsed: { pluginId: string; address: string },
    params: FetchResolveParams,
    deadline: DeadlineHandle,
  ): Promise<FetchResolveOutcome> {
    if (parsed.pluginId === "web") {
      return resolveWebObject(ref, parsed.address, params, deadline);
    }
    if (parsed.pluginId === "file") return resolveFileObject(ref, parsed.address, params);
    return resolvePluginObject(ref, parsed, params, deadline);
  }

  /**
   * 内部对象读取：按首个 `@` 解析 pluginId/address，其余原样。
   * web@ / file@ 为网关保留命名空间；其它插件必须已由 loader 加载，不做任何回退。
   */
  async function resolve(
    ref: string,
    params: FetchResolveParams = {},
  ): Promise<FetchResolveOutcome> {
    const parsed = parseRef(ref);
    if (!parsed) return invalidRefOutcome(ref);
    if (params.signal?.aborted) return abortFailure(ref);
    const timeoutMs = fetchSettings.timeout_ms;
    const deadline = startDeadline(timeoutMs, params.signal);
    try {
      const outcome = await raceWithAbort(
        resolveObject(ref, parsed, params, deadline),
        deadline.signal,
        deadline.timedOut,
      );
      const failure = resolveDeadlineFailure(ref, parsed.pluginId, deadline, timeoutMs);
      if (failure) return failure;
      return outcome;
    } catch (error) {
      return resolveErrorFailure(ref, parsed.pluginId, deadline, timeoutMs, error);
    } finally {
      deadline.dispose();
    }
  }

  return { fetch, resolve };
}
