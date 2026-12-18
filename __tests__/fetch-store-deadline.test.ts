import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSilentLogger } from "./helpers/logger.js";
import { FetchStore } from "../src/fetch/store.js";

const tmpDirs: string[] = [];
const meta = { contentType: "image/png", sourceUrl: "https://example.com/a.png" };
const deadline = 1000;
const timeout = new Error("FETCH_TIMEOUT");

function tmpStore(logger = createSilentLogger()): { dir: string; store: FetchStore } {
  const dir = mkdtempSync(join(tmpdir(), "fetch-store-deadline-"));
  tmpDirs.push(dir);
  return { dir, store: new FetchStore(dir, 604800000, 1 << 30, logger) };
}

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(path);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

function fileId(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function pathsFor(dir: string, bytes: Buffer) {
  const id = fileId(bytes);
  const subdir = join(dir, id.slice(0, 2));
  return {
    id,
    subdir,
    data: join(subdir, `${id}.png`),
    sidecar: join(subdir, `${id}.json`),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(0));
});

afterEach(() => {
  vi.useRealTimers();
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

interface ExpiryStage {
  name: string;
  trigger: (paths: ReturnType<typeof pathsFor>, bytes: Buffer) => boolean;
}

describe("FetchStore.put deadline guard", () => {
  const stages: ExpiryStage[] = [
    { name: "hash 后", trigger: () => true },
    { name: "写入前（目录已建）", trigger: (p) => existsSync(p.subdir) },
    {
      name: "数据写盘后、侧车前",
      trigger: (p, bytes) => existsSync(p.data) && readFileSync(p.data).equals(bytes),
    },
    {
      name: "侧车提交后",
      trigger: (p) => existsSync(p.sidecar) && readFileSync(p.sidecar, "utf8").includes('"ext":".png"'),
    },
  ];

  it.each(stages)("$name 过期时清理本次新建文件", ({ name, trigger }) => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from(`expires-${name}`);
    const paths = pathsFor(dir, bytes);
    let expired = false;
    const guard = (): void => {
      if (!expired && trigger(paths, bytes)) {
        expired = true;
        vi.setSystemTime(new Date(deadline));
      }
      if (Date.now() >= deadline) throw timeout;
    };

    expect(() => store.put(bytes, meta, guard)).toThrow("FETCH_TIMEOUT");
    expect(expired).toBe(true);
    expect(collectFiles(dir)).toEqual([]);
    expect(store.get(paths.id)).toBeUndefined();
  });

  it("已有同哈希去重时过期，不删除原数据与侧车", () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("already-stored");
    const first = store.put(bytes, meta);
    const sidecarPath = join(dir, first.id.slice(0, 2), `${first.id}.json`);
    const originalData = readFileSync(first.path);
    const originalSidecar = readFileSync(sidecarPath);
    utimesSync(first.path, 1, 1);
    vi.setSystemTime(new Date(60_000));
    let expired = false;
    const guard = (): void => {
      if (!expired && statSync(first.path).mtimeMs > 10_000) {
        expired = true;
        vi.setSystemTime(new Date(120_000));
      }
      if (Date.now() >= 120_000) throw timeout;
    };

    expect(() => store.put(bytes, meta, guard)).toThrow("FETCH_TIMEOUT");
    expect(expired).toBe(true);
    expect(readFileSync(first.path)).toEqual(originalData);
    expect(readFileSync(sidecarPath)).toEqual(originalSidecar);
    expect(collectFiles(dir).sort()).toEqual([first.path, sidecarPath].sort());
  });

  it("同内容不同 MIME 失败时恢复旧侧车并保留旧数据与无关文件", () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("same-bytes-different-mime");
    const first = store.put(bytes, meta);
    const subdir = join(dir, first.id.slice(0, 2));
    const sidecarPath = join(subdir, `${first.id}.json`);
    const unrelated = join(subdir, "unrelated.txt");
    writeFileSync(unrelated, "keep-me");
    const originalData = readFileSync(first.path);
    const originalSidecar = readFileSync(sidecarPath);
    let expired = false;
    const guard = (): void => {
      if (!expired && existsSync(sidecarPath)) {
        if (!readFileSync(sidecarPath).equals(originalSidecar)) {
          expired = true;
          vi.setSystemTime(new Date(deadline));
        }
      }
      if (Date.now() >= deadline) throw timeout;
    };

    expect(() =>
      store.put(
        bytes,
        { contentType: "application/octet-stream", sourceUrl: "https://example.com/a.bin" },
        guard,
      ),
    ).toThrow("FETCH_TIMEOUT");
    expect(expired).toBe(true);
    expect(existsSync(join(subdir, `${first.id}.bin`))).toBe(false);
    expect(readFileSync(first.path)).toEqual(originalData);
    expect(readFileSync(sidecarPath)).toEqual(originalSidecar);
    expect(existsSync(unrelated)).toBe(true);
    expect(collectFiles(dir).sort()).toEqual([first.path, sidecarPath, unrelated].sort());
  });

  it("独占写入不覆盖已有目标，失败时清理本次文件", () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("publish-collision");
    const paths = pathsFor(dir, bytes);
    let createdExisting = false;
    const guard = (): void => {
      if (!createdExisting && existsSync(paths.subdir)) {
        createdExisting = true;
        writeFileSync(paths.data, "other-request");
      }
    };

    expect(() => store.put(bytes, meta, guard)).toThrow();
    expect(createdExisting).toBe(true);
    expect(readFileSync(paths.data, "utf8")).toBe("other-request");
    expect(collectFiles(dir)).toEqual([paths.data]);
  });

  it("侧车写失败明确抛错并清理本次新建文件", () => {
    const logger = createSilentLogger();
    const warn = vi.spyOn(logger, "warn");
    const { dir, store } = tmpStore(logger);
    const bytes = Buffer.from("sidecar-write-failure");
    const paths = pathsFor(dir, bytes);
    mkdirSync(paths.subdir, { recursive: true });
    mkdirSync(paths.sidecar);

    expect(() => store.put(bytes, meta)).toThrow("侧车写入失败");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("侧车写入失败"));
    expect(existsSync(paths.data)).toBe(false);
    expect(store.get(paths.id)).toBeUndefined();
    expect(collectFiles(dir)).toEqual([]);
    expect(store.stats()).toEqual({ files: 0, bytes: 0 });
  });

  it("去重时侧车写失败明确抛错且不清理已有文件", () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("dedup-sidecar-write-failure");
    const first = store.put(bytes, meta);
    const sidecarPath = join(dir, first.id.slice(0, 2), `${first.id}.json`);
    rmSync(sidecarPath);
    mkdirSync(sidecarPath);

    expect(() =>
      store.put(bytes, {
        contentType: "application/octet-stream",
        sourceUrl: "https://example.com/a.bin",
      }),
    ).toThrow("侧车写入失败");
    expect(readFileSync(first.path)).toEqual(bytes);
    expect(existsSync(sidecarPath)).toBe(true);
    expect(collectFiles(dir)).toEqual([first.path]);
  });

  it("去重写入失败时保留已有文件与插件授权", () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("dedup-preserve-grant");
    const host = store.put(bytes, meta);
    const scoped = store.putScoped(
      bytes,
      { name: "keep.txt", contentType: "text/plain" },
      "scope-a",
    );
    expect(scoped.deduped).toBe(true);
    const sidecarPath = join(dir, host.id.slice(0, 2), `${host.id}.json`);
    const originalData = readFileSync(host.path);
    const originalSidecar = readFileSync(sidecarPath);
    let expired = false;
    const guard = (): void => {
      if (!expired && existsSync(sidecarPath) && !readFileSync(sidecarPath).equals(originalSidecar)) {
        expired = true;
        vi.setSystemTime(new Date(deadline));
      }
      if (Date.now() >= deadline) throw timeout;
    };

    expect(() =>
      store.put(
        bytes,
        { contentType: "application/octet-stream", sourceUrl: "https://example.com/a.bin" },
        guard,
      ),
    ).toThrow("FETCH_TIMEOUT");
    expect(expired).toBe(true);
    expect(readFileSync(host.path)).toEqual(originalData);
    expect(readFileSync(sidecarPath)).toEqual(originalSidecar);
    expect(store.get(host.id)).toMatchObject({ contentType: "image/png", size: bytes.length });
    expect(store.getScoped(host.id, "scope-a")).toMatchObject({
      name: "keep.txt",
      contentType: "text/plain",
      size: bytes.length,
    });
    expect(collectFiles(dir).sort()).toEqual([host.path, sidecarPath].sort());
  });

  it("GC 与 stats 忽略临时产物", () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("real-data");
    const stored = store.put(bytes, meta);
    const subdir = join(dir, stored.id.slice(0, 2));
    const temp = join(subdir, `${stored.id}.json.tmp-999-deadbeef`);
    writeFileSync(temp, "partial");

    expect(store.stats()).toEqual({ files: 1, bytes: bytes.length });
    expect(store.gc(Date.now())).toEqual({ removed: 0, freedBytes: 0 });
    expect(existsSync(temp)).toBe(true);
  });
});
