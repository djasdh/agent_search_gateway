/** 测试设施公共小工具：摘要、稳定序列化、原子文件写入与轻量截断。 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 对象键按字典序递归排序，保证不同构造顺序生成相同 JSON。 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = sortValue(item);
    }
    return out;
  }
  return value;
}

export function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

export function truncateText(value: string, max = 300): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

export function writeTextAtomic(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, value, "utf8");
  renameSync(tmp, path);
}

export function readJsonFile<T>(path: string): T {
  if (!existsSync(path)) throw new Error(`文件不存在：${path}`);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function generateRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 17);
  return `bench-${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}
