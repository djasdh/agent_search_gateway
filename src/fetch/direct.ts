import type { Logger } from "../logger.js";
import {
  abortError,
  isAbortLikeError,
  raceWithAbort,
  startDeadline,
  type DeadlineHandle,
} from "../utils/timeout.js";
import { baseContentType, classifyContentType, formatBytes, looksLikeText, type PayloadKind } from "./convert.js";
import { safeLogUrl } from "./page-content.js";
import { fetchProviderRegistry } from "./plugins/index.js";
import type { FetchProviderRegistry } from "./plugins/registry.js";
import type { FetchProvider, FetchProviderResult } from "./plugins/types.js";
import { isPrivateHost } from "./ssrf.js";
import { cancelBody, cancelReader } from "./streams.js";
import type { FetchSettings } from "../settings/index.js";

/** directFetch 所需设置切片（通用抓取 + 取件插件注册表）。 */
export interface DirectFetchDeps {
  fetch: FetchSettings;
  plugins: {
    /** 进程级合并后的注册表（含外部扩展）；缺省用内置注册表。 */
    registry?: FetchProviderRegistry;
  };
}

/** service 已选定路由时用于避免再次进入插件选择；缺省走正常注册表选择。 */
export interface DirectFetchOptions {
  signal?: AbortSignal;
  /** 内部复用入口：上层拥有并负责 dispose 的请求级期限；提供后独占使用且不新建计时器。 */
  deadline?: DeadlineHandle;
  /** 已由调用方选中的 provider（跳过注册表查询）。 */
  provider?: FetchProvider;
  /** 已确认无插件接管时直接走通用抓取（不再查询注册表）。 */
  skipProviderSelection?: boolean;
}

const DEFAULT_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";

export type FetchErrorKind =
  | "invalid_url"
  | "blocked_private_ip"
  | "timeout"
  | "http"
  | "network"
  | "too_large"
  | "not_html"
  | "unsupported_type"
  | "empty";

/** 拿到手的内容大类：html 走 markdown，text 轻转换，binary（含 PDF）交 service 分派。 */
export type DirectPayloadKind = "html" | "text" | "binary";

export interface DirectFetchResult {
  ok: boolean;
  status?: number;
  contentType?: string;
  finalUrl?: string;
  kind?: DirectPayloadKind;
  /** kind=html */
  html?: string;
  /** kind=text */
  text?: string;
  /** kind=binary（PDF 也走这里，由 service 决定抽正文还是落盘） */
  bytes?: Buffer;
  truncated?: boolean;
  /** 命中的取件 provider 名（可观测）。 */
  plugin?: string;
  errorKind?: FetchErrorKind;
  errorMessage?: string;
  /** Provider 自定义错误码；service 会优先用它而不是 FETCH_NETWORK。 */
  errorCode?: string;
}

export const MAX_REDIRECTS = 5;

/** TextDecoder 支持的常见 charset 别名（大小写不敏感） */
const KNOWN_CHARSETS = new Set([
  "utf-8", "utf8", "gbk", "gb2312", "gb18030", "big5", "shift_jis", "shift-jis",
  "euc-jp", "euc-kr", "iso-8859-1", "iso-8859-2", "iso-8859-15", "latin1",
  "windows-1250", "windows-1251", "windows-1252", "windows-1256", "koi8-r",
  "us-ascii", "ascii", "utf-16le", "utf-16be",
]);

/**
 * 从 HTML 头部探测 charset：很多老站（尤其中文站）只在
 * <meta charset> / <meta http-equiv> 声明，HTTP header 没有。
 * 返回 null 表示未声明（调用方回退 header/utf-8）。
 */
function sniffHtmlCharset(buf: Buffer): string | null {
  // charset 声明基本都在前 4KB；ascii 片段即可匹配
  const head = buf.subarray(0, 4096).toString("latin1");
  // <meta charset="gbk"> / <meta charset=gbk>
  let m = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
  if (!m) {
    // <meta http-equiv="Content-Type" content="text/html; charset=gbk">
    m = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head);
  }
  if (!m) return null;
  const cs = m[1]!.toLowerCase();
  return KNOWN_CHARSETS.has(cs) ? cs : null;
}

/** 解码 body：header charset 优先，缺失时嗅探 <meta charset>（老中文站常见）。 */
function decodeBody(buf: Buffer, contentType: string, sniff: boolean): string {
  let charset = /charset=([\w-]+)/i.exec(contentType)?.[1];
  if (!charset && sniff) charset = sniffHtmlCharset(buf) ?? undefined;
  const decoder = new TextDecoder((charset ?? "utf-8") as BufferEncoding, { fatal: false });
  return decoder.decode(buf);
}

/**
 * 凭据型 URL（https://user:pass@host/）拒绝原因；无凭据返回 null。
 * 不返回原 URL：错误文本与日志都可能被回显，只需 hostname + pathname 定位目标。
 */
function credentialRejectMessage(url: URL): string | null {
  if (url.username === "" && url.password === "") return null;
  return `URL 不允许包含用户名或密码（目标 ${url.hostname}${url.pathname}）`;
}

/**
 * 校验 URL 是否允许抓取：协议必须 http/https，且（启用时）hostname 非内网。
 * 初始 URL 与每次重定向目标都调用 —— 防止 302 跳转绕过 SSRF 检查直达内网。
 */
export async function checkUrlAllowed(
  fetchSettings: FetchSettings,
  url: URL,
): Promise<
  | { ok: true }
  | { ok: false; errorKind: "invalid_url" | "blocked_private_ip"; errorMessage: string }
> {
  const credentialMessage = credentialRejectMessage(url);
  if (credentialMessage) {
    return { ok: false, errorKind: "invalid_url", errorMessage: credentialMessage };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, errorKind: "invalid_url", errorMessage: `仅支持 http/https: ${url.toString()}` };
  }
  if (fetchSettings.block_private_ips) {
    let privateHost = false;
    try {
      privateHost = await isPrivateHost(url.hostname, {
        exemptCidrs: fetchSettings.private_ip_exempt_cidrs,
      });
    } catch {
      /* 解析失败按非私有处理，交由请求阶段决定 */
    }
    if (privateHost) {
      return {
        ok: false,
        errorKind: "blocked_private_ip",
        errorMessage: `SSRF 防护：拒绝内网地址 ${url.hostname}`,
      };
    }
  }
  return { ok: true };
}

/** 解析声明式 Content-Length；缺失或非法时返回 undefined。 */
export function declaredContentLength(headers: Headers): number | undefined {
  const raw = headers.get("content-length");
  if (raw === null || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

export interface BoundedReadResult {
  buf: Buffer;
  truncated: boolean;
}

function ensureReadActive(deadline: DeadlineHandle): void {
  if (deadline.expired()) throw abortError(deadline.timedOut());
}

async function readBoundedChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  deadline: DeadlineHandle,
  overflowError: (() => Error) | undefined,
): Promise<BoundedReadResult> {
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    ensureReadActive(deadline);
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    ensureReadActive(deadline);
    received += value.byteLength;
    if (received > limit) {
      if (overflowError) throw overflowError();
      ensureReadActive(deadline);
      chunks.push(value.subarray(0, Math.max(0, limit - (received - value.byteLength))));
      return { buf: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(value);
  }
  ensureReadActive(deadline);
  return { buf: Buffer.concat(chunks), truncated: false };
}

/** 在统一期限内读取响应流并在 finally 释放 reader；超限可截断或抛出调用方错误。 */
export async function readBoundedResponse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  deadline: DeadlineHandle,
  overflowError?: () => Error,
): Promise<BoundedReadResult> {
  try {
    return await raceWithAbort(
      readBoundedChunks(reader, limit, deadline, overflowError),
      deadline.signal,
      deadline.timedOut,
    );
  } finally {
    cancelReader(reader);
  }
}

/** 统一出站请求与迟到响应释放：期限已到后到达的响应体会被取消。 */
export async function fetchWithDeadline(
  url: string,
  init: RequestInit & { duplex?: "half" },
  deadline: DeadlineHandle,
): Promise<Response> {
  if (deadline.expired()) throw abortError(deadline.timedOut());
  const request = Promise.resolve(fetch(url, init));
  const pending = request.then((res) => {
    if (deadline.expired()) {
      cancelBody(res.body);
      throw abortError(deadline.timedOut());
    }
    return res;
  });
  const res = await raceWithAbort(pending, deadline.signal, deadline.timedOut);
  if (deadline.expired()) {
    cancelBody(res.body);
    throw abortError(deadline.timedOut());
  }
  return res;
}

function canceledFetchResult(): DirectFetchResult {
  return { ok: false, errorKind: "timeout", errorMessage: "抓取已取消" };
}

function timedOutFetchResult(timeoutMs: number): DirectFetchResult {
  return { ok: false, errorKind: "timeout", errorMessage: `抓取超时 (>${timeoutMs}ms)` };
}

function abortedFetchResult(deadline: DeadlineHandle, timeoutMs: number): DirectFetchResult {
  return deadline.canceled() ? canceledFetchResult() : timedOutFetchResult(timeoutMs);
}

function providerAbortedResult(
  providerName: string,
  finalUrl: string,
  deadline: DeadlineHandle,
  timeoutMs: number,
): DirectFetchResult {
  return {
    ok: false,
    plugin: providerName,
    finalUrl,
    errorKind: "timeout",
    errorMessage: deadline.canceled() ? "抓取已取消" : `抓取超时 (>${timeoutMs}ms)`,
  };
}

function providerThrownResult(providerName: string, finalUrl: string, err: unknown): DirectFetchResult {
  return {
    ok: false,
    plugin: providerName,
    finalUrl,
    errorKind: "network",
    errorMessage: `插件抛错: ${err instanceof Error ? err.message : String(err)}`,
  };
}

function providerFailureKind(status: number | undefined): FetchErrorKind {
  if (status === undefined) return "network";
  return status >= 400 ? "http" : "network";
}

function providerFailureMessage(providerName: string, detail: string, errorCode: string | undefined): string {
  return errorCode ? `[${errorCode}] ${detail}` : `插件 ${providerName}: ${detail}`;
}

function providerFailureResult(
  providerName: string,
  originalUrl: string,
  r: FetchProviderResult,
): DirectFetchResult {
  const detail = r.errorMessage ?? "取件失败";
  return {
    ok: false,
    plugin: providerName,
    status: r.status,
    contentType: r.contentType,
    finalUrl: r.finalUrl ?? originalUrl,
    errorKind: providerFailureKind(r.status),
    errorMessage: providerFailureMessage(providerName, detail, r.errorCode),
    errorCode: r.errorCode,
  };
}

function providerBytesResult(
  providerName: string,
  r: FetchProviderResult,
  bytes: Buffer,
  finalUrl: string,
): DirectFetchResult {
  const contentType = r.contentType ?? "application/octet-stream";
  const shared = { ok: true, plugin: providerName, status: r.status, contentType, finalUrl } as const;
  const categorized = classifyContentType(contentType);
  if (categorized === "html") {
    return { ...shared, kind: "html", html: decodeBody(bytes, contentType, true) };
  }
  if (categorized === "text") {
    return { ...shared, kind: "text", text: decodeBody(bytes, contentType, true) };
  }
  return { ...shared, kind: "binary", bytes };
}

function providerSuccessResult(
  providerName: string,
  originalUrl: string,
  r: FetchProviderResult,
): DirectFetchResult {
  const finalUrl = r.finalUrl ?? originalUrl;
  if (r.html !== undefined) {
    return {
      ok: true,
      plugin: providerName,
      status: r.status,
      contentType: r.contentType ?? "text/html",
      finalUrl,
      kind: "html",
      html: r.html,
    };
  }
  if (r.bytes && r.bytes.length > 0) {
    return providerBytesResult(providerName, r, r.bytes, finalUrl);
  }
  return {
    ok: false,
    plugin: providerName,
    finalUrl: originalUrl,
    errorKind: "unsupported_type",
    errorMessage: `插件 ${providerName} 未返回可识别产物`,
  };
}

/** 命中取件 provider 时的分支：provider 自管请求与重定向，网关只看产物。 */
async function fetchViaProvider(
  provider: FetchProvider,
  url: URL,
  timeoutMs: number,
  deadline: DeadlineHandle,
): Promise<DirectFetchResult> {
  const originalUrl = url.toString();
  const { signal } = deadline;
  const aborted = (): DirectFetchResult =>
    providerAbortedResult(provider.name, originalUrl, deadline, timeoutMs);
  if (deadline.expired()) return aborted();
  let r: FetchProviderResult;
  try {
    // 同一信号约束服务句柄和等待期限；插件忽略取消也不能阻塞网关。
    r = await raceWithAbort(provider.fetch(url, { signal }), signal, deadline.timedOut);
  } catch (err) {
    if (deadline.expired()) return aborted();
    return providerThrownResult(provider.name, originalUrl, err);
  }
  if (deadline.expired()) return aborted();
  if (!r.ok) return providerFailureResult(provider.name, originalUrl, r);
  return providerSuccessResult(provider.name, originalUrl, r);
}

/**
 * 按 URL 选择接管该请求的 provider（不发起网络请求，也不检查 SSRF/协议）。
 * 非法 URL 或带凭据的 URL 一律视为未命中；服务层据此在缓存之前判定插件归属。
 */
export function findFetchProvider(
  urlStr: string,
  registry: FetchProviderRegistry = fetchProviderRegistry,
): FetchProvider | undefined {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return undefined;
  }
  if (credentialRejectMessage(url)) return undefined;
  return registry.find(url, {});
}

function parseDirectTarget(
  urlStr: string,
): { ok: true; url: URL } | { ok: false; result: DirectFetchResult } {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return { ok: false, result: { ok: false, errorKind: "invalid_url", errorMessage: `非法 URL: ${urlStr}` } };
  }
  // 入口即拒绝凭据型 URL：既避免 fetch 的 TypeError 回显密码，也不把凭据交给取件插件。
  const credentialMessage = credentialRejectMessage(url);
  if (credentialMessage) {
    return { ok: false, result: { ok: false, errorKind: "invalid_url", errorMessage: credentialMessage } };
  }
  return { ok: true, url };
}

/**
 * 直接 HTTP 抓取目标 URL。
 * - 先查取件 provider 注册表，命中即交给 provider（跳过 SSRF 与通用重定向链）
 * - 通用路径按 Content-Type 分派：html / text（轻转换在 service 层）/ 其余二进制
 * - SSRF 防护：blockPrivateIps=true 时拒绝私网主机（初始 URL 与每跳重定向）
 * - 跟随重定向（≤MAX_REDIRECTS）；二进制超 max_download_bytes 直接报 too_large
 */
export async function directFetch(
  deps: DirectFetchDeps,
  urlStr: string,
  logger?: Logger,
  options?: DirectFetchOptions,
): Promise<DirectFetchResult> {
  const target = parseDirectTarget(urlStr);
  if (!target.ok) return target.result;
  // 复用上层期限时不再监听 signal 或新建计时器；dispose 由上层负责。
  const inherited = options?.deadline;
  const deadline = inherited ?? startDeadline(deps.fetch.timeout_ms, options?.signal);
  try {
    // 预取消/已到期不再查找或调用插件，直接按统一超时文本结束。
    if (deadline.expired()) return abortedFetchResult(deadline, deps.fetch.timeout_ms);
    return await runDirectFetch(deps, target.url, logger, options, deadline);
  } finally {
    if (!inherited) deadline.dispose();
  }
}

function resolveProvider(
  deps: DirectFetchDeps,
  url: URL,
  options: DirectFetchOptions | undefined,
): FetchProvider | undefined {
  if (options?.provider) return options.provider;
  if (options?.skipProviderSelection) return undefined;
  return (deps.plugins.registry ?? fetchProviderRegistry).find(url, {});
}

export function resolveUserAgent(settings: FetchSettings): string {
  const configured = settings.user_agent;
  return configured && configured.length > 0 ? configured : DEFAULT_UA;
}

async function runDirectFetch(
  deps: DirectFetchDeps,
  url: URL,
  logger: Logger | undefined,
  options: DirectFetchOptions | undefined,
  deadline: DeadlineHandle,
): Promise<DirectFetchResult> {
  const settings = deps.fetch;
  // 取件 provider 优先（ADR-0007 D5）：匹配表由 provider 提供，网关无条件信任。
  // enabled 由注册表统一过滤，禁用后自动回退通用抓取。上下文只含插件自身信息，由加载器包装层注入。
  const provider = resolveProvider(deps, url, options);
  let result: DirectFetchResult;
  if (provider) {
    logger?.debug(`fetch provider matched: ${provider.name} ${safeLogUrl(url.href)}`);
    result = await fetchViaProvider(provider, url, settings.timeout_ms, deadline);
  } else {
    const ctx: DirectContext = { settings, deadline, ua: resolveUserAgent(settings) };
    result = await followRedirects(ctx, url);
  }
  return deadline.expired() ? abortedFetchResult(deadline, settings.timeout_ms) : result;
}

interface DirectContext {
  settings: FetchSettings;
  deadline: DeadlineHandle;
  ua: string;
}

interface DirectBodyMeta {
  status: number;
  contentType: string;
  categorized: PayloadKind;
  finalUrl: string;
}

type HopOutcome =
  | { kind: "redirect"; url: URL; status: number }
  | { kind: "result"; result: DirectFetchResult };

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

function isEmptySuccessStatus(status: number): boolean {
  return status === 204 || status === 205;
}

async function checkHopUrl(
  ctx: DirectContext,
  url: URL,
  redirect: number,
): Promise<DirectFetchResult | null> {
  const { settings, deadline } = ctx;
  if (deadline.expired()) return abortedFetchResult(deadline, settings.timeout_ms);
  // 多跳重定向与慢 DNS 共用请求级统一期限，不能每跳重新计时。
  const check = await raceWithAbort(
    checkUrlAllowed(settings, url),
    deadline.signal,
    deadline.timedOut,
  );
  if (deadline.expired()) return abortedFetchResult(deadline, settings.timeout_ms);
  if (check.ok) return null;
  return {
    ok: false,
    errorKind: check.errorKind,
    errorMessage: redirect > 0
      ? `${check.errorMessage}（重定向目标 ${url.hostname}）`
      : check.errorMessage,
  };
}

function handleRedirect(res: Response, status: number, currentUrl: URL): HopOutcome {
  const loc = res.headers.get("location");
  if (!loc) {
    cancelBody(res.body);
    return {
      kind: "result",
      result: { ok: false, errorKind: "http", status, errorMessage: `重定向无 location (${status})` },
    };
  }
  let nextUrl: URL;
  try {
    nextUrl = new URL(loc, currentUrl);
  } catch {
    cancelBody(res.body);
    return {
      kind: "result",
      result: {
        ok: false,
        errorKind: "invalid_url",
        status,
        errorMessage: `重定向 location 非法: ${loc}`,
      },
    };
  }
  cancelBody(res.body);
  return { kind: "redirect", url: nextUrl, status };
}

function declaredBinaryTooLarge(
  settings: FetchSettings,
  res: Response,
  meta: DirectBodyMeta,
): DirectFetchResult | null {
  const declaredLen = declaredContentLength(res.headers);
  if (declaredLen !== undefined && declaredLen > settings.max_download_bytes) {
    cancelBody(res.body);
    return {
      ok: false,
      errorKind: "too_large",
      status: meta.status,
      contentType: meta.contentType,
      finalUrl: meta.finalUrl,
      errorMessage: `文件约 ${formatBytes(declaredLen)}，超过上限 ${formatBytes(settings.max_download_bytes)}（max_download_bytes）`,
    };
  }
  return null;
}

function isSniffableBase(base: string): boolean {
  return base === "" || base === "application/octet-stream";
}

function buildBinaryOrSniffed(
  meta: DirectBodyMeta,
  buf: Buffer,
  truncated: boolean,
): DirectFetchResult {
  const base = baseContentType(meta.contentType);
  // 兜底嗅探：服务端没给 Content-Type 或只给 octet-stream 时，正文常是纯文本。
  // 只对已读到的 buf 判断（不额外读流）；已知二进制类型（image/*、pdf、zip…）不嗅探。
  if (isSniffableBase(base) && looksLikeText(buf)) {
    return {
      ok: true,
      status: meta.status,
      contentType: meta.contentType || "text/plain; charset=utf-8",
      finalUrl: meta.finalUrl,
      kind: "text",
      text: new TextDecoder("utf-8").decode(buf),
      truncated,
    };
  }
  return {
    ok: true,
    status: meta.status,
    contentType: base || "application/octet-stream",
    finalUrl: meta.finalUrl,
    kind: "binary",
    bytes: buf,
  };
}

function buildBodySuccess(
  meta: DirectBodyMeta,
  buf: Buffer,
  truncated: boolean,
): DirectFetchResult {
  if (meta.categorized === "html") {
    return {
      ok: true,
      status: meta.status,
      contentType: meta.contentType,
      finalUrl: meta.finalUrl,
      kind: "html",
      html: decodeBody(buf, meta.contentType, true),
      truncated,
    };
  }
  if (meta.categorized === "text") {
    return {
      ok: true,
      status: meta.status,
      contentType: meta.contentType,
      finalUrl: meta.finalUrl,
      kind: "text",
      text: decodeBody(buf, meta.contentType, true),
      truncated,
    };
  }
  return buildBinaryOrSniffed(meta, buf, truncated);
}

function finishBodyRead(
  settings: FetchSettings,
  meta: DirectBodyMeta,
  isTextual: boolean,
  loaded: { buf: Buffer; truncated: boolean },
): DirectFetchResult {
  const { buf, truncated } = loaded;
  // 二进制超上限（无 Content-Length 的兜底路径）：截断的文件是残片，直接报错不落盘
  if (!isTextual && truncated) {
    return {
      ok: false,
      errorKind: "too_large",
      status: meta.status,
      contentType: meta.contentType,
      finalUrl: meta.finalUrl,
      errorMessage: `文件超过 ${formatBytes(settings.max_download_bytes)} 上限（max_download_bytes）`,
    };
  }
  if (buf.length === 0 && !isTextual) {
    return {
      ok: false,
      errorKind: "empty",
      status: meta.status,
      contentType: meta.contentType,
      finalUrl: meta.finalUrl,
      errorMessage: "响应体为空",
    };
  }
  return buildBodySuccess(meta, buf, truncated);
}

async function readDirectBody(
  ctx: DirectContext,
  url: URL,
  res: Response,
): Promise<DirectFetchResult> {
  const { settings, deadline } = ctx;
  const status = res.status;
  const contentType = res.headers.get("content-type") ?? "";
  const categorized = classifyContentType(contentType);
  const isTextual = categorized === "html" || categorized === "text";
  const limit = isTextual ? settings.max_bytes : settings.max_download_bytes;
  const meta: DirectBodyMeta = { status, contentType, categorized, finalUrl: url.toString() };
  if (!isTextual) {
    // 二进制/PDF：有 Content-Length 时先预检，超上限直接拒绝（不下载、不占连接）
    const tooLarge = declaredBinaryTooLarge(settings, res, meta);
    if (tooLarge) return tooLarge;
  }
  if (!res.body) {
    return { ok: false, errorKind: "empty", errorMessage: "响应无内容" };
  }
  const reader = res.body.getReader();
  const loaded = await readBoundedResponse(reader, limit, deadline);
  return finishBodyRead(settings, meta, isTextual, loaded);
}

async function handleDirectResponse(
  ctx: DirectContext,
  url: URL,
  res: Response,
): Promise<HopOutcome> {
  const status = res.status;
  const contentType = res.headers.get("content-type") ?? "";
  // 304 只应出现在带条件请求的场景；本网关不发 If-None-Match/If-Modified-Since，
  // 遇到即视为异常，不能落进下面的 3xx 分支报“重定向无 location”。
  if (status === 304) {
    cancelBody(res.body);
    return {
      kind: "result",
      result: {
        ok: false,
        errorKind: "http",
        status,
        contentType,
        finalUrl: url.toString(),
        errorMessage: "HTTP 304（无缓存协商时不应出现）",
      },
    };
  }
  // 重定向：先校验目标协议/内网，再继续（防 SSRF 跳板）
  if (isRedirectStatus(status)) return handleRedirect(res, status, url);
  if (!isSuccessStatus(status)) {
    cancelBody(res.body);
    return { kind: "result", result: { ok: false, errorKind: "http", status, errorMessage: `HTTP ${status}` } };
  }
  // 204/205 按规范无响应体：交给 service 按“成功空响应”给出明确提示，而不是报 empty。
  if (isEmptySuccessStatus(status)) {
    cancelBody(res.body);
    return {
      kind: "result",
      result: {
        ok: true,
        status,
        contentType,
        finalUrl: url.toString(),
        kind: "text",
        text: "",
      },
    };
  }
  const result = await readDirectBody(ctx, url, res);
  return { kind: "result", result };
}

function classifyHopError(err: unknown, ctx: DirectContext): DirectFetchResult {
  const e = err as Error;
  if (ctx.deadline.expired() || isAbortLikeError(e)) {
    return abortedFetchResult(ctx.deadline, ctx.settings.timeout_ms);
  }
  return { ok: false, errorKind: "network", errorMessage: e.message };
}

async function fetchDirectHop(
  ctx: DirectContext,
  currentUrl: URL,
  redirect: number,
): Promise<HopOutcome> {
  try {
    const blocked = await checkHopUrl(ctx, currentUrl, redirect);
    if (blocked) return { kind: "result", result: blocked };
    const { deadline, ua } = ctx;
    const res = await fetchWithDeadline(currentUrl.toString(), {
      signal: deadline.signal,
      redirect: "manual",
      headers: {
        "User-Agent": ua,
        // 按需协商：不再只报 HTML，让服务端可以回 PDF / 纯文本 / JSON
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/pdf;q=0.9,application/json;q=0.9,*/*;q=0.5",
      },
    }, deadline);
    return await handleDirectResponse(ctx, currentUrl, res);
  } catch (err) {
    return { kind: "result", result: classifyHopError(err, ctx) };
  }
}

async function followRedirects(
  ctx: DirectContext,
  initialUrl: URL,
): Promise<DirectFetchResult> {
  let currentUrl = initialUrl;
  let status = 0;
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
    const outcome = await fetchDirectHop(ctx, currentUrl, redirect);
    if (outcome.kind === "result") return outcome.result;
    status = outcome.status;
    currentUrl = outcome.url;
  }
  return { ok: false, errorKind: "http", status, errorMessage: "重定向次数超限" };
}
