import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** 插件持久缓存底层（SQLite 同步短事务）。上层负责 key/JSON/TTL 校验、时钟、同键合并与定时清扫。 */
export interface CacheStore {
  /** 读取未过期条目并刷新访问序号；过期条目按未命中处理并惰性删除。 */
  get(scope: string, key: string, now: number): string | undefined;
  /** 写入/更新 JSON 文本；单项超过 maxBytes 时抛错且不改变旧值。guard 在提交前执行，抛错则回滚。 */
  set(scope: string, key: string, json: string, expiresAt: number, now: number, guard?: () => void): void;
  /** 删除指定条目。guard 在提交前执行，抛错则回滚。 */
  delete(scope: string, key: string, guard?: () => void): void;
  /** 清理过期条目并执行容量逐出（适配重启后降低配额）。 */
  gc(now: number): void;
  /** 关闭底层句柄；幂等。 */
  close(): void;
}

export interface CacheStoreOptions {
  /** SQLite 路径，`:memory:` 为内存库。 */
  path: string;
  /** 全库 JSON 文本 UTF-8 字节上限。 */
  maxBytes: number;
  /** 全库条目数上限。 */
  maxEntries: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cache(
  scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
  expires_at INTEGER NOT NULL, last_access_at INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL, access_seq INTEGER NOT NULL,
  PRIMARY KEY(scope, key)
);
CREATE INDEX IF NOT EXISTS cache_lru_idx ON cache(access_seq, size_bytes);
CREATE INDEX IF NOT EXISTS cache_expires_idx ON cache(expires_at);
CREATE TABLE IF NOT EXISTS cache_meta(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  total_bytes INTEGER NOT NULL, total_entries INTEGER NOT NULL, next_seq INTEGER NOT NULL
);
INSERT OR IGNORE INTO cache_meta(id, total_bytes, total_entries, next_seq) VALUES(1, 0, 0, 0);
CREATE TRIGGER IF NOT EXISTS cache_ai AFTER INSERT ON cache BEGIN
  UPDATE cache_meta SET total_bytes = total_bytes + NEW.size_bytes, total_entries = total_entries + 1 WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS cache_ad AFTER DELETE ON cache BEGIN
  UPDATE cache_meta SET total_bytes = total_bytes - OLD.size_bytes, total_entries = total_entries - 1 WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS cache_au AFTER UPDATE OF size_bytes ON cache BEGIN
  UPDATE cache_meta SET total_bytes = total_bytes + NEW.size_bytes - OLD.size_bytes WHERE id = 1;
END;
`;

function positiveSafeInt(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`缓存 ${name} 必须为正安全整数：${String(value)}`);
  }
}

/** Node 20 没有内置 SQLite；早期实验版也缺少逐出所需的迭代器。 */
export function cacheStoreAvailable(): boolean {
  return typeof process.getBuiltinModule?.("node:sqlite")?.StatementSync?.prototype.iterate === "function";
}

export function createCacheStore(options: CacheStoreOptions): CacheStore {
  const { path, maxBytes, maxEntries } = options;
  positiveSafeInt("maxBytes", maxBytes);
  positiveSafeInt("maxEntries", maxEntries);
  const dir = dirname(path);
  if (dir !== ".") mkdirSync(dir, { recursive: true });

  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path);

  const tx = <T>(fn: () => T, beforeCommit?: () => void): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      beforeCommit?.();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* 保留原始错误 */ }
      throw err;
    }
  };

  try {
    // 有界等待 25ms：共享库轻度并发时等待短事务释放，避免立即 SQLITE_BUSY，也不长时间阻塞同步主线程。
    db.exec("PRAGMA busy_timeout = 25");
    tx(() => db.exec(SCHEMA));
    const getStmt = db.prepare("SELECT value, expires_at FROM cache WHERE scope = ? AND key = ?");
    const delStmt = db.prepare("DELETE FROM cache WHERE scope = ? AND key = ?");
    const delExpiredStmt = db.prepare("DELETE FROM cache WHERE expires_at <= ?");
    const readMetaStmt = db.prepare("SELECT total_bytes, total_entries FROM cache_meta WHERE id = 1");
    const bumpStmt = db.prepare("UPDATE cache_meta SET next_seq = next_seq + 1 WHERE id = 1 RETURNING next_seq");
    const upsertStmt = db.prepare(`
      INSERT INTO cache(scope, key, value, expires_at, last_access_at, size_bytes, access_seq)
      VALUES(?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, key) DO UPDATE SET
        value = excluded.value, expires_at = excluded.expires_at,
        last_access_at = excluded.last_access_at, size_bytes = excluded.size_bytes,
        access_seq = excluded.access_seq
    `);
    const touchStmt = db.prepare("UPDATE cache SET last_access_at = ?, access_seq = ? WHERE scope = ? AND key = ?");
    // 覆盖索引按 access_seq 顺序扫描，只读必要的最旧前缀。
    const scanOldestStmt = db.prepare("SELECT access_seq, size_bytes FROM cache ORDER BY access_seq ASC");
    const evictPrefixStmt = db.prepare("DELETE FROM cache WHERE access_seq <= ?");

    const bumpSeq = (): number => bumpStmt.all()[0]!.next_seq as number;

    const enforceCapacity = (): void => {
      const meta = readMetaStmt.get() as { total_bytes: number; total_entries: number };
      const needEntries = Math.max(0, meta.total_entries - maxEntries);
      const needBytes = Math.max(0, meta.total_bytes - maxBytes);
      if (needEntries === 0 && needBytes === 0) return;
      let count = 0;
      let bytes = 0;
      let cutoff: number | undefined;
      for (const row of scanOldestStmt.iterate()) {
        count += 1;
        bytes += row.size_bytes as number;
        cutoff = row.access_seq as number;
        if (count >= needEntries && bytes >= needBytes) break;
      }
      if (cutoff !== undefined) evictPrefixStmt.run(cutoff);
    };

    let closed = false;
    return {
      get(scope: string, key: string, now: number): string | undefined {
        return tx(() => {
          const row = getStmt.get(scope, key) as { value: string; expires_at: number } | undefined;
          if (!row) return undefined;
          if (row.expires_at <= now) {
            delStmt.run(scope, key);
            return undefined;
          }
          touchStmt.run(now, bumpSeq(), scope, key);
          return row.value;
        });
      },
      set(
        scope: string,
        key: string,
        json: string,
        expiresAt: number,
        now: number,
        guard?: () => void,
      ): void {
        const sizeBytes = Buffer.byteLength(json, "utf8");
        if (sizeBytes > maxBytes) throw new Error(`缓存条目 ${sizeBytes} 字节超过容量上限 ${maxBytes} 字节`);
        tx(() => {
          delExpiredStmt.run(now);
          upsertStmt.run(scope, key, json, expiresAt, now, sizeBytes, bumpSeq());
          enforceCapacity();
        }, guard);
      },
      delete(scope: string, key: string, guard?: () => void): void {
        tx(() => delStmt.run(scope, key), guard);
      },
      gc(now: number): void {
        tx(() => {
          delExpiredStmt.run(now);
          enforceCapacity();
        });
      },
      close(): void {
        if (closed) return;
        closed = true;
        db.close();
      },
    };
  } catch (err) {
    try { db.close(); } catch { /* 保留初始化错误 */ }
    throw err;
  }
}
