/** 本地可信 Python 脚本发布：仅允许工作目录内常规文件，返回 file@sha256。 */

import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { contentTypeForExt } from "../fetch/convert.js";
import type { FetchStore } from "../fetch/store.js";

const EXT_ALIASES: Record<string, string> = {
  ".htm": "text/html",
  ".jpeg": "image/jpeg",
  ".markdown": "text/markdown",
  ".tif": "image/tiff",
  ".tsv": "text/tab-separated-values",
};

class PublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishError";
  }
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
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new PublishError("发布大小上限无效");
}

function isWithin(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function contentTypeFor(path: string): string {
  const ext = extname(path).toLowerCase();
  return EXT_ALIASES[ext] ?? contentTypeForExt(ext);
}

function normalizeError(error: unknown, signal: AbortSignal): PublishError {
  if (error instanceof PublishError) return error;
  if (signal.aborted) return abortError();
  return new PublishError("发布文件失败");
}

/** 校验工作目录真实路径边界与常规文件（拒绝符号链接与特殊文件），并检查大小上限。 */
async function resolveSourcePath(cwd: string, path: string, maxBytes: number): Promise<string> {
  const root = await realpath(cwd);
  const candidate = resolve(root, path);
  if (!isWithin(root, candidate)) throw new PublishError("路径不在允许的工作目录内");
  const info = await lstat(candidate);
  if (!info.isFile()) throw new PublishError("仅允许发布工作目录内的常规文件");
  const target = await realpath(candidate);
  if (!isWithin(root, target) || target !== candidate) {
    throw new PublishError("仅允许发布工作目录内的常规文件");
  }
  if (info.size > maxBytes) throw new PublishError("文件超过发布大小上限");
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
    if (!opened.isFile() || opened.size > maxBytes) {
      throw new PublishError("文件不允许发布或超过大小上限");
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
      if (total > maxBytes) throw new PublishError("文件超过发布大小上限");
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
