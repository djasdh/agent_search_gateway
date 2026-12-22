import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({
  calls: new Map<string, number>(),
  failAt: new Map<string, number>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      const target = String(args[0]);
      const count = (control.calls.get(target) ?? 0) + 1;
      control.calls.set(target, count);
      const failAt = control.failAt.get(target);
      if (failAt !== undefined && count >= failAt) {
        const error = new Error("EACCES") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
      return actual.readdirSync(...args);
    }) as typeof actual.readdirSync,
  };
});

import { FetchStore } from "../src/fetch/store.js";

const dirs: string[] = [];
const meta = { contentType: "image/png", sourceUrl: "https://example.com/a.png" };

function tmpStore(ttlMs: number, maxTotalBytes = 1 << 30): { dir: string; store: FetchStore } {
  const dir = mkdtempSync(join(tmpdir(), "fetch-store-gc-io-"));
  dirs.push(dir);
  return { dir, store: new FetchStore(dir, ttlMs, maxTotalBytes) };
}

function resetControl(failSubdir?: string): void {
  control.calls.clear();
  control.failAt.clear();
  if (failSubdir) control.failAt.set(failSubdir, 2);
}

afterEach(() => {
  control.calls.clear();
  control.failAt.clear();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("FetchStore GC 侧车批量复核", () => {
  it("TTL 清理后目录读取失败时保留待删侧车", () => {
    const { dir, store } = tmpStore(1000);
    const bytes = Buffer.from("ttl-final-review-read-failure");
    const file = store.put(bytes, meta);
    const id = createHash("sha256").update(bytes).digest("hex");
    const subdir = join(dir, id.slice(0, 2));
    const sidecar = join(subdir, `${id}.json`);
    const old = (Date.now() - 7200_000) / 1000;
    utimesSync(file.path, old, old);

    resetControl(subdir);
    const removed = store.gc(Date.now());
    expect(removed).toEqual({ removed: 1, freedBytes: bytes.length });
    expect(existsSync(file.path)).toBe(false);
    expect(existsSync(sidecar)).toBe(true);
    expect(control.calls.get(subdir)).toBe(2);
  });

  it("配额清理后目录读取失败时保留待删侧车", () => {
    const { dir, store } = tmpStore(604800000, 10);
    const bytes = Buffer.from("quota-final-review-read-failure");
    const file = store.put(bytes, meta);
    const id = createHash("sha256").update(bytes).digest("hex");
    const subdir = join(dir, id.slice(0, 2));
    const sidecar = join(subdir, `${id}.json`);

    resetControl(subdir);
    const removed = store.gc(Date.now());
    expect(removed).toEqual({ removed: 1, freedBytes: bytes.length });
    expect(existsSync(file.path)).toBe(false);
    expect(existsSync(sidecar)).toBe(true);
    expect(control.calls.get(subdir)).toBe(2);
  });

  it("同目录多个待删侧车只在清理后复核目录一次", () => {
    const { dir, store } = tmpStore(1000);
    const bytes = Buffer.from("batch-sidecar-review");
    const file = store.put(bytes, meta);
    const id = createHash("sha256").update(bytes).digest("hex");
    const subdir = join(dir, id.slice(0, 2));
    const sidecar = join(subdir, `${id}.json`);
    const others = ["txt", "bin"].map((ext) => join(subdir, `${id}.${ext}`));
    for (const path of others) writeFileSync(path, bytes);
    const old = (Date.now() - 7200_000) / 1000;
    for (const path of [file.path, ...others]) utimesSync(path, old, old);

    resetControl();
    const removed = store.gc(Date.now());
    expect(removed.removed).toBe(3);
    expect(existsSync(sidecar)).toBe(false);
    expect(control.calls.get(subdir)).toBe(2);
  });
});
