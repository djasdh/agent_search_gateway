/** 仓库配置与缓存的原子文件写入，失败不破坏已有有效文件。 */

import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

export interface AtomicWriteOptions {
  /** 是否保留已有文件权限；默认 true。 */
  preserveMode?: boolean;
  /** 默认 0o644，新建文件时使用。 */
  defaultMode?: number;
  /** 目标已是符号链接时是否拒绝；默认 true。缓存修复可设为 false 以原子替换链接。 */
  rejectSymlink?: boolean;
}

function symlinkMode(options: AtomicWriteOptions): number {
  if (options.rejectSymlink === false) return options.defaultMode ?? 0o644;
  throw new Error("目标文件是符号链接");
}

async function existingMode(file: string, options: AtomicWriteOptions): Promise<number> {
  if (options.preserveMode === false) return options.defaultMode ?? 0o644;
  try {
    const stat = await fsp.lstat(file);
    if (stat.isSymbolicLink()) return symlinkMode(options);
    return stat.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return options.defaultMode ?? 0o644;
    }
    throw error;
  }
}

function tempPathOf(file: string): string {
  const dir = path.dirname(file);
  const base = path.basename(file);
  return path.join(dir, `.${base}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
}

/** 同目录临时文件写完并 sync 后 rename，替换现有普通文件；不留半写文件。 */
export async function atomicWriteFile(
  file: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true });
  const mode = await existingMode(file, options);
  const temp = tempPathOf(file);
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    handle = await fsp.open(temp, "wx", mode);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fsp.chmod(temp, mode);
    await fsp.rename(temp, file);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    throw error;
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
}
