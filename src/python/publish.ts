/** 本地可信 Python 脚本发布：仅允许工作目录内常规文件，返回 file@sha256。 */

import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { contentTypeForExt } from "../fetch/convert.js";
import type { FetchStore } from "../fetch/store.js";
import { ErrorCodes } from "../utils/errors.js";

const EXT_ALIASES: Record<string, string> = {
  ".htm": "text/html",
  ".jpeg": "image/jpeg",
  ".markdown": "text/markdown",
  ".tif": "image/tiff",
  ".tsv": "text/tab-separated-values",
};

class PublishError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "PublishError";
  }
}

function fail(code: string, message: string): PublishError {
  return new PublishError(message, code);
}

function abortError(): PublishError {
  const error = new PublishError("发布已取消");
  error.name = "AbortError";
  return error;
}

function ensureActive(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function ensureMaxBytes(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw fail(ErrorCodes.PUBLISH_FAILED, "发布大小上限无效");
  }
}

function isWithin(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function contentTypeFor(path: string): string {
  const ext = extname(path).toLowerCase();
  return EXT_ALIASES[ext] ?? contentTypeForExt(ext);
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function normalizeError(error: unknown, signal: AbortSignal): PublishError {
  if (error instanceof PublishError) return error;
  if (signal.aborted) return abortError();
  const code = errnoCode(error);
  if (code === "ENOENT" || code === "ENOTDIR") {
    return fail(ErrorCodes.PUBLISH_NOT_FOUND, "发布文件失败");
  }
  if (code === "ELOOP" || code === "EISDIR") {
    return fail(ErrorCodes.PUBLISH_NOT_REGULAR_FILE, "仅允许发布工作目录内的常规文件");
  }
  return fail(ErrorCodes.PUBLISH_FAILED, "发布文件失败");
}

/** 校验工作目录真实路径边界与常规文件（拒绝符号链接与特殊文件），并检查大小上限。 */
async function resolveSourcePath(cwd: string, path: string, maxBytes: number): Promise<string> {
  const root = await realpath(cwd);
  const candidate = resolve(root, path);
  if (!isWithin(root, candidate)) {
    throw fail(ErrorCodes.PUBLISH_OUTSIDE_CWD, "路径不在允许的工作目录内");
  }
  const info = await lstat(candidate);
  if (!info.isFile()) {
    throw fail(ErrorCodes.PUBLISH_NOT_REGULAR_FILE, "仅允许发布工作目录内的常规文件");
  }
  const target = await realpath(candidate);
  if (!isWithin(root, target)) {
    throw fail(ErrorCodes.PUBLISH_OUTSIDE_CWD, "仅允许发布工作目录内的常规文件");
  }
  if (target !== candidate) {
    throw fail(ErrorCodes.PUBLISH_NOT_REGULAR_FILE, "仅允许发布工作目录内的常规文件");
  }
  if (info.size > maxBytes) {
    throw fail(ErrorCodes.PUBLISH_TOO_LARGE, "文件超过发布大小上限");
  }
  return target;
}

/** 打开后再次确认常规文件与大小，防止校验与打开之间被替换。 */
async function openVerified(target: string, maxBytes: number): Promise<FileHandle> {
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) {
      throw fail(ErrorCodes.PUBLISH_NOT_REGULAR_FILE, "文件不允许发布或超过大小上限");
    }
    if (opened.size > maxBytes) {
      throw fail(ErrorCodes.PUBLISH_TOO_LARGE, "文件不允许发布或超过大小上限");
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/** 最多读取 maxBytes + 1 字节，超过即拒绝，并响应取消信号。 */
async function readBounded(
  handle: FileHandle,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const stream = handle.createReadStream({ autoClose: false, start: 0, end: maxBytes, signal });
  try {
    for await (const chunk of stream) {
      const part: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += part.length;
      if (total > maxBytes) throw fail(ErrorCodes.PUBLISH_TOO_LARGE, "文件超过发布大小上限");
      chunks.push(part);
    }
  } finally {
    stream.destroy();
  }
  ensureActive(signal);
  return Buffer.concat(chunks, total);
}

export async function publishFile(
  store: FetchStore,
  cwd: string,
  path: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ ref: string }> {
  ensureActive(signal);
  ensureMaxBytes(maxBytes);
  let handle: FileHandle | undefined;
  try {
    const target = await resolveSourcePath(cwd, path, maxBytes);
    handle = await openVerified(target, maxBytes);
    const bytes = await readBounded(handle, maxBytes, signal);
    ensureActive(signal);
    const stored = store.put(
      bytes,
      { contentType: contentTypeFor(path), sourceUrl: "" },
      () => ensureActive(signal),
    );
    return { ref: `file@${stored.id}` };
  } catch (error) {
    throw normalizeError(error, signal);
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}
