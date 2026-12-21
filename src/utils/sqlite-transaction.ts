import type { DatabaseSync } from "node:sqlite";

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
