import { readFile, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename } from "node:path";
import { isAbortLikeError, startTimeout } from "../utils/timeout.js";

/**
 * 本地图片的**公网发布**（ADR-0011）。
 *
 * 用途只有一个：searxng 的 tineye 引擎是 `online_url_search` —— 图片由 **TinEye 侧**
 * 拉取，所以本地文件必须先变成**公网可达的图片 URL** 才能让 tineye 参与。
 * trace.moe 不需要这一步（它接受 multipart 直传）。
 *
 * 协议：**uguu/pomf 系**的上传接口（实测契约）
 *
 *     POST {endpoint}                    # 默认 https://uguu.se/upload?output=json
 *     multipart 字段: files[]
 *     → {"success":true,"files":[{"hash":"…","filename":"…","url":"…","size":…,"dupe":false}]}
 *
 * 因此 `endpoint` 可以指向自建 / 同类的 pomf·uguu 实例而无需改代码。
 * 发布出去的图**公网可见**、由对方按自己的 TTL 删除（uguu 为 3 小时），
 * 对方可能保留上传 IP / 文件名 / 哈希的短时日志 —— 故该能力默认行为由配置决定，
 * 且只在显式提供 `image_path` 时才会用到。
 */

function matchesAt(bytes: Uint8Array, offset: number, signature: readonly number[]): boolean {
  return signature.every((value, index) => bytes[offset + index] === value);
}

/** magic bytes → MIME（只认图片，避免把任意本地文件发到公网）。 */
const IMAGE_SIGNATURES: Array<{ mime: string; test: (b: Uint8Array) => boolean }> = [
  { mime: "image/jpeg", test: (b) => matchesAt(b, 0, [0xff, 0xd8, 0xff]) },
  { mime: "image/png", test: (b) => matchesAt(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { mime: "image/gif", test: (b) => matchesAt(b, 0, [0x47, 0x49, 0x46, 0x38]) },
  {
    mime: "image/webp",
    test: (b) => matchesAt(b, 0, [0x52, 0x49, 0x46, 0x46]) && matchesAt(b, 8, [0x57, 0x45, 0x42, 0x50]),
  },
  { mime: "image/bmp", test: (b) => matchesAt(b, 0, [0x42, 0x4d]) },
  {
    mime: "image/tiff",
    test: (b) => matchesAt(b, 0, [0x49, 0x49, 0x2a]) || matchesAt(b, 0, [0x4d, 0x4d, 0x00]),
  },
];

/** 按 magic bytes 判定图片类型；非图片返回 undefined。 */
export function detectImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length < 12) return undefined;
  return IMAGE_SIGNATURES.find((s) => s.test(bytes))?.mime;
}

export interface LocalImage {
  path: string;
  /** multipart 里用的文件名（只取 basename）。 */
  filename: string;
  mime: string;
  size: number;
  bytes: Uint8Array;
}

export interface PublishError {
  kind: "not_found" | "not_file" | "too_large" | "not_image" | "timeout" | "http" | "network" | "invalid_json" | "api";
  status?: number;
  message: string;
}

export type LoadImageResult = { ok: true; image: LocalImage } | { ok: false; error: PublishError };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function loadAborted(path: string): LoadImageResult {
  return {
    ok: false,
    error: { kind: "timeout", message: `读取 ${path} 已取消或超时` },
  };
}

function loadAbortedIfNeeded(path: string, signal?: AbortSignal): LoadImageResult | undefined {
  if (signal?.aborted) return loadAborted(path);
  return undefined;
}

function imageFilename(path: string): string {
  return basename(path) || "image";
}

type LocalFileResult = { ok: true; stats: Stats } | { ok: false; result: LoadImageResult };

async function statLocalFile(path: string, signal?: AbortSignal): Promise<LocalFileResult> {
  try {
    return { ok: true, stats: await stat(path) };
  } catch (err) {
    if (signal?.aborted || isAbortLikeError(err)) {
      return { ok: false, result: loadAborted(path) };
    }
    return {
      ok: false,
      result: {
        ok: false,
        error: { kind: "not_found", message: `无法读取 ${path}：${errorMessage(err)}` },
      },
    };
  }
}

function validateLocalStats(path: string, stats: Stats, maxBytes: number): LoadImageResult | undefined {
  if (!stats.isFile()) {
    return { ok: false, error: { kind: "not_file", message: `${path} 不是常规文件` } };
  }
  if (maxBytes > 0 && stats.size > maxBytes) {
    return {
      ok: false,
      error: { kind: "too_large", message: `图片 ${stats.size} 字节，超过上限 ${maxBytes} 字节` },
    };
  }
  return undefined;
}

type LocalBytesResult = { ok: true; bytes: Buffer } | { ok: false; result: LoadImageResult };

async function readLocalBytes(path: string, signal?: AbortSignal): Promise<LocalBytesResult> {
  try {
    return { ok: true, bytes: await readFile(path, { signal }) };
  } catch (err) {
    if (signal?.aborted || isAbortLikeError(err)) {
      return { ok: false, result: loadAborted(path) };
    }
    return {
      ok: false,
      result: {
        ok: false,
        error: { kind: "not_found", message: `读取失败：${errorMessage(err)}` },
      },
    };
  }
}

/**
 * 读取并校验一张本地图片：必须是**常规文件**、大小在上限内、**magic bytes 是图片**。
 * 三重校验合起来保证不可能把任意本地文件（配置、密钥…）发到公网。
 */
export async function loadLocalImage(
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<LoadImageResult> {
  const initialAbort = loadAbortedIfNeeded(path, signal);
  if (initialAbort) return initialAbort;
  const statResult = await statLocalFile(path, signal);
  if (!statResult.ok) return statResult.result;
  const afterStatAbort = loadAbortedIfNeeded(path, signal);
  if (afterStatAbort) return afterStatAbort;
  const invalid = validateLocalStats(path, statResult.stats, maxBytes);
  if (invalid) return invalid;
  const readResult = await readLocalBytes(path, signal);
  if (!readResult.ok) return readResult.result;
  const bytes = readResult.bytes;
  const mime = detectImageMime(bytes);
  if (!mime) {
    return { ok: false, error: { kind: "not_image", message: `${path} 不是受支持的图片（jpeg/png/gif/webp/bmp/tiff）` } };
  }
  return { ok: true, image: { path, filename: imageFilename(path), mime, size: bytes.byteLength, bytes } };
}

export type PublishResult = { ok: true; url: string; latencyMs: number } | { ok: false; error: PublishError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

function rejectionReason(error: unknown): string {
  return typeof error === "string" ? error : "上传被拒（success=false）";
}

function isHttpUrl(url: unknown): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

function firstPublishedFileUrl(files: unknown): { url?: string } {
  if (!Array.isArray(files)) return {};
  for (const file of files) {
    if (!isRecord(file)) continue;
    if (isHttpUrl(file.url)) return { url: file.url };
  }
  return {};
}

/** 从 uguu/pomf 的上传响应里取第一个文件 URL（形如 `files[0].url`）。 */
export function extractPublishedUrl(raw: unknown): { url?: string; error?: string } {
  if (!isRecord(raw)) return {};
  if (typeof raw.error === "string" && raw.error.length > 0) return { error: raw.error };
  if (raw.success === false) return { error: rejectionReason(raw.error) };
  return firstPublishedFileUrl(raw.files);
}

interface PublishAbortBinding {
  controller: AbortController;
  timedOut: () => boolean;
  externallyAborted: () => boolean;
  dispose: () => void;
}

function bindPublishAbort(timeoutMs: number, externalSignal?: AbortSignal): PublishAbortBinding {
  const timeout = startTimeout(timeoutMs);
  const controller = new AbortController();
  let externallyAborted = false;
  const abortController = (): void => {
    if (!controller.signal.aborted) controller.abort();
  };
  const onExternalAbort = (): void => {
    externallyAborted = true;
    abortController();
  };
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  timeout.signal.addEventListener("abort", abortController, { once: true });
  if (timeout.signal.aborted) abortController();
  return {
    controller,
    timedOut: () => timeout.timedOut(),
    externallyAborted: () => externallyAborted,
    dispose: () => {
      timeout.dispose();
      externalSignal?.removeEventListener("abort", onExternalAbort);
      timeout.signal.removeEventListener("abort", abortController);
    },
  };
}

function buildPublishForm(image: LocalImage): FormData {
  const form = new FormData();
  form.append("files[]", new Blob([image.bytes as BlobPart], { type: image.mime }), image.filename);
  return form;
}

function publishCatchError(err: unknown, binding: PublishAbortBinding, timeoutMs: number): PublishError {
  if (binding.externallyAborted()) return { kind: "timeout", message: "图床请求已取消/超时" };
  if (binding.timedOut() || isAbortLikeError(err)) {
    return { kind: "timeout", message: `图床请求超时 (>${timeoutMs}ms)` };
  }
  return { kind: "network", message: errorMessage(err) };
}

async function parsePublishResponse(res: Response, latencyMs: number): Promise<PublishResult> {
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, error: { kind: "http", status: res.status, message: `图床 HTTP ${res.status}` } };
  }
  const text = await res.text();
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, error: { kind: "invalid_json", message: "图床返回非 JSON" } };
  }
  const { url, error } = extractPublishedUrl(raw);
  if (!url) return { ok: false, error: { kind: "api", message: error ?? "图床响应里没有可用 URL" } };
  return { ok: true, url, latencyMs };
}

/**
 * 发布到公网图床（uguu/pomf 协议）。失败不抛裸异常，返回结构化错误。
 * 注意：**成功即代表这张图已公网可见**，调用方要据此给用户提示。
 */
export async function publishImage(
  endpoint: string,
  timeoutMs: number,
  image: LocalImage,
  externalSignal?: AbortSignal,
): Promise<PublishResult> {
  const start = Date.now();
  const form = buildPublishForm(image);
  const binding = bindPublishAbort(timeoutMs, externalSignal);
  try {
    if (binding.controller.signal.aborted) {
      return { ok: false, error: { kind: "timeout", message: "图床请求已取消/超时" } };
    }
    const res = await fetch(endpoint, {
      method: "POST",
      body: form,
      signal: binding.controller.signal,
      redirect: "follow",
    });
    const latencyMs = Date.now() - start;
    return await parsePublishResponse(res, latencyMs);
  } catch (err) {
    return { ok: false, error: publishCatchError(err, binding, timeoutMs) };
  } finally {
    binding.dispose();
  }
}
