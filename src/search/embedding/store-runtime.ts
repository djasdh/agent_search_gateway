import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const requireFromHere = createRequire(import.meta.url);

type SqliteModule = typeof import("node:sqlite");
type VecModule = { getLoadablePath?: () => string };

/** 持久化索引的表结构；仅使用普通 SQLite 表，向量表按作用域与模型惰性创建。 */
export const INDEX_SCHEMA = `
CREATE TABLE IF NOT EXISTS index_state(
  scope TEXT NOT NULL,
  identity TEXT NOT NULL,
  generation INTEGER NOT NULL,
  committed_generation INTEGER NOT NULL,
  PRIMARY KEY(scope, identity)
);
CREATE TABLE IF NOT EXISTS index_segments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  identity TEXT NOT NULL,
  ref TEXT NOT NULL,
  segment_key TEXT,
  version TEXT,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  text TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  ordinal INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS index_segments_identity_idx
  ON index_segments(scope, identity, content_hash);
CREATE INDEX IF NOT EXISTS index_segments_hash_idx
  ON index_segments(scope, content_hash, identity);
CREATE TABLE IF NOT EXISTS index_vectors(
  scope TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  namespace TEXT NOT NULL,
  dim INTEGER NOT NULL,
  PRIMARY KEY(scope, content_hash, namespace, dim)
);
CREATE INDEX IF NOT EXISTS index_vectors_hash_idx
  ON index_vectors(scope, content_hash);
CREATE INDEX IF NOT EXISTS index_vectors_model_idx
  ON index_vectors(scope, namespace, dim);
`;

/** 按需解析 sqlite-vec 原生扩展路径；包缺失或平台不支持时返回 undefined。 */
function vecExtensionPath(): string | undefined {
  try {
    const mod = requireFromHere("sqlite-vec") as VecModule;
    const path = mod.getLoadablePath?.();
    if (typeof path !== "string" || !existsSync(path)) return undefined;
    return path;
  } catch {
    return undefined;
  }
}

function resolveSqliteModule(): SqliteModule {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as SqliteModule | undefined;
  if (!sqlite || typeof sqlite.DatabaseSync !== "function") {
    throw new Error("向量索引不可用：当前 Node 运行时缺少内置 node:sqlite");
  }
  return sqlite;
}

function ensureParentDirectory(path: string): void {
  const dir = dirname(path);
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
}

function openWithExtension(sqlite: SqliteModule, path: string, extension: string): DatabaseSync {
  const db = new sqlite.DatabaseSync(path, { allowExtension: true });
  try {
    // 有界等待 25ms：共享库轻度并发时等待短事务释放，避免长时间阻塞同步主线程。
    db.exec("PRAGMA busy_timeout = 25");
    db.enableLoadExtension(true);
    db.loadExtension(extension);
    db.enableLoadExtension(false);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // 保留初始化错误
    }
    throw err;
  }
}

/** 按需打开 SQLite 并加载 sqlite-vec；任一原生依赖不可用时抛出中文错误。 */
export function openIndexDatabase(path: string): DatabaseSync {
  const sqlite = resolveSqliteModule();
  const extension = vecExtensionPath();
  if (!extension) {
    throw new Error("向量索引不可用：缺少 sqlite-vec 原生扩展");
  }
  ensureParentDirectory(path);
  return openWithExtension(sqlite, path, extension);
}

/** 生成作用域/模型/维度专属的 vec0 表名，避免作用域过滤发生在 top-k 之后。 */
export function vectorTableName(namespace: string, dim: number, scope: string): string {
  const digest = createHash("sha1").update(`${namespace}\0${dim}\0${scope}`).digest("hex");
  return `idx_vec_${digest.slice(0, 32)}`;
}

/** 判断 vec0 表是否已创建。 */
export function vectorTableExists(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = ? AND name = ?").get("table", table);
  return row !== undefined;
}

/** 惰性创建当前作用域/模型/维度的 vec0 表。 */
export function ensureVectorTable(db: DatabaseSync, table: string, dim: number): void {
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(
       content_hash TEXT PRIMARY KEY,
       embedding FLOAT[${dim}] distance_metric=cosine
     )`,
  );
}

function runStatements<T>(db: DatabaseSync, begin: string, fn: () => T): T {
  db.exec(begin);
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // 保留原始错误
    }
    throw err;
  }
}

/** 同步写事务；失败时回滚并保留原始错误。 */
export function runTx<T>(db: DatabaseSync, fn: () => T): T {
  return runStatements(db, "BEGIN IMMEDIATE", fn);
}

/** 同步读事务；为跨语句读取提供一致快照。 */
export function runRead<T>(db: DatabaseSync, fn: () => T): T {
  return runStatements(db, "BEGIN", fn);
}
