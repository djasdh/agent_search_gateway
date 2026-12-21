/** 严格本地文件读取：限制大小、拒绝符号链接与路径逃逸。 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

export type LocalReadFailureKind =
  | "missing_root"
  | "missing"
  | "unsafe"
  | "too_large"
  | "io";

export type LocalReadResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; kind: LocalReadFailureKind };

function hasUnsafeSegment(segment: string): boolean {
  return (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("\0")
  );
}

async function readHandleLimited(handle: FileHandle, limit: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunk = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > limit) return undefined;
    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks, total);
}

type StatLookup =
  | { ok: true; stat: fs.Stats }
  | { ok: false; kind: LocalReadFailureKind };

async function lstatComponent(target: string): Promise<StatLookup> {
  try {
    return { ok: true, stat: await fsp.lstat(target) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, kind: code === "ENOENT" ? "missing" : "io" };
  }
}

function componentFailure(
  stat: fs.Stats,
  last: boolean,
  limit: number,
): LocalReadFailureKind | undefined {
  if (stat.isSymbolicLink()) return "unsafe";
  if (!last) return stat.isDirectory() ? undefined : "unsafe";
  if (!stat.isFile()) return "unsafe";
  return stat.size > limit ? "too_large" : undefined;
}

async function checkComponents(
  root: string,
  segments: readonly string[],
  limit: number,
): Promise<{ ok: true; file: string } | { ok: false; kind: LocalReadFailureKind }> {
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const lookup = await lstatComponent(current);
    if (!lookup.ok) return lookup;
    const last = index === segments.length - 1;
    const failure = componentFailure(lookup.stat, last, limit);
    if (failure !== undefined) return { ok: false, kind: failure };
  }
  return { ok: true, file: current };
}

function filePrecheckFailure(stat: fs.Stats, limit: number): LocalReadFailureKind | undefined {
  if (stat.isSymbolicLink() || !stat.isFile()) return "unsafe";
  return stat.size > limit ? "too_large" : undefined;
}

function openFailureKind(code: string | undefined): LocalReadFailureKind {
  if (code === "ENOENT") return "missing";
  if (code === "ELOOP") return "unsafe";
  return "io";
}

async function openNoFollow(
  file: string,
): Promise<{ ok: true; handle: FileHandle } | { ok: false; kind: LocalReadFailureKind }> {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  try {
    return { ok: true, handle: await fsp.open(file, flags) };
  } catch (error) {
    return { ok: false, kind: openFailureKind((error as NodeJS.ErrnoException).code) };
  }
}

function openedStatFailure(
  stat: fs.Stats,
  expected: fs.Stats,
  limit: number,
): LocalReadFailureKind | undefined {
  if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino) {
    return "unsafe";
  }
  return stat.size > limit ? "too_large" : undefined;
}

async function readOpenedHandle(
  handle: FileHandle,
  expected: fs.Stats,
  limit: number,
): Promise<LocalReadResult> {
  try {
    const stat = await handle.stat();
    const failure = openedStatFailure(stat, expected, limit);
    if (failure !== undefined) return { ok: false, kind: failure };
    const bytes = await readHandleLimited(handle, limit);
    return bytes === undefined
      ? { ok: false, kind: "too_large" }
      : { ok: true, bytes };
  } catch {
    return { ok: false, kind: "io" };
  }
}

async function readCheckedFile(
  file: string,
  limit: number,
): Promise<LocalReadResult> {
  const lookup = await lstatComponent(file);
  if (!lookup.ok) return lookup;
  const precheck = filePrecheckFailure(lookup.stat, limit);
  if (precheck !== undefined) return { ok: false, kind: precheck };
  const opened = await openNoFollow(file);
  if (!opened.ok) return opened;
  try {
    return await readOpenedHandle(opened.handle, lookup.stat, limit);
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

/** 在 root 下读取固定相对路径片段组成的普通文件；拒绝任何符号链接与越界路径。 */
export async function readStrictFileUnder(
  root: string,
  segments: readonly string[],
  limit: number,
): Promise<LocalReadResult> {
  if (segments.length === 0 || segments.some(hasUnsafeSegment)) {
    return { ok: false, kind: "unsafe" };
  }
  let realRoot: string;
  try {
    realRoot = await fsp.realpath(path.resolve(root));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, kind: code === "ENOENT" ? "missing_root" : "io" };
  }
  const checked = await checkComponents(realRoot, segments, limit);
  if (!checked.ok) return checked;
  return readCheckedFile(checked.file, limit);
}
