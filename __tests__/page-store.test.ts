import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createSearchPageStore } from "../src/search/page-store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const TTL_MS = 7 * DAY_MS;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const STORE_URL = new URL("../src/search/page-store.ts", import.meta.url).href;
const sqliteAvailable =
  typeof process.getBuiltinModule?.("node:sqlite")?.DatabaseSync === "function";

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "asg-page-store-"));
  roots.push(root);
  return root;
}

function rawCounts(root: string): { sets: number; pages: number } {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite")!;
  const db = new DatabaseSync(join(root, "data", "search-results.sqlite"));
  try {
    const sets = (db.prepare("SELECT COUNT(*) AS n FROM search_page_sets").get() as { n: number }).n;
    const pages = (db.prepare("SELECT COUNT(*) AS n FROM search_pages").get() as { n: number }).n;
    return { sets, pages };
  } finally {
    db.close();
  }
}

function runWorker(script: string, root: string, tag: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", script], {
      cwd: REPO_ROOT,
      env: { ...process.env, ASG_PAGE_ROOT: root, ASG_PAGE_TAG: tag },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`worker exited ${String(code)}: ${stderr}`));
    });
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!sqliteAvailable)("SearchPageStore 搜索结果分页存储", () => {
  it("懒打开：工厂与关闭不建库，非法保存不建库，首次保存写入约定路径", () => {
    const root = tempRoot();
    const dbPath = join(root, "data", "search-results.sqlite");
    const store = createSearchPageStore(root);
    store.close();
    store.close();
    expect(existsSync(join(root, "data"))).toBe(false);

    const lazy = createSearchPageStore(root);
    expect(() => lazy.save([])).toThrow(RangeError);
    expect(() => lazy.save(["ok", 123 as unknown as string])).toThrow(TypeError);
    expect(existsSync(join(root, "data"))).toBe(false);

    const pages = ["第一页 site:example.com", "第二页 全文", "第三页 结束"];
    const id = lazy.save(pages);
    expect(existsSync(dbPath)).toBe(true);
    expect(pages.map((_, index) => lazy.read(id, index + 1))).toEqual(pages);
    lazy.close();
  });

  it("每次保存生成不含内容的随机 UUID，不同搜索结果 ID 互不串页", () => {
    const root = tempRoot();
    const store = createSearchPageStore(root);
    const pages = ["Alpha 关键词第一页", "Alpha 第二页"];
    const first = store.save(pages);
    const second = store.save(pages);
    const other = store.save(["Beta 第一页"]);

    expect(first).toMatch(UUID_RE);
    expect(second).toMatch(UUID_RE);
    expect(other).toMatch(UUID_RE);
    expect(new Set([first, second, other]).size).toBe(3);
    expect(first).not.toContain("关键词");
    expect(first).not.toContain("Alpha");

    expect(store.read(first, 2)).toBe("Alpha 第二页");
    expect(store.read(second, 2)).toBe("Alpha 第二页");
    expect(store.read(other, 1)).toBe("Beta 第一页");
    expect(() => store.read(other, 2)).toThrow(RangeError);
    expect(store.read("missing-id", 1)).toBeUndefined();
    store.close();
  });

  it("页号必须为 1 起始正安全整数，零/负数/小数/非有限值及越界均抛 RangeError", () => {
    const root = tempRoot();
    const store = createSearchPageStore(root);
    const id = store.save(["p1", "p2"]);
    const invalidPages = [0, -1, -999, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];

    for (const page of invalidPages) {
      expect(() => store.read(id, page)).toThrow(RangeError);
    }
    expect(() => store.read(id, 3)).toThrow(RangeError);
    expect(() => store.read(id, 100)).toThrow(RangeError);
    expect(() => store.read("missing-id", 0)).toThrow(RangeError);
    expect(store.read("missing-id", 99)).toBeUndefined();
    expect(store.read(id, 2)).toBe("p2");
    store.close();
  });

  it("原子写入：任一页插入失败时回滚整批，不留下孤立元数据或半页", () => {
    const root = tempRoot();
    const dbPath = join(root, "data", "search-results.sqlite");
    const initial = createSearchPageStore(root);
    const keepId = initial.save(["orig-1", "orig-2"]);
    initial.close();

    const { DatabaseSync } = process.getBuiltinModule("node:sqlite")!;
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TRIGGER abort_second_page BEFORE INSERT ON search_pages
      WHEN NEW.page = 2 BEGIN SELECT RAISE(ABORT, 'boom'); END;
    `);
    raw.close();

    const store = createSearchPageStore(root);
    expect(() => store.save(["new-1", "new-2", "new-3"])).toThrow(/boom/);
    expect(rawCounts(root)).toEqual({ sets: 1, pages: 2 });
    expect(store.read(keepId, 1)).toBe("orig-1");
    expect(store.read(keepId, 2)).toBe("orig-2");
    store.close();
  });

  it("固定 7 天 TTL：过期边界前可读、读取不续期、到点不可读且自动清理", () => {
    const root = tempRoot();
    const t0 = 1_700_000_000_000;
    let now = t0;
    const store = createSearchPageStore(root, () => now);
    const id = store.save(["page-1", "page-2"]);

    now = t0 + TTL_MS - 1;
    expect(store.read(id, 1)).toBe("page-1");
    expect(store.read(id, 2)).toBe("page-2");
    expect(rawCounts(root)).toEqual({ sets: 1, pages: 2 });

    now = t0 + TTL_MS;
    expect(store.read(id, 1)).toBeUndefined();
    expect(store.read(id, 2)).toBeUndefined();
    expect(store.read(id, 999)).toBeUndefined();
    expect(rawCounts(root)).toEqual({ sets: 0, pages: 0 });
    store.close();
  });

  it("自动清理：读取其他有效结果、保存及重启打开时都会清除过期行", () => {
    const root = tempRoot();
    const t0 = 5_000_000;
    let now = t0;
    const store = createSearchPageStore(root, () => now);
    const oldId = store.save(["old-1", "old-2"]);
    now = t0 + 1000;
    const keepId = store.save(["keep-1"]);
    expect(rawCounts(root)).toEqual({ sets: 2, pages: 3 });

    now = t0 + TTL_MS;
    expect(store.read(keepId, 1)).toBe("keep-1");
    expect(rawCounts(root)).toEqual({ sets: 1, pages: 1 });
    expect(store.read(oldId, 1)).toBeUndefined();

    now = t0 + TTL_MS + 500;
    const newestId = store.save(["new-1"]);
    store.close();
    expect(rawCounts(root)).toEqual({ sets: 2, pages: 2 });

    now = t0 + TTL_MS + 1000;
    const restarted = createSearchPageStore(root, () => now);
    expect(restarted.read(newestId, 1)).toBe("new-1");
    expect(restarted.read("missing", 1)).toBeUndefined();
    expect(rawCounts(root)).toEqual({ sets: 1, pages: 1 });
    restarted.close();

    now = t0 + 2 * TTL_MS + 500;
    const secondRestart = createSearchPageStore(root, () => now);
    expect(secondRestart.read("missing", 1)).toBeUndefined();
    expect(rawCounts(root)).toEqual({ sets: 0, pages: 0 });
    secondRestart.close();
  });

  it("重启后持久保留未过期内容，close 幂等且关闭后拒绝读写", () => {
    const root = tempRoot();
    const now = 9_000_000;
    const first = createSearchPageStore(root, () => now);
    const id = first.save(["restart-1", "restart-2"]);
    first.close();
    first.close();
    expect(() => first.read(id, 1)).toThrow(/已关闭/);
    expect(() => first.save(["x"])).toThrow(/已关闭/);

    const second = createSearchPageStore(root, () => now);
    expect(second.read(id, 1)).toBe("restart-1");
    expect(second.read(id, 2)).toBe("restart-2");
    expect(second.read("other", 1)).toBeUndefined();
    second.close();
  });

  it("同进程多实例共享数据库并隔离不同 ID，关闭单实例不影响另一实例", () => {
    const root = tempRoot();
    const a = createSearchPageStore(root);
    const b = createSearchPageStore(root);
    const idA = a.save(["A-1", "A-2"]);
    const idB = b.save(["B-1"]);
    expect(a.read(idB, 1)).toBe("B-1");
    expect(b.read(idA, 2)).toBe("A-2");

    a.close();
    expect(b.read(idA, 1)).toBe("A-1");
    expect(b.read("unknown", 1)).toBeUndefined();
    b.close();
  });

  it("多进程并发写入同一数据库：全部成功、ID 唯一、跨进程可读", async () => {
    const base = tempRoot();
    const root = join(base, "gateway");
    const scriptPath = join(base, "worker.mjs");
    const worker = `
import { createSearchPageStore } from ${JSON.stringify(STORE_URL)};
const store = createSearchPageStore(process.env.ASG_PAGE_ROOT);
const tag = process.env.ASG_PAGE_TAG;
const ids = [];
for (let i = 0; i < 4; i += 1) {
  const pages = [tag + ":" + i + ":1", tag + ":" + i + ":2"];
  const id = store.save(pages);
  if (store.read(id, 1) !== pages[0] || store.read(id, 2) !== pages[1]) {
    throw new Error("worker read mismatch");
  }
  ids.push(id);
}
store.close();
process.stdout.write(JSON.stringify(ids));
`;
    writeFileSync(scriptPath, worker);
    const tags = ["w0", "w1", "w2", "w3"];
    const outputs = await Promise.all(tags.map((tag) => runWorker(scriptPath, root, tag)));
    const allIds = outputs.flatMap((text) => JSON.parse(text) as string[]);
    expect(allIds).toHaveLength(16);
    expect(new Set(allIds).size).toBe(16);

    const store = createSearchPageStore(root);
    const checks = tags.flatMap((tag, workerIndex) => {
      const ids = JSON.parse(outputs[workerIndex]!) as string[];
      return ids.map((id, index) => ({ id, expected: `${tag}:${index}:1` }));
    });
    for (const check of checks) {
      expect(store.read(check.id, 1)).toBe(check.expected);
      expect(store.read(check.id, 2)).toBe(check.expected.replace(/:1$/, ":2"));
    }
    store.close();
  }, 20_000);
});
