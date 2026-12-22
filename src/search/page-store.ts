import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { runTx } from "../utils/sqlite-transaction.js";

/** 搜索结果分页存储：保存一组完整结果页，按 ID 读取指定页；创建后固定 TTL 7 天。 */
export interface SearchPageStore {
  /** 原子写入至少一页完整内容，返回不含用户信息的随机 ID。 */
  save(pages: readonly string[]): string;
  /** 读取 1 起始的指定页；缺失或过期返回 undefined，页号非法或越界抛 RangeError。 */
  read(id: string, page: number): string | undefined;
  /** 关闭底层连接；幂等。 */
  close(): void;
}

type SqliteModule = typeof import("node:sqlite");

interface Statements {
  insertSet: StatementSync;
  insertPage: StatementSync;
  readMeta: StatementSync;
  readPage: StatementSync;
  hasExpired: StatementSync;
  deleteExpired: StatementSync;
}

interface OpenStore {
  db: DatabaseSync;
  stmts: Statements;
}

interface MetaRow {
  page_count: number;
  created_at: number;
}

interface PageRow {
  content: string;
}

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BUSY_TIMEOUT_MS = 5000;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS search_page_sets(
  id TEXT PRIMARY KEY NOT NULL,
  page_count INTEGER NOT NULL CHECK(page_count > 0),
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS search_page_sets_created_idx ON search_page_sets(created_at);
CREATE TABLE IF NOT EXISTS search_pages(
  id TEXT NOT NULL,
  page INTEGER NOT NULL CHECK(page > 0),
  content TEXT NOT NULL,
  PRIMARY KEY(id, page),
  FOREIGN KEY(id) REFERENCES search_page_sets(id) ON DELETE CASCADE
) WITHOUT ROWID;
`;

function validatePages(pages: readonly string[]): void {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new RangeError("至少需要保存一页搜索结果");
  }
  for (const page of pages) {
    if (typeof page !== "string") throw new TypeError("搜索结果页必须为字符串");
  }
}

function assertPageNumber(page: number): void {
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new RangeError(`页码必须为 1 起始的正安全整数：${String(page)}`);
  }
}

function isExpired(createdAt: number, nowMs: number): boolean {
  return createdAt <= nowMs - TTL_MS;
}

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // 保留原始错误
  }
}

function prepareStatements(db: DatabaseSync): Statements {
  return {
    insertSet: db.prepare(
      "INSERT INTO search_page_sets(id, page_count, created_at) VALUES(?, ?, ?)",
    ),
    insertPage: db.prepare(
      "INSERT INTO search_pages(id, page, content) VALUES(?, ?, ?)",
    ),
    readMeta: db.prepare(
      "SELECT page_count, created_at FROM search_page_sets WHERE id = ?",
    ),
    readPage: db.prepare(
      "SELECT content FROM search_pages WHERE id = ? AND page = ?",
    ),
    hasExpired: db.prepare(
      "SELECT 1 AS expired FROM search_page_sets WHERE created_at <= ? LIMIT 1",
    ),
    deleteExpired: db.prepare(
      "DELETE FROM search_page_sets WHERE created_at <= ?",
    ),
  };
}

function cleanupExpired(db: DatabaseSync, stmts: Statements, nowMs: number): void {
  const cutoff = nowMs - TTL_MS;
  if (stmts.hasExpired.get(cutoff) === undefined) return;
  runTx(db, () => {
    stmts.deleteExpired.run(cutoff);
  });
}

function openStore(path: string, now: () => number): OpenStore {
  mkdirSync(dirname(path), { recursive: true });
  const sqlite = process.getBuiltinModule?.("node:sqlite") as SqliteModule | undefined;
  if (!sqlite) throw new Error("分页存储不可用：当前 Node 运行时缺少内置 node:sqlite");
  const db = new sqlite.DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON;`);
    runTx(db, () => db.exec(SCHEMA));
    const stmts = prepareStatements(db);
    cleanupExpired(db, stmts, now());
    return { db, stmts };
  } catch (err) {
    closeQuietly(db);
    throw err;
  }
}

export function createSearchPageStore(
  root: string,
  now: () => number = Date.now,
): SearchPageStore {
  const dbPath = join(root, "data", "search-results.sqlite");
  let store: OpenStore | undefined;
  let closed = false;

  const ensureOpen = (): OpenStore => {
    if (closed) throw new Error("SearchPageStore 已关闭");
    if (!store) store = openStore(dbPath, now);
    return store;
  };

  return {
    save(pages: readonly string[]): string {
      validatePages(pages);
      const open = ensureOpen();
      const id = randomUUID();
      runTx(open.db, () => {
        const createdAt = now();
        open.stmts.deleteExpired.run(createdAt - TTL_MS);
        open.stmts.insertSet.run(id, pages.length, createdAt);
        pages.forEach((content, index) => {
          open.stmts.insertPage.run(id, index + 1, content);
        });
      });
      return id;
    },

    read(id: string, page: number): string | undefined {
      assertPageNumber(page);
      const open = ensureOpen();
      const current = now();
      cleanupExpired(open.db, open.stmts, current);
      const meta = open.stmts.readMeta.get(id) as MetaRow | undefined;
      if (!meta) return undefined;
      if (isExpired(meta.created_at, current)) return undefined;
      if (page > meta.page_count) {
        throw new RangeError(`页码 ${page} 超出范围（共 ${meta.page_count} 页）`);
      }
      const row = open.stmts.readPage.get(id, page) as PageRow | undefined;
      return row?.content;
    },

    close(): void {
      if (closed) return;
      closed = true;
      if (!store) return;
      const db = store.db;
      store = undefined;
      closeQuietly(db);
    },
  };
}
