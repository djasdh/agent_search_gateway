/**
 * 插件文件服务（请求级句柄）。
 *
 * - 通用句柄只读取本插件 + 账户作用域写入过的 `file@sha256` 文件；
 * - 同一次请求内已授权的反图读取句柄优先生效，可读取其精确授权的引用；
 * - 名称、类型与授权记录持久化在 FetchStore 侧车中，随文件 TTL / 配额 GC 一起删除；
 * - 对外不暴露本地路径、来源 URL 或其他作用域信息，读取流错误统一脱敏并在取消时销毁。
 */
import { PassThrough, type Readable } from "node:stream";
import type { FetchSettings } from "../settings/index.js";
import type { FetchStore } from "../fetch/store.js";
import { ErrorCodes } from "../utils/errors.js";
import {
  abortError,
  isAbortLikeError,
  refreshDeadline,
  type DeadlineHandle,
} from "../utils/timeout.js";
import {
  HttpRequestError,
  requestBytes,
  withRequestDeadline,
  type PluginRequestOptions,
} from "./http.js";
import { currentSignal, type ServiceSignal } from "./service-signal.js";

export interface PluginFile {
  ref: string;
  name: string;
  contentType: string;
  size: number;
  url?: string;
}

export interface PluginFileReader {
  get(ref: string): PluginFile | undefined;
  openReadStream(ref: string): Readable | undefined;
}

export interface PluginFiles extends PluginFileReader {
  put(
    bytes: Uint8Array,
    metadata: { name?: string; contentType: string },
  ): Promise<PluginFile>;
  download(
    url: string,
    options?: PluginRequestOptions & { name?: string; headers?: HeadersInit },
  ): Promise<PluginFile>;
}

interface FilesDeps {
  store: FetchStore;
  fetch: FetchSettings;
  filesBaseUrl: string;
}

interface FileMetadata {
  name?: string;
  contentType: string;
}

class FileServiceError extends HttpRequestError {
  constructor(message: string, code: string) {
    super(code, message, "FileServiceError");
  }
}

const FILE_ID_RE = /^[0-9a-f]{64}$/;
const MIME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/;
const NAME_BYTE_LIMIT = 255;
const MAX_NAME_EXT_BYTES = 32;
const DEFAULT_CONTENT_TYPE = "application/octet-stream";
/** 已由 bindFileReader 绑定调用生命周期的只读句柄，避免 bindFiles 重复包裹。 */
const boundReaders = new WeakSet<PluginFileReader>();

function filesBaseUrlOf(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  try {
    const url = new URL(trimmed);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    const path = url.pathname.replace(/\/+$/u, "");
    return `${url.origin}${path}`;
  } catch {
    return trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]*@/u, "$1");
  }
}

function fileUrl(base: string, id: string): string {
  return `${base}/files/${id}`;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let out = "";
  let used = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

function splitNameExtension(value: string): { stem: string; ext: string } {
  const dot = value.lastIndexOf(".");
  if (dot <= 0 || dot === value.length - 1) return { stem: value, ext: "" };
  const ext = value.slice(dot);
  if (Buffer.byteLength(ext, "utf8") > MAX_NAME_EXT_BYTES) return { stem: value, ext: "" };
  return { stem: value.slice(0, dot), ext };
}

function trimName(value: string): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029<>:"|?*]/gu, "_")
    .trim()
    .replace(/[. ]+$/u, "");
  if (/^\.+$/u.test(cleaned)) return "";
  return cleaned.replace(/^\.{2,}/u, "");
}

function nameBase(raw: string): string {
  const normalized = raw.normalize("NFC");
  const parts = normalized.split(/[\\/]+/u).filter((part) => part.length > 0);
  const last = parts.length > 0 ? parts[parts.length - 1]! : "";
  return trimName(last);
}

function sanitizeName(raw: unknown, fallback?: string): string | undefined {
  if (typeof raw !== "string") return fallback;
  const base = nameBase(raw);
  if (!base) return fallback;
  const { stem, ext } = splitNameExtension(base);
  const budget = NAME_BYTE_LIMIT - Buffer.byteLength(ext, "utf8");
  const clippedStem = trimName(truncateUtf8(stem, Math.max(1, budget)));
  if (!clippedStem) return fallback;
  return `${clippedStem}${ext}`;
}

function sanitizeContentType(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw.length > 256 ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(raw)
  ) {
    throw new FileServiceError("文件类型无效", ErrorCodes.FETCH_UNSUPPORTED_TYPE);
  }
  const base = raw.split(";")[0]!.trim().toLowerCase();
  if (!MIME_RE.test(base) || base.includes("*")) {
    throw new FileServiceError("文件类型无效", ErrorCodes.FETCH_UNSUPPORTED_TYPE);
  }
  return base;
}

function tryContentType(raw: unknown): string | undefined {
  try {
    return sanitizeContentType(raw);
  } catch {
    return undefined;
  }
}

function nameFromUrl(raw: string): string | undefined {
  let pathname: string;
  try {
    pathname = new URL(raw).pathname;
  } catch {
    return undefined;
  }
  const last = pathname.split("/").filter((part) => part.length > 0).pop();
  if (!last) return undefined;
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    /* 保留未解码的路径片段，清洗后仍可安全使用 */
  }
  return sanitizeName(decoded, undefined);
}

function parseFileId(ref: string): string | undefined {
  if (!ref.startsWith("file@")) return undefined;
  const id = ref.slice(5);
  return FILE_ID_RE.test(id) ? id : undefined;
}

function isTimeoutSignal(signal: AbortSignal): boolean {
  const reason = signal.reason as { name?: unknown } | undefined;
  return reason?.name === "TimeoutError";
}

/** 刷新信号上的惰性期限并检查是否已中止。 */
function isSignalActive(signal: AbortSignal): boolean {
  refreshDeadline(signal);
  return !signal.aborted;
}

/** 存在总期限时刷新期限信号即可联动刷新其外部父信号。 */
function assertActive(signal: AbortSignal, deadline?: DeadlineHandle): void {
  refreshDeadline(deadline ? deadline.signal : signal);
  if (signal.aborted) throw abortError(isTimeoutSignal(signal));
  if (!deadline) return;
  if (deadline.canceled()) throw abortError(false);
  if (deadline.timedOut()) throw abortError(true);
}

/** 把底层流包装成不含 path、错误已脱敏且随信号销毁的只读流。 */
function wrapReadStream(source: Readable, signal: AbortSignal): Readable {
  const out = new PassThrough();
  let cleaned = false;
  function detachSignal(): void {
    if (cleaned) return;
    cleaned = true;
    signal.removeEventListener("abort", onAbort);
    out.removeListener("close", onOutClose);
  }
  function destroyOut(err?: Error): void {
    if (!err) {
      if (!out.destroyed) out.destroy();
      return;
    }
    if (out.destroyed) return;
    // 无消费者错误监听时也避免未处理的 error 事件；有监听时正常派发。
    if (out.listenerCount("error") === 0) out.once("error", () => {});
    out.destroy(err);
  }
  function stop(err?: Error): void {
    if (!source.destroyed) source.destroy();
    destroyOut(err);
  }
  function onAbort(): void {
    stop(abortError(isTimeoutSignal(signal)));
    detachSignal();
  }
  function onSourceError(): void {
    stop(new Error("文件读取失败"));
    detachSignal();
  }
  function onSourceClose(): void {
    // 迟到错误（如尚未 open 就被取消）仍需由监听器吞掉，直到底层真正关闭。
    source.removeListener("error", onSourceError);
  }
  function onOutClose(): void {
    try {
      source.unpipe(out);
    } catch {
      /* 忽略解除管道异常 */
    }
    stop();
    detachSignal();
  }
  // 先挂错误兜底再可能销毁，覆盖未 open 即取消或提前关闭后的异步错误。
  source.on("error", onSourceError);
  source.once("close", onSourceClose);
  if (signal.aborted) {
    stop(abortError(isTimeoutSignal(signal)));
    detachSignal();
    return out;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  out.once("close", onOutClose);
  source.pipe(out);
  return out;
}

function isReaderFile(file: PluginFile | undefined, ref: string): file is PluginFile {
  if (!file || typeof file !== "object" || file.ref !== ref) return false;
  if (typeof file.name !== "string" || typeof file.size !== "number") return false;
  return Number.isFinite(file.size) && file.size >= 0;
}

function readerFileUrl(file: PluginFile): string | undefined {
  if (typeof file.url !== "string" || file.url.length === 0) return undefined;
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(file.url)) return undefined;
  try {
    const url = new URL(file.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function copyReaderFile(file: PluginFile, ref: string): PluginFile | undefined {
  if (!isReaderFile(file, ref)) return undefined;
  const contentType = tryContentType(file.contentType);
  const name = sanitizeName(file.name, "file");
  if (!contentType || !name) return undefined;
  const url = readerFileUrl(file);
  const out: PluginFile = { ref: file.ref, name, contentType, size: file.size };
  return url === undefined ? out : { ...out, url };
}

function withoutUrl(file: PluginFile): PluginFile {
  const { ref, name, contentType, size } = file;
  return { ref, name, contentType, size };
}

/** 仅绑定本次已授权的反图读取句柄；信号结束后一律不可读。 */
export function bindFileReader(reader: PluginFileReader, signal: AbortSignal): PluginFileReader {
  function get(ref: string): PluginFile | undefined {
    if (typeof ref !== "string" || !isSignalActive(signal)) return undefined;
    try {
      const file = reader.get(ref);
      return file ? copyReaderFile(file, ref) : undefined;
    } catch {
      return undefined;
    }
  }
  function openReadStream(ref: string): Readable | undefined {
    if (!get(ref)) return undefined;
    try {
      const stream = reader.openReadStream(ref);
      return stream ? wrapReadStream(stream, signal) : undefined;
    } catch {
      return undefined;
    }
  }
  const bound: PluginFileReader = { get, openReadStream };
  boundReaders.add(bound);
  return bound;
}

function validateBytes(bytes: Uint8Array, limit: number): void {
  if (!(bytes instanceof Uint8Array)) {
    throw new FileServiceError("文件内容无效", ErrorCodes.FETCH_UNSUPPORTED_TYPE);
  }
  if (bytes.byteLength === 0) {
    throw new FileServiceError("文件内容不能为空", ErrorCodes.FETCH_UNSUPPORTED_TYPE);
  }
  if (bytes.byteLength > limit) {
    throw new FileServiceError("文件超过大小上限", ErrorCodes.FETCH_TOO_LARGE);
  }
}

function validateDownloadStatus(status: number): void {
  if (status < 200 || status >= 300) {
    throw new FileServiceError(`下载失败（HTTP ${status}）`, ErrorCodes.FETCH_HTTP_STATUS);
  }
}

function downloadContentType(headers: Headers): string {
  const raw = headers.get("content-type");
  if (raw === null || raw.trim() === "") return DEFAULT_CONTENT_TYPE;
  return sanitizeContentType(raw);
}

export function bindFiles(
  deps: FilesDeps,
  scope: string,
  source: ServiceSignal,
  reader?: PluginFileReader,
): PluginFiles {
  const base = filesBaseUrlOf(deps.filesBaseUrl);
  const includeUrl = deps.fetch.files_route !== false;

  function resolveReader(signal: AbortSignal): PluginFileReader | undefined {
    if (!reader) return undefined;
    return boundReaders.has(reader) ? reader : bindFileReader(reader, signal);
  }

  function ownFile(id: string, withUrl: boolean): PluginFile | undefined {
    try {
      const stored = deps.store.getScoped(id, scope);
      if (!stored) return undefined;
      const contentType = tryContentType(stored.contentType);
      const name = sanitizeName(stored.name, `${id}${stored.ext}`);
      if (!contentType || !name) return undefined;
      const file: PluginFile = { ref: `file@${id}`, name, contentType, size: stored.size };
      return withUrl ? { ...file, url: fileUrl(base, id) } : file;
    } catch {
      return undefined;
    }
  }

  function get(ref: string): PluginFile | undefined {
    const signal = currentSignal(source);
    if (typeof ref !== "string" || signal.aborted) return undefined;
    const authorized = resolveReader(signal);
    if (authorized) {
      const file = authorized.get(ref);
      if (file) return includeUrl ? file : withoutUrl(file);
    }
    const id = parseFileId(ref);
    return id ? ownFile(id, includeUrl) : undefined;
  }

  function openOwnStream(id: string, signal: AbortSignal): Readable | undefined {
    try {
      if (!ownFile(id, false)) return undefined;
      const stream = deps.store.openReadStream(id);
      return stream ? wrapReadStream(stream, signal) : undefined;
    } catch {
      return undefined;
    }
  }

  function authorizedStream(
    ref: string,
    signal: AbortSignal,
  ): { matched: boolean; stream?: Readable } {
    const authorized = resolveReader(signal);
    if (!authorized) return { matched: false };
    const stream = authorized.openReadStream(ref);
    if (stream) return { matched: true, stream };
    return { matched: authorized.get(ref) !== undefined };
  }

  function openReadStream(ref: string): Readable | undefined {
    const signal = currentSignal(source);
    if (typeof ref !== "string" || signal.aborted) return undefined;
    const found = authorizedStream(ref, signal);
    if (found.matched) return found.stream;
    const id = parseFileId(ref);
    return id ? openOwnStream(id, signal) : undefined;
  }

  function persist(bytes: Uint8Array, metadata: FileMetadata, storeGuard: () => void): PluginFile {
    try {
      const stored = deps.store.putScoped(Buffer.from(bytes), metadata, scope, storeGuard);
      const file: PluginFile = {
        ref: `file@${stored.id}`,
        name: stored.name,
        contentType: stored.contentType,
        size: stored.size,
      };
      return includeUrl ? { ...file, url: fileUrl(base, stored.id) } : file;
    } catch (err) {
      if (isAbortLikeError(err)) throw err;
      throw new FileServiceError("文件保存失败", ErrorCodes.FETCH_NETWORK);
    }
  }

  async function put(bytes: Uint8Array, metadata: { name?: string; contentType: string }): Promise<PluginFile> {
    const signal = currentSignal(source);
    if (signal.aborted) throw abortError(isTimeoutSignal(signal));
    validateBytes(bytes, deps.fetch.max_download_bytes);
    const contentType = sanitizeContentType(metadata?.contentType);
    const name = sanitizeName(metadata?.name, undefined);
    const payload = name === undefined ? { contentType } : { name, contentType };
    assertActive(signal);
    return persist(bytes, payload, () => assertActive(signal));
  }

  async function download(
    url: string,
    options?: PluginRequestOptions & { name?: string; headers?: HeadersInit },
  ): Promise<PluginFile> {
    const signal = currentSignal(source);
    if (signal.aborted) throw abortError(isTimeoutSignal(signal));
    return withRequestDeadline(deps.fetch, signal, options, async (deadline) => {
      const result = await requestBytes(
        deps.fetch,
        url,
        { method: "GET", headers: options?.headers },
        deadline,
        deps.fetch.max_download_bytes,
      );
      assertActive(signal, deadline);
      validateDownloadStatus(result.status);
      const contentType = downloadContentType(result.headers);
      validateBytes(result.bytes, deps.fetch.max_download_bytes);
      const explicit = sanitizeName(options?.name, undefined);
      const name = explicit ?? nameFromUrl(result.url) ?? nameFromUrl(url);
      const metadata = name === undefined ? { contentType } : { name, contentType };
      return persist(result.bytes, metadata, () => assertActive(signal, deadline));
    });
  }

  return { get, openReadStream, put, download };
}
