import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FetchStore } from "../src/fetch/store.js";

const tmpDirs: string[] = [];

function tmpStore(opts: { ttlMs?: number; maxTotalBytes?: number } = {}): { dir: string; store: FetchStore } {
  const dir = mkdtempSync(join(tmpdir(), "fetch-store-"));
  tmpDirs.push(dir);
  return {
    dir,
    store: new FetchStore(dir, opts.ttlMs ?? 604800000, opts.maxTotalBytes ?? 1 << 30),
  };
}

function countFiles(dir: string): number {
  let n = 0;
  for (const sub of readdirSync(dir)) {
    for (const f of readdirSync(join(dir, sub))) {
      if (!f.endsWith(".json")) n += 1;
    }
  }
  return n;
}

afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("FetchStore", () => {
  const meta = { contentType: "image/png", sourceUrl: "https://example.com/a.png" };

  it("put 落盘并可按 id 取回", () => {
    const { store } = tmpStore();
    const buf = Buffer.from("hello-bytes");
    const f = store.put(buf, meta);

    expect(f.id).toMatch(/^[0-9a-f]{64}$/);
    expect(f.size).toBe(buf.length);
    expect(f.deduped).toBe(false);
    expect(f.url).toBe(`/files/${f.id}`);
    expect(existsSync(f.path)).toBe(true);

    const ref = store.get(f.id);
    expect(ref).not.toBeUndefined();
    expect(ref!.contentType).toBe("image/png");
    expect(ref!.size).toBe(buf.length);
    expect(ref!.ext).toBe(".png");
  });

  it("同内容幂等：deduped=true 且不新增文件", () => {
    const { dir, store } = tmpStore();
    const buf = Buffer.from("same-content");
    const a = store.put(buf, meta);
    const b = store.put(buf, meta);
    expect(a.id).toBe(b.id);
    expect(b.deduped).toBe(true);
    expect(countFiles(dir)).toBe(1);
  });

  it("宿主 put 与插件 putScoped 物理去重但元数据与授权隔离", () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("host-and-scoped");
    const host = store.put(bytes, {
      contentType: "image/png",
      sourceUrl: "https://example.com/a.png",
    });
    const scoped = store.putScoped(
      bytes,
      { name: "doc.txt", contentType: "text/plain" },
      "scope-a",
    );
    expect(host.deduped).toBe(false);
    expect(scoped.deduped).toBe(true);
    expect(scoped.id).toBe(host.id);
    expect(store.get(host.id)).toMatchObject({ contentType: "image/png", size: bytes.length });
    expect(store.getScoped(host.id, "scope-a")).toMatchObject({
      name: "doc.txt",
      contentType: "text/plain",
      size: bytes.length,
    });
    expect(store.getScoped(host.id, "scope-b")).toBeUndefined();
    expect(countFiles(dir)).toBe(1);

    const rewrittenHost = store.put(bytes, {
      contentType: "application/octet-stream",
      sourceUrl: "https://example.com/a.bin",
    });
    expect(rewrittenHost.deduped).toBe(true);
    expect(store.get(host.id)?.contentType).toBe("application/octet-stream");
    expect(store.getScoped(host.id, "scope-a")).toMatchObject({
      name: "doc.txt",
      contentType: "text/plain",
    });

    const rewrittenScoped = store.putScoped(
      bytes,
      { name: "new.csv", contentType: "text/csv" },
      "scope-a",
    );
    expect(rewrittenScoped.deduped).toBe(true);
    expect(store.get(host.id)?.contentType).toBe("application/octet-stream");
    expect(store.getScoped(host.id, "scope-a")).toMatchObject({
      name: "new.csv",
      contentType: "text/csv",
    });
    expect(countFiles(dir)).toBe(1);
  });

  it("id 非法 / 不存在时 get 返回 undefined", () => {
    const { store } = tmpStore();
    expect(store.get("../../etc/passwd")).toBeUndefined();
    expect(store.get("0".repeat(64))).toBeUndefined();
    expect(store.openReadStream("../x")).toBeUndefined();
  });

  it("TTL 到期被 gc 清走（含侧车）", () => {
    const { dir, store } = tmpStore({ ttlMs: 1000 });
    const f = store.put(Buffer.from("expire-me"), meta);
    // 把 mtime 拨到 2 小时前
    const old = (Date.now() - 7200_000) / 1000;
    utimesSync(f.path, old, old);

    const r = store.gc(Date.now());
    expect(r.removed).toBe(1);
    expect(existsSync(f.path)).toBe(false);
    expect(store.get(f.id)).toBeUndefined();
    expect(countFiles(dir)).toBe(0);
  });

  it("总量超配额时按最旧优先清理", () => {
    const { store } = tmpStore({ maxTotalBytes: 30, ttlMs: 604800000 });
    const older = store.put(Buffer.alloc(20, 1), meta);
    const newer = store.put(Buffer.alloc(20, 2), meta);

    const old = (Date.now() - 3600_000) / 1000;
    utimesSync(older.path, old, old);

    const r = store.gc(Date.now());
    expect(r.removed).toBeGreaterThanOrEqual(1);
    expect(store.get(older.id)).toBeUndefined();
    expect(store.get(newer.id)).not.toBeUndefined();
  });

  it("同哈希多扩展并存时，清理旧副本不删除仍存活对象的侧车", () => {
    const { dir, store } = tmpStore({ ttlMs: 1000 });
    const bytes = Buffer.from("same-hash-duplicate-ext");
    const fresh = store.put(bytes, meta);
    const id = createHash("sha256").update(bytes).digest("hex");
    const subdir = join(dir, id.slice(0, 2));
    const legacy = join(subdir, `${id}.txt`);
    writeFileSync(legacy, bytes);
    const old = (Date.now() - 7200_000) / 1000;
    utimesSync(legacy, old, old);

    const removed = store.gc(Date.now());
    expect(removed.removed).toBe(1);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(fresh.path)).toBe(true);
    expect(store.get(id)).toMatchObject({ id, contentType: "image/png", size: bytes.length });
  });

  it("配额清理移除同哈希旧扩展副本时保留仍存活对象的侧车", () => {
    const { dir, store } = tmpStore({ maxTotalBytes: 30, ttlMs: 604800000 });
    const bytes = Buffer.from("same-hash-quota-dup");
    const fresh = store.put(bytes, meta);
    const id = createHash("sha256").update(bytes).digest("hex");
    const subdir = join(dir, id.slice(0, 2));
    const legacy = join(subdir, `${id}.txt`);
    writeFileSync(legacy, bytes);
    const old = (Date.now() - 3600_000) / 1000;
    utimesSync(legacy, old, old);

    const removed = store.gc(Date.now());
    expect(removed.removed).toBe(1);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(fresh.path)).toBe(true);
    expect(store.get(id)).toMatchObject({ id, contentType: "image/png", size: bytes.length });
  });

  it("stats 汇总文件数与字节数", () => {
    const { store } = tmpStore();
    store.put(Buffer.alloc(10), meta);
    store.put(Buffer.alloc(20), meta);
    const s = store.stats();
    expect(s.files).toBe(2);
    expect(s.bytes).toBe(30);
  });
});
