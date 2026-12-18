import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createIndexStore,
  indexStoreAvailable,
  type IndexSegment,
  type IndexStore,
} from "../src/search/embedding/store.js";
import { normalize } from "../src/utils/vector.js";

const dirs: string[] = [];
function tmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "index-store-test-"));
  dirs.push(dir);
  return join(dir, "index.sqlite");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const v = (values: number[]) => normalize(Float32Array.from(values));
const noop = () => {};

function segment(overrides: Partial<IndexSegment> = {}): IndexSegment {
  return {
    ref: "plugin@item",
    key: "item",
    version: "v1",
    text: "原始分段",
    range: [0, 1],
    hash: "h",
    ...overrides,
  };
}

function commit(
  store: IndexStore,
  scope: string,
  identity: string,
  segments: readonly IndexSegment[],
  vectors: readonly Float32Array[],
): void {
  const generation = store.reserve(scope, identity, noop);
  expect(store.replace(scope, identity, generation, segments, vectors, noop)).toBe(true);
}

function openRaw(path: string) {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const db = new sqlite.DatabaseSync(path, { allowExtension: true });
  const require = createRequire(import.meta.url);
  const vec = require("sqlite-vec") as { getLoadablePath(): string };
  db.loadExtension(vec.getLoadablePath());
  db.enableLoadExtension(false);
  return db;
}

function vecTableName(path: string): string {
  const db = openRaw(path);
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'idx_vec_%'")
      .get() as { name: string } | undefined;
    if (!row) throw new Error("未找到 vec0 表");
    return row.name;
  } finally {
    db.close();
  }
}

describe("IndexStore (node:sqlite + sqlite-vec)", () => {
  it("禁用原生能力时模块仍可导入，仅按需调用失败", async () => {
    vi.resetModules();
    const original = process.getBuiltinModule;
    process.getBuiltinModule = (() => undefined) as typeof process.getBuiltinModule;
    try {
      const mod = await import("../src/search/embedding/store.js");
      expect(mod.indexStoreAvailable()).toBe(false);
      expect(() => mod.createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 })).toThrow(
        /node:sqlite/,
      );
    } finally {
      process.getBuiltinModule = original;
    }
  });

  it("参数校验：维度/命名空间/路径非法时抛错", () => {
    for (const options of [
      { path: "", namespace: "m@4", dim: 4 },
      { path: tmpDb(), namespace: "", dim: 4 },
      { path: tmpDb(), namespace: "m@4", dim: 0 },
      { path: tmpDb(), namespace: "m@4", dim: -1 },
      { path: tmpDb(), namespace: "m@4", dim: 1.5 },
    ]) {
      expect(() => createIndexStore(options)).toThrow();
    }
  });

  it("indexStoreAvailable 在扩展加载异常或缺少 enableLoadExtension 时返回 false", async () => {
    vi.resetModules();
    const original = process.getBuiltinModule;
    class ThrowingDb {
      exec(): void {}
      enableLoadExtension(): void {}
      loadExtension(): never {
        throw new Error("load-failed");
      }
      close(): void {}
    }
    class NoToggleDb {
      exec(): void {}
      loadExtension(): void {}
      close(): void {}
    }
    try {
      process.getBuiltinModule = (() => ({ DatabaseSync: ThrowingDb })) as typeof process.getBuiltinModule;
      const throwing = await import("../src/search/embedding/store.js");
      expect(throwing.indexStoreAvailable(4)).toBe(false);

      vi.resetModules();
      process.getBuiltinModule = (() => ({ DatabaseSync: NoToggleDb })) as typeof process.getBuiltinModule;
      const noToggle = await import("../src/search/embedding/store.js");
      expect(noToggle.indexStoreAvailable()).toBe(false);
    } finally {
      process.getBuiltinModule = original;
    }
  });
});

describe.skipIf(!indexStoreAvailable())("IndexStore 真实持久化行为", () => {
  it("indexStoreAvailable 探测真实 vec0 与维度上限，非法维度返回 false", () => {
    expect(indexStoreAvailable()).toBe(true);
    expect(indexStoreAvailable(4)).toBe(true);
    expect(indexStoreAvailable(8192)).toBe(true);
    expect(indexStoreAvailable(8193)).toBe(false);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(indexStoreAvailable(bad)).toBe(false);
    }
  });

  it("往返读写描述信息，保留相同文本多行及原始范围", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 });
    const sameA = segment({ text: "同一段", range: [0, 0], hash: "same" });
    const sameB = segment({ text: "同一段", range: [1, 1], hash: "same", key: undefined, version: undefined });
    commit(store, "scopeA", "item", [sameA, sameB], [v([1, 0, 0, 0]), v([1, 0, 0, 0])]);

    const vectors = store.vectors("scopeA", ["same", "missing"]);
    expect(vectors.size).toBe(1);
    expect(Array.from(vectors.get("same")!)).toEqual([1, 0, 0, 0]);
    expect(store.vectors("scopeA", []).size).toBe(0);

    const hits = store.knn("scopeA", v([1, 0, 0, 0]), 5);
    expect(hits).toHaveLength(2);
    expect(hits.map((hit) => hit.range)).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(hits[0]!.similarity).toBeCloseTo(1, 6);
    expect(hits[0]!.key).toBe("item");
    expect(hits[0]!.version).toBe("v1");
    expect("key" in hits[1]!).toBe(false);
    expect("version" in hits[1]!).toBe(false);
    expect("hash" in hits[0]!).toBe(false);
    expect(store.knn("scopeA", v([1, 0, 0, 0]), 1)).toHaveLength(1);
    store.close();
  });

  it("KNN 返回真实余弦分数并按相似度降序", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 });
    commit(store, "s", "same", [segment({ ref: "same", hash: "same", text: "same" })], [v([1, 0, 0, 0])]);
    commit(store, "s", "diag", [segment({ ref: "diag", hash: "diag", text: "diag" })], [v([1, 1, 0, 0])]);
    commit(store, "s", "ortho", [segment({ ref: "ortho", hash: "ortho", text: "ortho" })], [v([0, 1, 0, 0])]);
    commit(store, "s", "opposite", [segment({ ref: "opposite", hash: "opposite", text: "opp" })], [v([-1, 0, 0, 0])]);

    const hits = store.knn("s", v([1, 0, 0, 0]), 10);
    expect(hits.map((hit) => hit.ref)).toEqual(["same", "diag", "ortho", "opposite"]);
    expect(hits[0]!.similarity).toBeCloseTo(1, 6);
    expect(hits[1]!.similarity).toBeCloseTo(Math.SQRT1_2, 5);
    expect(hits[2]!.similarity).toBeCloseTo(0, 6);
    expect(hits[3]!.similarity).toBeCloseTo(-1, 6);
    for (let i = 1; i < hits.length; i++) {
      expect(hits[i - 1]!.similarity).toBeGreaterThanOrEqual(hits[i]!.similarity);
    }
    store.close();
  });

  it("更新成功替换旧版本并移除不再引用的旧向量", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 });
    commit(store, "s", "id", [segment({ text: "old", hash: "old" })], [v([1, 0, 0, 0])]);
    commit(store, "s", "id", [segment({ text: "new", hash: "new", version: "v2" })], [v([0, 1, 0, 0])]);

    expect(store.vectors("s", ["old"]).size).toBe(0);
    expect(store.vectors("s", ["new"]).size).toBe(1);
    const hits = store.knn("s", v([0, 1, 0, 0]), 5);
    expect(hits.map((hit) => hit.text)).toEqual(["new"]);
    expect(hits[0]!.version).toBe("v2");
    expect(store.stale("s")).toEqual([]);
    store.close();
  });

  it("作用域隔离且 KNN 先过滤作用域再取 top-k", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 });
    commit(store, "scopeA", "idA", [segment({ ref: "A", text: "A", hash: "shared" })], [v([1, 0, 0, 0])]);
    commit(store, "scopeB", "idB", [segment({ ref: "B", text: "B", hash: "shared" })], [v([0, 1, 0, 0])]);

    expect(Array.from(store.vectors("scopeA", ["shared"]).get("shared")!)).toEqual([1, 0, 0, 0]);
    expect(Array.from(store.vectors("scopeB", ["shared"]).get("shared")!)).toEqual([0, 1, 0, 0]);

    const hitsB = store.knn("scopeB", v([1, 0, 0, 0]), 1);
    expect(hitsB).toHaveLength(1);
    expect(hitsB[0]!.ref).toBe("B");
    expect(hitsB[0]!.similarity).toBeCloseTo(0, 6);

    store.delete("scopeA", "idA", noop);
    expect(store.vectors("scopeA", ["shared"]).size).toBe(0);
    expect(store.vectors("scopeB", ["shared"]).size).toBe(1);
    expect(store.knn("scopeB", v([0, 1, 0, 0]), 1)[0]!.ref).toBe("B");
    store.close();
  });

  it("重启持久化与同库多句柄更新竞态", () => {
    const path = tmpDb();
    const first = createIndexStore({ path, namespace: "m@4", dim: 4 });
    commit(first, "s", "id", [segment({ text: "v1", hash: "h1" })], [v([1, 0, 0, 0])]);
    first.close();

    const second = createIndexStore({ path, namespace: "m@4", dim: 4 });
    const third = createIndexStore({ path, namespace: "m@4", dim: 4 });
    expect(second.knn("s", v([1, 0, 0, 0]), 5).map((hit) => hit.text)).toEqual(["v1"]);
    expect(second.stale("s")).toEqual([]);

    const gen2 = second.reserve("s", "id", noop);
    expect(third.replace("s", "id", gen2 - 1, [segment({ text: "stale", hash: "hx" })], [v([0, 0, 1, 0])], noop)).toBe(false);
    expect(third.knn("s", v([1, 0, 0, 0]), 5).map((hit) => hit.text)).toEqual(["v1"]);

    expect(second.replace("s", "id", gen2, [segment({ text: "v2", hash: "h2" })], [v([0, 1, 0, 0])], noop)).toBe(true);
    expect(third.knn("s", v([0, 1, 0, 0]), 5).map((hit) => hit.text)).toEqual(["v2"]);
    expect(third.vectors("s", ["h1"]).size).toBe(0);
    second.close();
    third.close();
  });

  it("同库多句柄删除与 stale 重建竞态：迟到重建不能复活已删除内容", () => {
    const path = tmpDb();
    const oldStore = createIndexStore({ path, namespace: "old@4", dim: 4 });
    commit(oldStore, "s", "id", [segment({ text: "old", hash: "h1" })], [v([1, 0, 0, 0])]);

    const staleStore = createIndexStore({ path, namespace: "new@4", dim: 4 });
    const deleter = createIndexStore({ path, namespace: "new@4", dim: 4 });
    const snapshot = staleStore.stale("s")[0]!;
    deleter.delete("s", "id", noop);

    expect(
      staleStore.replace("s", "id", snapshot.generation, snapshot.segments, [v([0, 1, 0, 0])], noop),
    ).toBe(false);
    expect(staleStore.knn("s", v([0, 1, 0, 0]), 5)).toEqual([]);
    expect(staleStore.stale("s")).toEqual([]);
    expect(oldStore.vectors("s", ["h1"]).size).toBe(0);
    expect(staleStore.reserve("s", "id", noop)).toBe(3);
    oldStore.close();
    staleStore.close();
    deleter.close();
  });

  it("共享内容指纹跨身份复用，删除一个身份不误删另一个身份的向量", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 });
    const vec = v([1, 0, 0, 0]);
    commit(store, "s", "id1", [segment({ ref: "r1", key: "id1", text: "same", hash: "h1" })], [vec]);
    commit(store, "s", "id2", [segment({ ref: "r2", key: "id2", text: "same", hash: "h1" })], [vec]);
    expect(store.knn("s", vec, 10)).toHaveLength(2);

    store.delete("s", "id1", noop);
    expect(store.vectors("s", ["h1"]).size).toBe(1);
    const hits = store.knn("s", vec, 10);
    expect(hits.map((hit) => hit.ref)).toEqual(["r2"]);
    store.close();
  });

  it("模型切换不混用向量，stale 可按原文逐个重建并移除旧模型向量", () => {
    const path = tmpDb();
    const oldStore = createIndexStore({ path, namespace: "old@4", dim: 4 });
    commit(oldStore, "s", "id1", [segment({ ref: "r1", key: "id1", text: "one", hash: "h1", range: [0, 2] })], [v([1, 0, 0, 0])]);
    commit(oldStore, "s", "id2", [segment({ ref: "r2", key: "id2", text: "two", hash: "h2", range: [5, 6] })], [v([0, 0, 1, 0])]);

    const newStore = createIndexStore({ path, namespace: "new@4", dim: 4 });
    expect(newStore.vectors("s", ["h1", "h2"]).size).toBe(0);
    expect(newStore.knn("s", v([1, 0, 0, 0]), 5)).toEqual([]);
    const stale = newStore.stale("s");
    expect(stale.map((entry) => entry.identity)).toEqual(["id1", "id2"]);
    expect(stale[0]!.generation).toBe(1);
    expect(stale[0]!.segments).toEqual([
      segment({ ref: "r1", key: "id1", text: "one", hash: "h1", range: [0, 2] }),
    ]);

    const first = stale[0]!;
    expect(
      newStore.replace("s", first.identity, first.generation, first.segments, [v([0, 1, 0, 0])], noop),
    ).toBe(true);
    expect(oldStore.vectors("s", ["h1"]).size).toBe(0);
    expect(oldStore.vectors("s", ["h2"]).size).toBe(1);
    expect(newStore.knn("s", v([0, 1, 0, 0]), 1).map((hit) => hit.text)).toEqual(["one"]);
    expect(newStore.stale("s").map((entry) => entry.identity)).toEqual(["id2"]);

    const second = newStore.stale("s")[0]!;
    expect(
      newStore.replace("s", second.identity, second.generation, second.segments, [v([0, 1, 0, 0])], noop),
    ).toBe(true);
    expect(newStore.stale("s")).toEqual([]);
    expect(oldStore.vectors("s", ["h1", "h2"]).size).toBe(0);
    expect(oldStore.knn("s", v([1, 0, 0, 0]), 5)).toEqual([]);
    oldStore.close();
    newStore.close();
  });

  it("维度切换隔离旧向量，维度非法的替换失败不改变旧版本", () => {
    const path = tmpDb();
    const dim4 = createIndexStore({ path, namespace: "m", dim: 4 });
    commit(dim4, "s", "id", [segment({ text: "four", hash: "h4" })], [v([1, 0, 0, 0])]);

    const dim8 = createIndexStore({ path, namespace: "m", dim: 8 });
    expect(dim8.vectors("s", ["h4"]).size).toBe(0);
    expect(dim8.knn("s", normalize(Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0])), 5)).toEqual([]);
    const stale = dim8.stale("s");
    expect(stale).toHaveLength(1);

    const snapshot = stale[0]!;
    expect(() =>
      dim8.replace("s", snapshot.identity, snapshot.generation, snapshot.segments, [v([1, 0, 0, 0])], noop),
    ).toThrow(/维度/);
    expect(dim8.stale("s")).toHaveLength(1);

    const vec8 = normalize(Float32Array.from([0, 1, 0, 0, 0, 0, 0, 0]));
    expect(
      dim8.replace("s", snapshot.identity, snapshot.generation, snapshot.segments, [vec8], noop),
    ).toBe(true);
    expect(dim4.vectors("s", ["h4"]).size).toBe(0);
    expect(dim8.knn("s", vec8, 5).map((hit) => hit.text)).toEqual(["four"]);
    expect(dim8.stale("s")).toEqual([]);
    dim4.close();
    dim8.close();
  });

  it("stale 重建不覆盖在途新写或已提交新版，原地重建后新写仍可成功", () => {
    const path = tmpDb();
    const oldStore = createIndexStore({ path, namespace: "old@4", dim: 4 });
    commit(oldStore, "s", "inflight", [segment({ ref: "a", text: "old-a", hash: "ha" })], [v([1, 0, 0, 0])]);
    commit(oldStore, "s", "committed", [segment({ ref: "b", text: "old-b", hash: "hb" })], [v([1, 0, 0, 0])]);
    commit(oldStore, "s", "rebuilt", [segment({ ref: "c", text: "old-c", hash: "hc" })], [v([1, 0, 0, 0])]);

    const newStore = createIndexStore({ path, namespace: "new@4", dim: 4 });
    const snapshots = new Map(newStore.stale("s").map((entry) => [entry.identity, entry]));

    const snapA = snapshots.get("inflight")!;
    const newGen = newStore.reserve("s", "inflight", noop);
    expect(
      newStore.replace("s", "inflight", snapA.generation, snapA.segments, [v([0, 1, 0, 0])], noop),
    ).toBe(false);
    expect(
      newStore.replace(
        "s",
        "inflight",
        newGen,
        [segment({ ref: "a", text: "new-a", hash: "ha2" })],
        [v([0, 1, 0, 0])],
        noop,
      ),
    ).toBe(true);
    expect(newStore.knn("s", v([0, 1, 0, 0]), 5).map((hit) => hit.text)).toEqual(["new-a"]);

    const snapB = snapshots.get("committed")!;
    commit(newStore, "s", "committed", [segment({ ref: "b", text: "new-b", hash: "hb2" })], [v([0, 1, 0, 0])]);
    expect(
      newStore.replace("s", "committed", snapB.generation, snapB.segments, [v([0, 0, 1, 0])], noop),
    ).toBe(false);
    expect(newStore.knn("s", v([0, 1, 0, 0]), 5).map((hit) => hit.text)).toContain("new-b");

    const snapC = snapshots.get("rebuilt")!;
    expect(
      newStore.replace("s", "rebuilt", snapC.generation, snapC.segments, [v([0, 0, 1, 0])], noop),
    ).toBe(true);
    expect(newStore.reserve("s", "rebuilt", noop)).toBe(2);
    expect(
      newStore.replace(
        "s",
        "rebuilt",
        2,
        [segment({ ref: "c", text: "new-c", hash: "hc2" })],
        [v([0, 0, 1, 0])],
        noop,
      ),
    ).toBe(true);
    expect(newStore.knn("s", v([0, 0, 1, 0]), 5).map((hit) => hit.text)).toContain("new-c");
    expect(newStore.knn("s", v([0, 0, 1, 0]), 5).map((hit) => hit.text)).not.toContain("old-c");
    oldStore.close();
    newStore.close();
  });

  it("reserve 后新写失败/取消时 stale 旧代次仍可 rebuild，不改正文与代次", () => {
    const path = tmpDb();
    const oldStore = createIndexStore({ path, namespace: "old@4", dim: 4 });
    const oldSegment = segment({ ref: "r", key: "id", version: "v1", text: "old", hash: "h1", range: [1, 2] });
    commit(oldStore, "s", "id", [oldSegment], [v([1, 0, 0, 0])]);

    const newStore = createIndexStore({ path, namespace: "new@4", dim: 4 });
    const failedGen = newStore.reserve("s", "id", noop);
    expect(failedGen).toBe(2);
    const stale = newStore.stale("s");
    expect(stale).toHaveLength(1);
    const snapshot = stale[0]!;
    expect(snapshot.generation).toBe(1);
    expect(snapshot.segments).toEqual([oldSegment]);

    expect(
      newStore.rebuild("s", "id", snapshot.generation, [segment({ hash: "other" })], [v([0, 1, 0, 0])], noop),
    ).toBe(false);
    expect(() =>
      newStore.rebuild("s", "id", snapshot.generation, snapshot.segments, [v([0, 1, 0, 0])], () => {
        throw new Error("rebuild-cancel");
      }),
    ).toThrow("rebuild-cancel");
    expect(newStore.vectors("s", ["h1"]).size).toBe(0);
    expect(newStore.stale("s")).toHaveLength(1);

    const altered = [{ ...snapshot.segments[0]!, text: "must-not-replace" }];
    expect(newStore.rebuild("s", "id", snapshot.generation, altered, [v([0, 1, 0, 0])], noop)).toBe(true);
    const hits = newStore.knn("s", v([0, 1, 0, 0]), 5);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.text).toBe("old");
    expect(hits[0]!.range).toEqual([1, 2]);
    expect(hits[0]!.similarity).toBeCloseTo(1, 6);
    expect(newStore.stale("s")).toEqual([]);
    expect(oldStore.vectors("s", ["h1"]).size).toBe(0);

    expect(newStore.reserve("s", "id", noop)).toBe(3);
    expect(newStore.replace("s", "id", 1, snapshot.segments, [v([1, 0, 0, 0])], noop)).toBe(false);
    expect(
      newStore.replace(
        "s",
        "id",
        3,
        [segment({ ref: "r", key: "id", version: "v2", text: "new", hash: "h2" })],
        [v([0, 0, 1, 0])],
        noop,
      ),
    ).toBe(true);
    expect(newStore.knn("s", v([0, 0, 1, 0]), 5).map((hit) => hit.text)).toEqual(["new"]);
    oldStore.close();
    newStore.close();
  });

  it("新写在途时 rebuild 旧版本可用且后续新写覆盖，提交后拒绝旧 rebuild", () => {
    const path = tmpDb();
    const oldStore = createIndexStore({ path, namespace: "old@4", dim: 4 });
    commit(oldStore, "s", "id", [segment({ text: "old", hash: "h1" })], [v([1, 0, 0, 0])]);

    const newStore = createIndexStore({ path, namespace: "new@4", dim: 4 });
    const snapshot = newStore.stale("s")[0]!;
    const inFlightGen = newStore.reserve("s", "id", noop);
    expect(inFlightGen).toBe(2);
    expect(newStore.stale("s")[0]!.generation).toBe(1);

    expect(newStore.rebuild("s", "id", snapshot.generation, snapshot.segments, [v([0, 1, 0, 0])], noop)).toBe(true);
    expect(newStore.knn("s", v([0, 1, 0, 0]), 5).map((hit) => hit.text)).toEqual(["old"]);

    expect(
      newStore.replace(
        "s",
        "id",
        inFlightGen,
        [segment({ text: "new", hash: "h2" })],
        [v([0, 0, 1, 0])],
        noop,
      ),
    ).toBe(true);
    expect(newStore.knn("s", v([0, 0, 1, 0]), 5).map((hit) => hit.text)).toEqual(["new"]);
    expect(newStore.stale("s")).toEqual([]);
    expect(newStore.rebuild("s", "id", snapshot.generation, snapshot.segments, [v([0, 1, 0, 0])], noop)).toBe(false);
    expect(newStore.knn("s", v([0, 0, 1, 0]), 5).map((hit) => hit.text)).toEqual(["new"]);
    oldStore.close();
    newStore.close();
  });

  it("删除与替换新版本后拒绝旧 rebuild", () => {
    const path = tmpDb();
    const oldStore = createIndexStore({ path, namespace: "old@4", dim: 4 });
    commit(oldStore, "s", "gone", [segment({ ref: "gone", key: "gone", text: "gone", hash: "hg" })], [v([1, 0, 0, 0])]);
    commit(oldStore, "s", "updated", [segment({ ref: "up", key: "updated", text: "v1", hash: "hu1" })], [v([1, 0, 0, 0])]);

    const newStore = createIndexStore({ path, namespace: "new@4", dim: 4 });
    const snapshots = new Map(newStore.stale("s").map((entry) => [entry.identity, entry]));

    const goneSnap = snapshots.get("gone")!;
    newStore.delete("s", "gone", noop);
    expect(newStore.rebuild("s", "gone", goneSnap.generation, goneSnap.segments, [v([0, 1, 0, 0])], noop)).toBe(false);
    expect(newStore.knn("s", v([0, 1, 0, 0]), 5)).toEqual([]);
    expect(newStore.stale("s")).toEqual([snapshots.get("updated")!]);

    const updatedSnap = snapshots.get("updated")!;
    commit(newStore, "s", "updated", [segment({ ref: "up", key: "updated", text: "v2", hash: "hu2" })], [v([0, 1, 0, 0])]);
    expect(
      newStore.rebuild("s", "updated", updatedSnap.generation, updatedSnap.segments, [v([0, 0, 1, 0])], noop),
    ).toBe(false);
    expect(newStore.knn("s", v([0, 1, 0, 0]), 5).map((hit) => hit.text)).toEqual(["v2"]);
    expect(newStore.stale("s")).toEqual([]);
    oldStore.close();
    newStore.close();
  });

  it("实际 vec0 向量表/行丢失后 stale 只返回缺向量对象并可 rebuild 恢复", () => {
    const path = tmpDb();
    const store = createIndexStore({ path, namespace: "m@4", dim: 4 });
    commit(store, "s", "id1", [segment({ ref: "r1", key: "id1", text: "one", hash: "h1" })], [v([1, 0, 0, 0])]);
    commit(store, "s", "id2", [segment({ ref: "r2", key: "id2", text: "two", hash: "h2" })], [v([0, 1, 0, 0])]);
    commit(store, "s", "id3", [segment({ ref: "r3", key: "id3", text: "three", hash: "h3" })], [v([0, 0, 1, 0])]);

    const table = vecTableName(path);
    const raw = openRaw(path);
    raw.prepare(`DELETE FROM ${table} WHERE content_hash = ?`).run("h2");
    raw.close();

    const staleOne = store.stale("s");
    expect(staleOne.map((entry) => entry.identity)).toEqual(["id2"]);
    expect(staleOne[0]!.generation).toBe(1);
    expect(
      store.rebuild("s", "id2", staleOne[0]!.generation, staleOne[0]!.segments, [v([0, 1, 0, 0])], noop),
    ).toBe(true);
    expect(store.stale("s")).toEqual([]);
    expect(store.knn("s", v([0, 1, 0, 0]), 1).map((hit) => hit.text)).toEqual(["two"]);

    const rawDrop = openRaw(path);
    rawDrop.exec(`DROP TABLE ${table}`);
    rawDrop.close();

    const staleAll = store.stale("s");
    expect(staleAll.map((entry) => entry.identity)).toEqual(["id1", "id2", "id3"]);
    const vectors: Record<string, Float32Array> = {
      id1: v([1, 0, 0, 0]),
      id2: v([0, 1, 0, 0]),
      id3: v([0, 0, 1, 0]),
    };
    for (const entry of staleAll) {
      expect(
        store.rebuild("s", entry.identity, entry.generation, entry.segments, [vectors[entry.identity]!], noop),
      ).toBe(true);
    }
    expect(store.stale("s")).toEqual([]);
    expect(store.knn("s", v([0, 0, 1, 0]), 1).map((hit) => hit.text)).toEqual(["three"]);
    store.close();
  });

  it("reserve/replace/delete 的 guard 失败回滚，delete 推进代次阻止迟到写入复活", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 });
    expect(() =>
      store.reserve("s", "id", () => {
        throw new Error("reserve-cancel");
      }),
    ).toThrow("reserve-cancel");
    const gen1 = store.reserve("s", "id", noop);
    expect(gen1).toBe(1);
    expect(
      store.replace("s", "id", gen1, [segment({ text: "old", hash: "h1" })], [v([1, 0, 0, 0])], noop),
    ).toBe(true);

    const gen2 = store.reserve("s", "id", noop);
    expect(gen2).toBe(2);
    expect(() =>
      store.replace("s", "id", gen2, [segment({ text: "new", hash: "h2" })], [v([0, 1, 0, 0])], () => {
        throw new Error("replace-cancel");
      }),
    ).toThrow("replace-cancel");
    expect(store.knn("s", v([1, 0, 0, 0]), 5).map((hit) => hit.text)).toEqual(["old"]);
    expect(store.vectors("s", ["h2"]).size).toBe(0);
    expect(store.vectors("s", ["h1"]).size).toBe(1);
    expect(
      store.replace("s", "id", gen2, [segment({ text: "new", hash: "h2" })], [v([0, 1, 0, 0])], noop),
    ).toBe(true);

    expect(() =>
      store.delete("s", "id", () => {
        throw new Error("delete-cancel");
      }),
    ).toThrow("delete-cancel");
    expect(store.knn("s", v([0, 1, 0, 0]), 5).map((hit) => hit.text)).toEqual(["new"]);
    const gen3 = store.reserve("s", "id", noop);
    expect(gen3).toBe(3);
    store.delete("s", "id", noop);
    expect(
      store.replace("s", "id", gen3, [segment({ text: "late", hash: "h3" })], [v([0, 0, 1, 0])], noop),
    ).toBe(false);
    expect(
      store.replace("s", "id", gen2, [segment({ text: "stale", hash: "h4" })], [v([0, 0, 1, 0])], noop),
    ).toBe(false);
    expect(store.knn("s", v([0, 1, 0, 0]), 5)).toEqual([]);
    expect(store.vectors("s", ["h2", "h3", "h4"]).size).toBe(0);
    expect(store.stale("s")).toEqual([]);

    const gen4 = store.reserve("s", "id", noop);
    expect(
      store.replace("s", "id", gen4, [segment({ text: "again", hash: "h5" })], [v([0, 0, 1, 0])], noop),
    ).toBe(true);
    expect(store.knn("s", v([0, 0, 1, 0]), 5).map((hit) => hit.text)).toEqual(["again"]);
    store.close();
  });

  it("KNN limit 边界：非正数返回空、超过上限截断到 1000", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 });
    const segments: IndexSegment[] = [];
    for (let i = 0; i < 1005; i++) {
      segments.push(segment({ ref: `r${i}`, key: "many", version: "v", text: `t${i}`, hash: `h${i}`, range: [i, i] }));
    }
    const vec = v([1, 0, 0, 0]);
    commit(store, "s", "many", segments, segments.map(() => vec));

    expect(store.knn("s", vec, 0)).toEqual([]);
    expect(store.knn("s", vec, -3)).toEqual([]);
    expect(store.knn("s", vec, Number.NaN)).toEqual([]);
    expect(store.knn("s", vec, 1)).toHaveLength(1);
    expect(store.knn("s", vec, 5000)).toHaveLength(1000);
    expect(() => store.knn("s", v([1, 0, 0]), 1)).toThrow(/维度/);
    store.close();
  });

  it("大批量不同哈希 dim8 的 KNN 在覆盖与删除后仍正确命中", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@8", dim: 8 });
    const query = v([1, 0, 0, 0, 0, 0, 0, 0]);
    const similar = v([1, 1, 0, 0, 0, 0, 0, 0]);
    const orthogonal = v([0, 1, 0, 0, 0, 0, 0, 0]);
    const segments: IndexSegment[] = [];
    const vectors: Float32Array[] = [];
    for (let i = 0; i < 256; i += 1) {
      segments.push(
        segment({ ref: `r${i}`, key: "many", text: `t${i}`, hash: `h${i}`, range: [i, i] }),
      );
      vectors.push(i % 2 === 0 ? similar : orthogonal);
    }
    commit(store, "bulk", "many", segments, vectors);
    commit(
      store,
      "bulk",
      "a-hot",
      [segment({ ref: "hot", key: "a-hot", text: "旧热点", hash: "hot-old" })],
      [orthogonal],
    );

    expect(store.knn("bulk", query, 5000)).toHaveLength(257);

    commit(
      store,
      "bulk",
      "a-hot",
      [segment({ ref: "hot", key: "a-hot", text: "新热点", hash: "hot-new", range: [9, 9] })],
      [query],
    );
    expect(store.vectors("bulk", ["hot-old"]).size).toBe(0);
    expect(store.vectors("bulk", ["hot-new"]).size).toBe(1);
    const hot = store.knn("bulk", query, 2);
    expect(hot).toHaveLength(2);
    expect(hot[0]).toMatchObject({ ref: "hot", text: "新热点", range: [9, 9] });
    expect(hot[0]!.similarity).toBeCloseTo(1, 6);
    expect(hot.some((hit) => hit.text === "旧热点")).toBe(false);

    store.delete("bulk", "many", noop);
    const remaining = store.knn("bulk", query, 10);
    expect(remaining.map((hit) => hit.ref)).toEqual(["hot"]);
    store.close();
  });

  it("KNN 在 SQLite 端关联并限制重复正文，按相似度及扁平稳定顺序取行", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 });
    const vec = v([1, 0, 0, 0]);
    const duplicateCount = 10_000;
    const duplicates: IndexSegment[] = [];
    for (let index = 0; index < duplicateCount; index += 1) {
      duplicates.push(
        segment({
          ref: `r-dup-${index}`,
          key: "dup",
          version: "v1",
          text: "重复正文",
          hash: "dup-hash",
          range: [index, index],
        }),
      );
    }
    commit(store, "s", "dup", duplicates, duplicates.map(() => vec));
    commit(store, "s", "tie-b", [segment({ ref: "tb", key: "tie-b", text: "tb", hash: "tb" })], [v([0, 1, 0, 0])]);
    commit(store, "s", "tie-a", [segment({ ref: "ta", key: "tie-a", text: "ta", hash: "ta" })], [v([0, 1, 0, 0])]);

    const one = store.knn("s", vec, 1);
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ ref: "r-dup-0", key: "dup", range: [0, 0] });
    expect(one[0]!.similarity).toBeCloseTo(1, 6);

    const three = store.knn("s", vec, 3);
    expect(three.map((hit) => hit.range)).toEqual([[0, 0], [1, 1], [2, 2]]);
    expect(three.every((hit) => hit.similarity > 0.999)).toBe(true);

    const maxed = store.knn("s", vec, 5000);
    expect(maxed).toHaveLength(1000);
    expect(maxed[999]!.range).toEqual([999, 999]);

    const tied = store.knn("s", v([0, 1, 0, 0]), 2);
    expect(tied.map((hit) => hit.key)).toEqual(["tie-a", "tie-b"]);
    store.close();
  });

  it("close 幂等", () => {
    const store = createIndexStore({ path: tmpDb(), namespace: "m@4", dim: 4 });
    store.close();
    store.close();
  });

  it("元数据或物理向量缺失经计数抵消也不漏检，重建恢复", () => {
    const path = tmpDb();
    const store = createIndexStore({ path, namespace: "m@4", dim: 4 });
    commit(store, "s", "id1", [segment({ ref: "r1", key: "id1", text: "one", hash: "h1" })], [v([1, 0, 0, 0])]);
    commit(store, "s", "id2", [segment({ ref: "r2", key: "id2", text: "two", hash: "h2" })], [v([0, 1, 0, 0])]);

    const raw = openRaw(path);
    raw
      .prepare("DELETE FROM index_vectors WHERE scope = ? AND content_hash = ? AND namespace = ? AND dim = ?")
      .run("s", "h2", "m@4", 4);
    raw.close();
    expect(store.stale("s").map((entry) => entry.identity)).toEqual(["id2"]);
    const snapTwo = store.stale("s")[0]!;
    expect(store.rebuild("s", "id2", snapTwo.generation, snapTwo.segments, [v([0, 1, 0, 0])], noop)).toBe(true);
    expect(store.stale("s")).toEqual([]);

    const table = vecTableName(path);
    const rawPhysical = openRaw(path);
    rawPhysical.prepare(`DELETE FROM ${table} WHERE content_hash = ?`).run("h1");
    rawPhysical
      .prepare(`INSERT INTO ${table}(content_hash, embedding) VALUES(?, ?)`)
      .run("stray", new Uint8Array(v([0, 0, 1, 0]).buffer));
    rawPhysical.close();
    expect(store.stale("s").map((entry) => entry.identity)).toEqual(["id1"]);
    const snapOne = store.stale("s")[0]!;
    expect(store.rebuild("s", "id1", snapOne.generation, snapOne.segments, [v([1, 0, 0, 0])], noop)).toBe(true);
    expect(store.stale("s")).toEqual([]);
    expect(store.knn("s", v([1, 0, 0, 0]), 1).map((hit) => hit.text)).toEqual(["one"]);
    store.close();
  });

  it("重建保留同内容不同位置，旧模型重建不删除新模型向量", () => {
    const path = tmpDb();
    const oldStore = createIndexStore({ path, namespace: "old@4", dim: 4 });
    const first = segment({ ref: "r1", key: "id1", version: "v1", text: "same", hash: "shared", range: [0, 0] });
    const second = segment({ ref: "r1", key: "id1", version: "v1", text: "same", hash: "shared", range: [3, 3] });
    const vecOld = v([1, 0, 0, 0]);
    commit(oldStore, "s", "id1", [first, second], [vecOld, vecOld]);

    const oldTable = vecTableName(path);
    const raw = openRaw(path);
    raw.prepare(`DELETE FROM ${oldTable} WHERE content_hash = ?`).run("shared");
    raw.close();

    const newStore = createIndexStore({ path, namespace: "new@4", dim: 4 });
    const newSnap = newStore.stale("s")[0]!;
    expect(newSnap.segments.map((item) => item.range)).toEqual([[0, 0], [3, 3]]);
    const vecNew = v([0, 1, 0, 0]);
    expect(newStore.rebuild("s", "id1", newSnap.generation, newSnap.segments, [vecNew, vecNew], noop)).toBe(true);
    expect(Array.from(newStore.vectors("s", ["shared"]).get("shared")!)).toEqual([0, 1, 0, 0]);
    expect(oldStore.vectors("s", ["shared"]).size).toBe(0);

    const oldSnap = oldStore.stale("s")[0]!;
    expect(oldSnap.segments.map((item) => item.range)).toEqual([[0, 0], [3, 3]]);
    expect(oldStore.rebuild("s", "id1", oldSnap.generation, oldSnap.segments, [vecOld, vecOld], noop)).toBe(true);
    expect(Array.from(newStore.vectors("s", ["shared"]).get("shared")!)).toEqual([0, 1, 0, 0]);
    expect(newStore.knn("s", vecNew, 10).map((hit) => hit.range)).toEqual([[0, 0], [3, 3]]);
    const oldHits = oldStore.knn("s", vecOld, 10);
    expect(oldHits.map((hit) => hit.range)).toEqual([[0, 0], [3, 3]]);
    expect(oldHits[0]!.similarity).toBeCloseTo(1, 6);
    const rawShape = openRaw(path);
    const stored = rawShape
      .prepare(`SELECT typeof(embedding) AS kind, length(embedding) AS bytes FROM ${oldTable} WHERE content_hash = ?`)
      .get("shared") as { kind: string; bytes: number };
    rawShape.close();
    expect(stored.kind).toBe("blob");
    expect(stored.bytes).toBe(16);
    oldStore.close();
    newStore.close();

    const reopened = createIndexStore({ path, namespace: "new@4", dim: 4 });
    expect(reopened.knn("s", vecNew, 10).map((hit) => hit.range)).toEqual([[0, 0], [3, 3]]);
    reopened.close();
  });
});
