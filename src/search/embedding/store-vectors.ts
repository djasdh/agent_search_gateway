import type { DatabaseSync } from "node:sqlite";
import { fromVectorBytes, toVectorBytes } from "../../utils/vector.js";
import { vectorTableExists } from "./store-runtime.js";

const CHUNK_SIZE = 100;

export interface VectorSegmentHit extends Record<string, unknown> {
  identity: string;
  ref: string;
  segment_key: string | null;
  version: string | null;
  start_line: number;
  end_line: number;
  text: string;
  content_hash: string;
  distance: number;
}

interface VectorRow extends Record<string, unknown> {
  content_hash: string;
  embedding: Uint8Array;
}

function placeholders(count: number): string {
  return new Array(count).fill("?").join(",");
}

/** 写入（覆盖）指定作用域 vec0 表中的文本指纹向量；原生 float32 小端绑定并按参数上限分批。 */
export function putVectors(
  db: DatabaseSync,
  table: string,
  entries: ReadonlyArray<{ hash: string; vec: Float32Array }>,
): void {
  for (let offset = 0; offset < entries.length; offset += CHUNK_SIZE) {
    const chunk = entries.slice(offset, offset + CHUNK_SIZE);
    const hashes = chunk.map((entry) => entry.hash);
    db.prepare(`DELETE FROM ${table} WHERE content_hash IN (${placeholders(hashes.length)})`).run(
      ...hashes,
    );
    const values = chunk.map(() => "(?, ?)").join(",");
    const params: Array<string | Uint8Array> = [];
    for (const entry of chunk) params.push(entry.hash, toVectorBytes(entry.vec));
    db.prepare(`INSERT INTO ${table}(content_hash, embedding) VALUES ${values}`).run(...params);
  }
}

/** 按内容指纹批量删除 vec0 表行；表尚不存在时直接跳过。 */
export function deleteVectorHashes(db: DatabaseSync, table: string, hashes: readonly string[]): void {
  if (hashes.length === 0 || !vectorTableExists(db, table)) return;
  for (let offset = 0; offset < hashes.length; offset += CHUNK_SIZE) {
    const chunk = hashes.slice(offset, offset + CHUNK_SIZE);
    db.prepare(`DELETE FROM ${table} WHERE content_hash IN (${placeholders(chunk.length)})`).run(
      ...chunk,
    );
  }
}

/** 按内容指纹批量读取当前模型向量，仅返回存在的条目。 */
export function readVectors(
  db: DatabaseSync,
  table: string,
  hashes: readonly string[],
): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  const unique = [...new Set(hashes)];
  for (let offset = 0; offset < unique.length; offset += CHUNK_SIZE * 4) {
    const chunk = unique.slice(offset, offset + CHUNK_SIZE * 4);
    const rows = db
      .prepare(
        `SELECT content_hash, embedding FROM ${table}
         WHERE content_hash IN (${placeholders(chunk.length)})`,
      )
      .all(...chunk) as VectorRow[];
    for (const row of rows) out.set(row.content_hash, fromVectorBytes(row.embedding));
  }
  return out;
}

/** 在 SQLite 端关联 KNN 邻居与分段，按距离及扁平稳定顺序取最终命中行。 */
export function knnSegments(
  db: DatabaseSync,
  table: string,
  scope: string,
  query: Float32Array,
  limit: number,
): VectorSegmentHit[] {
  return db
    .prepare(
      `WITH neighbors AS (
         SELECT content_hash, distance FROM ${table}
         WHERE embedding MATCH ? AND k = ?
       )
       SELECT s.identity, s.ref, s.segment_key, s.version, s.start_line, s.end_line,
              s.text, s.content_hash, n.distance
       FROM neighbors n
       -- CROSS JOIN 只是固定连接顺序、不改变结果语义：先取 vec0 的 top-k 邻居，
       -- 再按作用域与内容指纹查分段；普通 JOIN 可能先扫整个作用域分段并逐行重复执行 KNN。
       CROSS JOIN index_segments s ON s.scope = ? AND s.content_hash = n.content_hash
       ORDER BY n.distance, s.identity, s.ordinal, s.id
       LIMIT ?`,
    )
    .all(toVectorBytes(query), limit, scope, limit) as VectorSegmentHit[];
}
