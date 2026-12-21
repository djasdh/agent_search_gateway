import type { DatabaseSync } from "node:sqlite";
import type { LineRange } from "../../engines/provider.js";
import { runRead, runTx } from "../../utils/sqlite-transaction.js";
import { distanceToSimilarity } from "../../utils/vector.js";
import {
  INDEX_SCHEMA,
  ensureVectorTable,
  openIndexDatabase,
  vectorTableExists,
  vectorTableName,
} from "./store-runtime.js";
import {
  deleteVectorHashes,
  knnSegments,
  putVectors,
  readVectors,
} from "./store-vectors.js";

/** 索引中的原始分段；hash 为内容指纹，用于跨版本去重向量。 */
export interface IndexSegment {
  ref: string;
  key?: string;
  version?: string;
  text: string;
  range: LineRange;
  hash: string;
}

/** 向量检索命中：去掉指纹并附带真实相似度，保留原始范围。 */
export interface IndexHit {
  ref: string;
  key?: string;
  version?: string;
  text: string;
  range: LineRange;
  similarity: number;
}

/** 向量索引持久化契约。 */
export interface IndexStore {
  /** 在独立短事务中分配新的写入代次；guard 抛错时回滚，不改变已提交版本。 */
  reserve(scope: string, identity: string, guard: () => void): number;
  /**
   * 仅在代次仍匹配时完整替换正文与向量；vectors 与 segments 等长并按位置对应，
   * 相同 hash 只落一份向量；guard 在提交前执行，抛错则回滚。
   */
  replace(
    scope: string,
    identity: string,
    generation: number,
    segments: readonly IndexSegment[],
    vectors: readonly Float32Array[],
    guard: () => void,
  ): boolean;
  /**
   * 仅重建已提交版本的向量：比较 committed_generation，不修改正文与代次；
   * 新版本已提交或对象已删除时返回 false，reserve 后在途/失败仍允许旧版本重建。
   */
  rebuild(
    scope: string,
    identity: string,
    generation: number,
    segments: readonly IndexSegment[],
    vectors: readonly Float32Array[],
    guard: () => void,
  ): boolean;
  /** 读取当前已分配代次；身份尚未预留时返回 undefined。 */
  currentGeneration(scope: string, identity: string): number | undefined;
  /** 按内容指纹读取当前命名空间向量，仅返回存在的条目。 */
  vectors(scope: string, hashes: readonly string[]): Map<string, Float32Array>;
  /** 返回当前提交版本中缺少当前模型向量的身份，供运行层按原文条件重建。 */
  stale(scope: string): Array<{ identity: string; generation: number; segments: IndexSegment[] }>;
  /** 当前作用域内余弦 KNN；limit 限制在 1~1000。 */
  knn(scope: string, query: Float32Array, limit: number): IndexHit[];
  /** 删除身份全部正文与无用向量，并推进代次阻止迟到的旧写入复活。 */
  delete(scope: string, identity: string, guard: () => void): void;
  /** 释放数据库句柄；幂等。 */
  close(): void;
}

export interface IndexStoreOptions {
  /** SQLite 路径，`:memory:` 为内存库。 */
  path: string;
  /** 模型与文本处理规则的兼容性命名空间。 */
  namespace: string;
  /** 向量维度。 */
  dim: number;
}

type Row = Record<string, unknown>;

interface StateRow extends Row {
  generation: number;
  committed_generation: number;
}

interface SegmentRow extends Row {
  identity: string;
  ref: string;
  segment_key: string | null;
  version: string | null;
  start_line: number;
  end_line: number;
  text: string;
  content_hash: string;
}

interface StaleRow extends SegmentRow {
  committed_generation: number;
}

interface VectorMetaRow extends Row {
  seq: number;
  content_hash: string;
  namespace: string;
  dim: number;
}

interface ReplaceArgs {
  scope: string;
  identity: string;
  generation: number;
  segments: readonly IndexSegment[];
  vectors: readonly Float32Array[];
  guard: () => void;
}

interface StaleEntry {
  identity: string;
  generation: number;
  segments: IndexSegment[];
}

interface VectorHashRow extends Row {
  content_hash: string;
}

interface IdentityRow extends Row {
  identity: string;
}

function validateOptions(options: IndexStoreOptions): void {
  if (typeof options.path !== "string" || options.path.length === 0) {
    throw new Error("索引数据库路径不能为空");
  }
  if (typeof options.namespace !== "string" || options.namespace.length === 0) {
    throw new Error("索引命名空间不能为空");
  }
  if (!Number.isSafeInteger(options.dim)) {
    throw new Error(`索引维度必须为安全整数：${String(options.dim)}`);
  }
  if (options.dim <= 0) {
    throw new Error(`索引维度必须大于 0：${String(options.dim)}`);
  }
}

function validateVector(vec: Float32Array, dim: number, label: string): void {
  if (!(vec instanceof Float32Array)) throw new Error(`${label}不是 Float32Array`);
  if (vec.length !== dim) throw new Error(`${label}维度不匹配：期望 ${dim}，实际 ${vec.length}`);
  for (const value of vec) {
    if (!Number.isFinite(value)) throw new Error(`${label}包含非有限值`);
  }
}

function collectNewVectors(
  segments: readonly IndexSegment[],
  vectors: readonly Float32Array[],
  dim: number,
): Array<{ hash: string; vec: Float32Array }> {
  if (segments.length !== vectors.length) {
    throw new Error(`分段数 ${segments.length} 与向量数 ${vectors.length} 不一致`);
  }
  const unique = new Map<string, Float32Array>();
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    const vec = vectors[i]!;
    if (typeof segment.hash !== "string" || segment.hash.length === 0) {
      throw new Error(`第 ${i} 个分段缺少内容指纹`);
    }
    validateVector(vec, dim, `第 ${i} 个分段向量`);
    if (!unique.has(segment.hash)) unique.set(segment.hash, vec);
  }
  return Array.from(unique, ([hash, vec]) => ({ hash, vec }));
}

type SegmentContent = Omit<IndexSegment, "hash">;

function contentFromRow(row: SegmentRow): SegmentContent {
  const content: SegmentContent = {
    ref: row.ref,
    text: row.text,
    range: [row.start_line, row.end_line],
  };
  if (row.segment_key !== null) content.key = row.segment_key;
  if (row.version !== null) content.version = row.version;
  return content;
}

function segmentFromRow(row: SegmentRow): IndexSegment {
  return { ...contentFromRow(row), hash: row.content_hash };
}

function hitFromRow(row: SegmentRow, similarity: number): IndexHit {
  return { ...contentFromRow(row), similarity };
}

function readState(db: DatabaseSync, scope: string, identity: string): StateRow | undefined {
  return db
    .prepare("SELECT generation, committed_generation FROM index_state WHERE scope = ? AND identity = ?")
    .get(scope, identity) as StateRow | undefined;
}

function doReserve(db: DatabaseSync, scope: string, identity: string, guard: () => void): number {
  return runTx(db, () => {
    const row = db
      .prepare(
        `INSERT INTO index_state(scope, identity, generation, committed_generation)
         VALUES(?, ?, 1, 0)
         ON CONFLICT(scope, identity) DO UPDATE SET generation = index_state.generation + 1
         RETURNING generation`,
      )
      .get(scope, identity) as { generation: number };
    guard();
    return row.generation;
  });
}

function identityHashes(db: DatabaseSync, scope: string, identity: string): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT content_hash FROM index_segments
       WHERE scope = ? AND identity = ? ORDER BY content_hash`,
    )
    .all(scope, identity) as VectorHashRow[];
  return rows.map((row) => row.content_hash);
}

function deleteIdentitySegments(db: DatabaseSync, scope: string, identity: string): void {
  db.prepare("DELETE FROM index_segments WHERE scope = ? AND identity = ?").run(scope, identity);
}

function insertSegments(
  db: DatabaseSync,
  scope: string,
  identity: string,
  segments: readonly IndexSegment[],
): void {
  if (segments.length === 0) return;
  const stmt = db.prepare(
    `INSERT INTO index_segments(
       scope, identity, ref, segment_key, version, start_line, end_line, text, content_hash, ordinal
     ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    stmt.run(
      scope,
      identity,
      segment.ref,
      segment.key ?? null,
      segment.version ?? null,
      segment.range[0],
      segment.range[1],
      segment.text,
      segment.hash,
      i,
    );
  }
}

function storeCurrentVectors(
  db: DatabaseSync,
  scope: string,
  namespace: string,
  dim: number,
  entries: ReadonlyArray<{ hash: string; vec: Float32Array }>,
): void {
  if (entries.length === 0) return;
  const table = vectorTableName(namespace, dim, scope);
  ensureVectorTable(db, table, dim);
  const metaStmt = db.prepare(
    `INSERT OR IGNORE INTO index_vectors(scope, content_hash, namespace, dim)
     VALUES(?, ?, ?, ?)`,
  );
  for (const entry of entries) metaStmt.run(scope, entry.hash, namespace, dim);
  putVectors(db, table, entries);
}

const SQL_BATCH_SIZE = 400;

function placeholders(count: number): string {
  return new Array(count).fill("?").join(",");
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let offset = 0; offset < items.length; offset += SQL_BATCH_SIZE) {
    out.push(items.slice(offset, offset + SQL_BATCH_SIZE));
  }
  return out;
}

function activeHashesAmong(db: DatabaseSync, scope: string, hashes: readonly string[]): Set<string> {
  const active = new Set<string>();
  for (const chunk of chunks(hashes)) {
    const rows = db
      .prepare(
        `SELECT DISTINCT content_hash FROM index_segments
         WHERE scope = ? AND content_hash IN (${placeholders(chunk.length)})`,
      )
      .all(scope, ...chunk) as VectorHashRow[];
    for (const row of rows) active.add(row.content_hash);
  }
  return active;
}

function vectorMetaForHashes(
  db: DatabaseSync,
  scope: string,
  hashes: readonly string[],
): VectorMetaRow[] {
  const rows: VectorMetaRow[] = [];
  for (const chunk of chunks(hashes)) {
    const found = db
      .prepare(
        `SELECT rowid AS seq, content_hash, namespace, dim FROM index_vectors
         WHERE scope = ? AND content_hash IN (${placeholders(chunk.length)})`,
      )
      .all(scope, ...chunk) as VectorMetaRow[];
    rows.push(...found);
  }
  return rows;
}

function deleteVectorRows(
  db: DatabaseSync,
  scope: string,
  rows: readonly VectorMetaRow[],
  keepMeta: boolean,
): void {
  const groups = new Map<string, { namespace: string; dim: number; hashes: string[] }>();
  for (const row of rows) {
    const key = `${row.namespace}\0${row.dim}`;
    const existing = groups.get(key);
    if (existing) {
      existing.hashes.push(row.content_hash);
      continue;
    }
    groups.set(key, { namespace: row.namespace, dim: row.dim, hashes: [row.content_hash] });
  }
  for (const group of groups.values()) {
    const table = vectorTableName(group.namespace, group.dim, scope);
    deleteVectorHashes(db, table, group.hashes);
  }
  if (keepMeta) return;
  const stmt = db.prepare(
    `DELETE FROM index_vectors
     WHERE scope = ? AND content_hash = ? AND namespace = ? AND dim = ?`,
  );
  for (const row of rows) stmt.run(scope, row.content_hash, row.namespace, row.dim);
}

function currentSeqByHash(
  rows: readonly VectorMetaRow[],
  namespace: string,
  dim: number,
): Map<string, number> {
  const seq = new Map<string, number>();
  for (const row of rows) {
    if (row.namespace === namespace && row.dim === dim) seq.set(row.content_hash, row.seq);
  }
  return seq;
}

function touchedRowKind(
  row: VectorMetaRow,
  active: ReadonlySet<string>,
  rebuiltHashes: ReadonlySet<string>,
  namespace: string,
  dim: number,
  currentSeq: ReadonlyMap<string, number>,
): "remove" | "older" | undefined {
  if (!active.has(row.content_hash)) return "remove";
  if (!rebuiltHashes.has(row.content_hash)) return undefined;
  if (row.namespace === namespace && row.dim === dim) return undefined;
  const current = currentSeq.get(row.content_hash);
  return current === undefined || row.seq < current ? "older" : undefined;
}

function cleanupTouchedVectors(
  db: DatabaseSync,
  scope: string,
  namespace: string,
  dim: number,
  touchedHashes: readonly string[],
  rebuiltHashes: ReadonlySet<string>,
): void {
  if (touchedHashes.length === 0) return;
  const active = activeHashesAmong(db, scope, touchedHashes);
  const rows = vectorMetaForHashes(db, scope, touchedHashes);
  const currentSeq = currentSeqByHash(rows, namespace, dim);
  const removals: VectorMetaRow[] = [];
  const olderPhysical: VectorMetaRow[] = [];
  for (const row of rows) {
    const kind = touchedRowKind(row, active, rebuiltHashes, namespace, dim, currentSeq);
    if (kind === "remove") removals.push(row);
    else if (kind === "older") olderPhysical.push(row);
  }
  deleteVectorRows(db, scope, removals, false);
  // 仅移除早于本次写入的模型向量物理行，保留元数据顺序避免旧模型重建反过来覆盖新模型。
  deleteVectorRows(db, scope, olderPhysical, true);
}

function doReplace(db: DatabaseSync, options: IndexStoreOptions, args: ReplaceArgs): boolean {
  const { scope, identity, generation, segments, vectors, guard } = args;
  const newVectors = collectNewVectors(segments, vectors, options.dim);
  return runTx(db, () => {
    const state = readState(db, scope, identity);
    if (!state || state.generation !== generation) return false;
    const oldHashes = identityHashes(db, scope, identity);
    deleteIdentitySegments(db, scope, identity);
    insertSegments(db, scope, identity, segments);
    storeCurrentVectors(db, scope, options.namespace, options.dim, newVectors);
    const rebuilt = new Set(newVectors.map((entry) => entry.hash));
    cleanupTouchedVectors(
      db,
      scope,
      options.namespace,
      options.dim,
      [...new Set([...oldHashes, ...rebuilt])],
      rebuilt,
    );
    db.prepare("UPDATE index_state SET committed_generation = ? WHERE scope = ? AND identity = ?").run(
      generation,
      scope,
      identity,
    );
    guard();
    return true;
  });
}

function doRebuild(db: DatabaseSync, options: IndexStoreOptions, args: ReplaceArgs): boolean {
  const { scope, identity, generation, segments, vectors, guard } = args;
  const newVectors = collectNewVectors(segments, vectors, options.dim);
  return runTx(db, () => {
    const state = readState(db, scope, identity);
    if (!state || state.committed_generation !== generation) return false;
    const storedHashes = identityHashes(db, scope, identity);
    const rebuilt = new Set(newVectors.map((entry) => entry.hash));
    if (!sameHashSet(storedHashes, rebuilt)) return false;
    storeCurrentVectors(db, scope, options.namespace, options.dim, newVectors);
    cleanupTouchedVectors(db, scope, options.namespace, options.dim, storedHashes, rebuilt);
    guard();
    return true;
  });
}

function sameHashSet(stored: readonly string[], rebuilt: ReadonlySet<string>): boolean {
  if (stored.length !== rebuilt.size) return false;
  for (const hash of stored) {
    if (!rebuilt.has(hash)) return false;
  }
  return true;
}

function doDelete(
  db: DatabaseSync,
  options: IndexStoreOptions,
  scope: string,
  identity: string,
  guard: () => void,
): void {
  runTx(db, () => {
    const oldHashes = identityHashes(db, scope, identity);
    db.prepare(
      `INSERT INTO index_state(scope, identity, generation, committed_generation)
       VALUES(?, ?, 1, 0)
       ON CONFLICT(scope, identity) DO UPDATE SET
         generation = index_state.generation + 1,
         committed_generation = 0`,
    ).run(scope, identity);
    deleteIdentitySegments(db, scope, identity);
    cleanupTouchedVectors(db, scope, options.namespace, options.dim, oldHashes, new Set());
    guard();
  });
}

function doVectors(
  db: DatabaseSync,
  options: IndexStoreOptions,
  scope: string,
  hashes: readonly string[],
): Map<string, Float32Array> {
  if (hashes.length === 0) return new Map();
  const table = vectorTableName(options.namespace, options.dim, scope);
  if (!vectorTableExists(db, table)) return new Map();
  return readVectors(db, table, hashes);
}

function allScopeIdentities(db: DatabaseSync, scope: string): string[] {
  const rows = db
    .prepare("SELECT DISTINCT identity FROM index_segments WHERE scope = ? ORDER BY identity")
    .all(scope) as IdentityRow[];
  return rows.map((row) => row.identity);
}

function missingMetadataIdentities(
  db: DatabaseSync,
  options: IndexStoreOptions,
  scope: string,
): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT s.identity AS identity
       FROM index_segments s
       LEFT JOIN index_vectors m
         ON m.scope = s.scope
        AND m.content_hash = s.content_hash
        AND m.namespace = ?
        AND m.dim = ?
       WHERE s.scope = ? AND m.content_hash IS NULL
       ORDER BY s.identity`,
    )
    .all(options.namespace, options.dim, scope) as IdentityRow[];
  return rows.map((row) => row.identity);
}

function missingPhysicalIdentities(db: DatabaseSync, table: string, scope: string): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT s.identity AS identity
       FROM index_segments s
       LEFT JOIN ${table} v ON v.content_hash = s.content_hash
       WHERE s.scope = ? AND v.content_hash IS NULL
       ORDER BY s.identity`,
    )
    .all(scope) as IdentityRow[];
  return rows.map((row) => row.identity);
}

function missingIdentities(
  db: DatabaseSync,
  options: IndexStoreOptions,
  scope: string,
): string[] {
  const table = vectorTableName(options.namespace, options.dim, scope);
  if (!vectorTableExists(db, table)) return allScopeIdentities(db, scope);
  const missing = new Set([
    ...missingMetadataIdentities(db, options, scope),
    ...missingPhysicalIdentities(db, table, scope),
  ]);
  return [...missing].sort();
}

function loadStaleSegments(
  db: DatabaseSync,
  scope: string,
  identities: readonly string[],
): StaleRow[] {
  const rows: StaleRow[] = [];
  for (const chunk of chunks(identities)) {
    const found = db
      .prepare(
        `SELECT s.identity, s.ref, s.segment_key, s.version, s.start_line, s.end_line,
                s.text, s.content_hash,
                COALESCE(g.committed_generation, 0) AS committed_generation
         FROM index_segments s
         LEFT JOIN index_state g ON g.scope = s.scope AND g.identity = s.identity
         WHERE s.scope = ? AND s.identity IN (${placeholders(chunk.length)})
         ORDER BY s.identity, s.ordinal, s.id`,
      )
      .all(scope, ...chunk) as StaleRow[];
    rows.push(...found);
  }
  return rows;
}

function groupStaleRows(rows: readonly StaleRow[]): StaleEntry[] {
  const groups = new Map<string, StaleEntry>();
  for (const row of rows) {
    const existing = groups.get(row.identity);
    if (existing) {
      existing.segments.push(segmentFromRow(row));
      continue;
    }
    groups.set(row.identity, {
      identity: row.identity,
      generation: row.committed_generation,
      segments: [segmentFromRow(row)],
    });
  }
  return [...groups.values()];
}

function doStale(db: DatabaseSync, options: IndexStoreOptions, scope: string): StaleEntry[] {
  return runRead(db, () => {
    const identities = missingIdentities(db, options, scope);
    if (identities.length === 0) return [];
    return groupStaleRows(loadStaleSegments(db, scope, identities));
  });
}

function knnLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 0;
  const k = Math.trunc(limit);
  if (k <= 0) return 0;
  return Math.min(k, 1000);
}

function doKnn(
  db: DatabaseSync,
  options: IndexStoreOptions,
  scope: string,
  query: Float32Array,
  limit: number,
): IndexHit[] {
  validateVector(query, options.dim, "查询向量");
  const k = knnLimit(limit);
  if (k === 0) return [];
  return runRead(db, () => {
    const table = vectorTableName(options.namespace, options.dim, scope);
    if (!vectorTableExists(db, table)) return [];
    const rows = knnSegments(db, table, scope, query, k);
    return rows.map((row) => hitFromRow(row, distanceToSimilarity(row.distance)));
  });
}

function buildStore(db: DatabaseSync, options: IndexStoreOptions): IndexStore {
  let closed = false;
  return {
    reserve(scope, identity, guard) {
      return doReserve(db, scope, identity, guard);
    },
    currentGeneration(scope, identity) {
      return readState(db, scope, identity)?.generation;
    },
    replace(scope, identity, generation, segments, vectors, guard) {
      return doReplace(db, options, { scope, identity, generation, segments, vectors, guard });
    },
    rebuild(scope, identity, generation, segments, vectors, guard) {
      return doRebuild(db, options, { scope, identity, generation, segments, vectors, guard });
    },
    vectors(scope, hashes) {
      return doVectors(db, options, scope, hashes);
    },
    stale(scope) {
      return doStale(db, options, scope);
    },
    knn(scope, query, limit) {
      return doKnn(db, options, scope, query, limit);
    },
    delete(scope, identity, guard) {
      doDelete(db, options, scope, identity, guard);
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

const DEFAULT_PROBE_DIM = 4;
/** sqlite-vec v0.1.9 vec0 支持的向量维度上限。 */
const MAX_VECTOR_DIM = 8192;

function closeQuietly(db: DatabaseSync | undefined): void {
  try {
    db?.close();
  } catch {
    // 忽略关闭异常
  }
}

/** 探测向量索引可用性；按需在内存库加载 sqlite-vec 并验证指定维度 vec0 可用。 */
export function indexStoreAvailable(dim: number = DEFAULT_PROBE_DIM): boolean {
  if (!Number.isSafeInteger(dim) || dim <= 0 || dim > MAX_VECTOR_DIM) return false;
  let db: DatabaseSync | undefined;
  try {
    db = openIndexDatabase(":memory:");
    ensureVectorTable(db, "index_probe", dim);
    db.prepare("SELECT count(*) AS c FROM index_probe").get();
    return true;
  } catch {
    return false;
  } finally {
    closeQuietly(db);
  }
}

/** 按需打开或创建索引数据库；原生依赖缺失或参数非法时抛错。 */
export function createIndexStore(options: IndexStoreOptions): IndexStore {
  validateOptions(options);
  const db = openIndexDatabase(options.path);
  try {
    runTx(db, () => db.exec(INDEX_SCHEMA));
    return buildStore(db, options);
  } catch (err) {
    closeQuietly(db);
    throw err;
  }
}
