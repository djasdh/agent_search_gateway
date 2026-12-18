import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cacheStoreAvailable,
  createCacheStore,
  type CacheStoreOptions,
} from "../../src/extensions/cache-store.js";

const tempDirs: string[] = [];

function tempDbPath(...parts: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "asg-cache-store-"));
  tempDirs.push(dir);
  return join(dir, ...parts);
}

function mem(options: Partial<CacheStoreOptions> = {}) {
  return createCacheStore({ path: ":memory:", maxBytes: 1024, maxEntries: 10, ...options });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!cacheStoreAvailable())("createCacheStore", () => {
  it("基本读写、scope/key 隔离、更新、删除与幂等关闭", () => {
    const store = mem();
    store.set("账号/1:插件a", "k", '{"v":1}', 100, 1);
    store.set("账号/2:插件b", "k", '{"v":2}', 100, 1);
    expect(store.get("账号/1:插件a", "k", 2)).toBe('{"v":1}');
    expect(store.get("账号/2:插件b", "k", 2)).toBe('{"v":2}');
    expect(store.get("账号/1:插件a", "missing", 2)).toBeUndefined();

    store.set("账号/1:插件a", "k", '{"v":3}', 200, 3);
    expect(store.get("账号/1:插件a", "k", 4)).toBe('{"v":3}');
    store.delete("账号/1:插件a", "k");
    expect(store.get("账号/1:插件a", "k", 5)).toBeUndefined();
    expect(store.get("账号/2:插件b", "k", 5)).toBe('{"v":2}');
    store.delete("账号/1:插件a", "k");
    store.close();
    store.close();
  });

  it("过期未 GC 不命中，读取/写入/GC 分别清理到期项", () => {
    const store = mem();
    store.set("s", "exp", "old", 10, 0);
    store.set("s", "ok", "keep", 100, 0);
    expect(store.get("s", "exp", 9)).toBe("old");
    expect(store.get("s", "exp", 10)).toBeUndefined();
    expect(store.get("s", "ok", 10)).toBe("keep");
    store.set("s", "exp2", "gone", 20, 0);
    store.gc(20);
    expect(store.get("s", "exp2", 21)).toBeUndefined();
    expect(store.get("s", "ok", 21)).toBe("keep");

    const cap = mem({ maxEntries: 2 });
    cap.set("s", "valid", "V", 1000, 0);
    cap.set("s", "expired", "E", 6, 5);
    // 写时先清理较新的过期项，不应按容量逐出有效项。
    cap.set("s", "fresh", "F", 2000, 10);
    expect(cap.get("s", "valid", 11)).toBe("V");
    expect(cap.get("s", "fresh", 11)).toBe("F");
    cap.close();
    store.close();
  });

  it("按单调访问序号逐出：同时间戳刷新与时钟回拨都不会误逐新值", () => {
    const store = mem({ maxEntries: 2 });
    store.set("s", "a", "A", 5000, 1000);
    store.set("s", "b", "B", 5000, 1000);
    expect(store.get("s", "a", 1000)).toBe("A"); // 同时间戳靠序号刷新 a
    store.set("s", "c", "C", 5000, 500); // 时钟回拨，c 的墙钟时间最小但序号最新

    expect(store.get("s", "a", 500)).toBe("A");
    expect(store.get("s", "c", 500)).toBe("C");
    expect(store.get("s", "b", 500)).toBeUndefined();
    store.close();
  });

  it("字节上限跨 scope 计 UTF-8，一次遍历逐出多个最旧前缀", () => {
    const store = mem({ maxBytes: 8 });
    store.set("s1", "a", "x", 1000, 1); // 1 字节
    store.set("s2", "b", "x", 1000, 2); // 1 字节
    store.set("s2", "c", "中文", 1000, 3); // UTF-8 6 字节，合计 8
    store.set("s1", "d", "xyz", 1000, 4); // 3 字节，超 3 字节，需逐出 a/b/c

    expect(store.get("s1", "a", 5)).toBeUndefined();
    expect(store.get("s2", "b", 5)).toBeUndefined();
    expect(store.get("s2", "c", 5)).toBeUndefined();
    expect(store.get("s1", "d", 5)).toBe("xyz");
    store.close();
  });

  it("更新只按新旧字节差计数，删除释放容量", () => {
    const store = mem({ maxBytes: 10, maxEntries: 2 });
    store.set("s", "a", "123456", 1000, 1);
    store.set("s", "a", "12", 1000, 2);
    store.set("s", "a", "1234", 1000, 3);
    store.set("s", "b", "123456", 1000, 4);
    expect(store.get("s", "a", 5)).toBe("1234");
    expect(store.get("s", "b", 5)).toBe("123456");

    const single = mem({ maxEntries: 1 });
    single.set("s", "a", "A", 1000, 1);
    single.delete("s", "a");
    single.set("s", "b", "B", 1000, 2);
    expect(single.get("s", "b", 3)).toBe("B");
    single.close();
    store.close();
  });

  it("超大单项明确拒绝并保留旧值", () => {
    const store = mem({ maxBytes: 8, maxEntries: 2 });
    store.set("s", "a", "123456", 1000, 1);
    store.set("s", "b", "ok", 1000, 2);

    expect(() => store.set("s", "a", "123456789", 1000, 3)).toThrow(/超过容量上限/);
    expect(() => store.set("s", "new", "123456789", 1000, 4)).toThrow(/超过容量上限/);
    expect(store.get("s", "a", 5)).toBe("123456");
    expect(store.get("s", "b", 5)).toBe("ok");
    expect(store.get("s", "new", 5)).toBeUndefined();
    store.close();
  });

  it("自动创建嵌套目录，重开降低配额后由 gc 按最旧序号逐出到新上限", () => {
    const dbPath = tempDbPath("nested", "deeper", "cache.sqlite");
    const store = createCacheStore({ path: dbPath, maxBytes: 1000, maxEntries: 5 });
    store.set("s", "a", "1234567", 1000, 1); // 7 字节
    store.set("s", "b", "12", 1000, 2);
    store.set("s", "c", "12", 1000, 3);
    store.set("s", "d", "12", 1000, 4);
    store.close();
    store.close();

    const reopened = createCacheStore({ path: dbPath, maxBytes: 4, maxEntries: 2 });
    reopened.gc(5);
    expect(reopened.get("s", "a", 6)).toBeUndefined();
    expect(reopened.get("s", "b", 6)).toBeUndefined();
    expect(reopened.get("s", "c", 6)).toBe("12");
    expect(reopened.get("s", "d", 6)).toBe("12");
    reopened.close();
  });

  it("更新/插入失败时整个事务回滚，旧值、过期清理与触发器计数均恢复", () => {
    const dbPath = tempDbPath("rollback.sqlite");
    const store = createCacheStore({ path: dbPath, maxBytes: 1024, maxEntries: 10 });
    store.set("s", "old", "OLD", 1000, 1);
    store.set("s", "expired", "EXP", 5, 1);
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const raw = new DatabaseSync(dbPath);
    const readMeta = () =>
      raw.prepare("SELECT total_bytes AS b, total_entries AS e FROM cache_meta WHERE id = 1").get() as {
        b: number;
        e: number;
      };

    try {
      raw.exec(`
        CREATE TRIGGER fail_update BEFORE UPDATE OF value ON cache
        BEGIN SELECT RAISE(ABORT, 'boom'); END
      `);
      expect(() => store.set("s", "old", "NEW", 2000, 10)).toThrow(/boom/);
      expect(readMeta()).toMatchObject({ b: 6, e: 2 });
      expect(store.get("s", "old", 10)).toBe("OLD");

      raw.exec(`
        DROP TRIGGER fail_update;
        CREATE TRIGGER fail_insert BEFORE INSERT ON cache
        BEGIN SELECT RAISE(ABORT, 'insert-boom'); END
      `);
      store.gc(11); // 清理 expired，剩 old 1 条
      expect(() => store.set("s", "new", "NEW", 2000, 12)).toThrow(/insert-boom/);
      expect(store.get("s", "new", 13)).toBeUndefined();
      expect(store.get("s", "old", 13)).toBe("OLD");
      expect(readMeta()).toMatchObject({ b: 3, e: 1 });

      raw.exec("DROP TRIGGER fail_insert");
      store.set("s", "new", "NEW", 2000, 14);
      expect(store.get("s", "new", 15)).toBe("NEW");
    } finally {
      raw.close();
      store.close();
    }
  });

  it("容量参数必须是正安全整数", () => {
    const invalid: Array<[number, number]> = [
      [0, 1],
      [1, 0],
      [-1, 1],
      [1, -1],
      [1.5, 1],
      [1, 1.5],
      [Number.MAX_SAFE_INTEGER + 1, 1],
      [1, Number.MAX_SAFE_INTEGER + 1],
      [Number.NaN, 1],
      [1, Number.POSITIVE_INFINITY],
    ];
    for (const [maxBytes, maxEntries] of invalid) {
      expect(() => createCacheStore({ path: ":memory:", maxBytes, maxEntries })).toThrow(/正安全整数/);
    }
  });
});
