import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { runTx } from "../utils/sqlite-transaction.js";
import { fixedOrder, rotatedOrder, shuffledOrder } from "./distribution.js";

/** 分发模式：0 随机、1 原子轮询、2 固定顺序。 */
export type DistributionMode = 0 | 1 | 2;
export type SourcePeriod = "daily" | "monthly" | "once";
export type SourceUnavailableReason = "quota_exhausted" | "rate_limited";

export interface SourcePolicy {
  account: string;
  /** -1 不限，0 禁用，其余为当前周期额度上限。 */
  limit: number;
  period: SourcePeriod;
  retryMs: number;
  /** 每次请求预占量，允许小数。 */
  units: number;
  unit: string;
}

export interface SourceFeedback {
  /** 实际用量；省略时保留预扣量。 */
  used?: number;
  /** 上游明确报告额度耗尽。 */
  exhausted?: boolean;
  /** 上游明确给出的重试等待毫秒数。 */
  retryAfterMs?: number;
}

export interface SourceStatus {
  available: boolean;
  used: number;
  retryAt?: number;
  reason?: SourceUnavailableReason;
}

export interface SourceState {
  order<T>(scope: string, items: readonly T[], mode: DistributionMode): T[];
  status(p: SourcePolicy): SourceStatus;
  reserve(p: SourcePolicy): ((feedback: SourceFeedback) => void) | undefined;
  close(): void;
}

export interface SourceStateOptions {
  /** 省略时使用独立内存库。 */
  path?: string;
  now?: () => number;
}

type SqliteModule = typeof import("node:sqlite");

interface AccountRow {
  period_key: string;
  used: number;
  quota_until: number;
  rate_until: number;
}

interface Account {
  used: number;
  quotaUntil: number;
  rateUntil: number;
}

interface Reservation {
  period: string;
  units: number;
}

interface Statements {
  readAccount: StatementSync;
  writeAccount: StatementSync;
  bumpCursor: StatementSync;
}

interface OpenStore {
  db: DatabaseSync;
  stmts: Statements;
}

interface Block {
  reason?: SourceUnavailableReason;
  retryAt?: number;
}

const BUSY_TIMEOUT_MS = 1000;
const UNIT_EPSILON = 1e-9;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS source_account_state(
  account TEXT PRIMARY KEY NOT NULL,
  period_key TEXT NOT NULL,
  used REAL NOT NULL,
  quota_until INTEGER NOT NULL,
  rate_until INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS source_cursor_state(
  scope TEXT PRIMARY KEY NOT NULL,
  value INTEGER NOT NULL
);
`;

/** 以 UTC 自然日/月作为周期键；once 永不轮换。 */
function periodKey(period: SourcePeriod, now: number): string {
  if (period === "once") return "once";
  const iso = new Date(now).toISOString();
  return period === "daily" ? `d:${iso.slice(0, 10)}` : `m:${iso.slice(0, 7)}`;
}

export function nextPeriodStart(period: SourcePeriod, now: number): number | undefined {
  if (period === "once") return undefined;
  const d = new Date(now);
  return period === "daily"
    ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
    : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

function roundUnits(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

function localQuotaBlock(policy: SourcePolicy, account: Account, now: number): Block | undefined {
  if (policy.limit === -1) return undefined;
  const exhausted =
    account.used >= policy.limit - UNIT_EPSILON ||
    account.used + policy.units > policy.limit + UNIT_EPSILON;
  if (!exhausted) return undefined;
  const retryAt = nextPeriodStart(policy.period, now);
  return retryAt === undefined ? { reason: "quota_exhausted" } : { reason: "quota_exhausted", retryAt };
}

function blockOf(policy: SourcePolicy, account: Account, now: number): Block | undefined {
  if (account.quotaUntil > now) return { reason: "quota_exhausted", retryAt: account.quotaUntil };
  if (account.rateUntil > now) return { reason: "rate_limited", retryAt: account.rateUntil };
  if (policy.limit === 0) return {};
  return localQuotaBlock(policy, account, now);
}

function readAccount(stmts: Statements, account: string, period: string): Account {
  const row = stmts.readAccount.get(account) as AccountRow | undefined;
  if (!row) return { used: 0, quotaUntil: 0, rateUntil: 0 };
  return {
    used: row.period_key === period ? row.used : 0,
    quotaUntil: row.quota_until,
    rateUntil: row.rate_until,
  };
}

/** 通用同步短事务位于 utils，避免状态层反向依赖向量/embedding 模块。 */
function openStore(path: string): OpenStore {
  if (path !== ":memory:") {
    const dir = dirname(path);
    if (dir !== ".") mkdirSync(dir, { recursive: true });
  }
  const sqlite = process.getBuiltinModule?.("node:sqlite") as SqliteModule | undefined;
  if (!sqlite) throw new Error("来源状态存储不可用：当前 Node 运行时缺少内置 node:sqlite");
  const db = new sqlite.DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    runTx(db, () => db.exec(SCHEMA));
    return { db, stmts: prepareStatements(db) };
  } catch (err) {
    closeQuietly(db);
    throw err;
  }
}

function prepareStatements(db: DatabaseSync): Statements {
  return {
    readAccount: db.prepare(
      "SELECT period_key, used, quota_until, rate_until FROM source_account_state WHERE account = ?",
    ),
    writeAccount: db.prepare(`
      INSERT INTO source_account_state(account, period_key, used, quota_until, rate_until)
      VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(account) DO UPDATE SET
        period_key = excluded.period_key,
        used = excluded.used,
        quota_until = excluded.quota_until,
        rate_until = excluded.rate_until
    `),
    bumpCursor: db.prepare(`
      INSERT INTO source_cursor_state(scope, value) VALUES(?, 1)
      ON CONFLICT(scope) DO UPDATE SET value = value + 1
      RETURNING value
    `),
  };
}

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // 保留原始错误
  }
}

function adjustedUsed(row: AccountRow, reservation: Reservation, delta: number): number {
  if (row.period_key !== reservation.period || delta === 0) return row.used;
  return roundUnits(Math.max(0, row.used + delta));
}

function updatedCooldowns(
  row: AccountRow,
  policy: SourcePolicy,
  feedback: SourceFeedback,
  clock: () => number,
): { quotaUntil: number; rateUntil: number } {
  let quotaUntil = row.quota_until;
  let rateUntil = row.rate_until;
  if (feedback.exhausted === true) {
    quotaUntil = Math.max(quotaUntil, clock() + (feedback.retryAfterMs ?? policy.retryMs));
  } else if (feedback.retryAfterMs !== undefined && feedback.retryAfterMs > 0) {
    rateUntil = Math.max(rateUntil, clock() + feedback.retryAfterMs);
  }
  return { quotaUntil, rateUntil };
}

/** 结算只做增量调整，且只延长、不清除已记录的耗尽/冷却，避免并发反馈互相覆盖。 */
function applyFeedback(
  stmts: Statements,
  policy: SourcePolicy,
  reservation: Reservation,
  feedback: SourceFeedback,
  delta: number,
  clock: () => number,
): void {
  const row = stmts.readAccount.get(policy.account) as AccountRow | undefined;
  if (!row) return;
  // 用量差额只作用于预占所在周期，且绝不改写已进入新周期的 period_key。
  const used = adjustedUsed(row, reservation, delta);
  const { quotaUntil, rateUntil } = updatedCooldowns(row, policy, feedback, clock);
  if (used === row.used && quotaUntil === row.quota_until && rateUntil === row.rate_until) return;
  stmts.writeAccount.run(policy.account, row.period_key, used, quotaUntil, rateUntil);
}

export function createSourceState(options: SourceStateOptions = {}): SourceState {
  const path = options.path ?? ":memory:";
  const clock = options.now ?? Date.now;
  let store: OpenStore | undefined;
  let closed = false;

  const ensureOpen = (): void => {
    if (closed) throw new Error("SourceState 已关闭");
  };
  const ensure = (): OpenStore => {
    ensureOpen();
    store ??= openStore(path);
    return store;
  };

  return {
    order(scope, items, mode) {
      ensureOpen();
      if (items.length === 0) return [];
      if (mode === 0) return shuffledOrder(items);
      if (mode === 2) return fixedOrder(items);
      const { db, stmts } = ensure();
      const row = runTx(db, () => stmts.bumpCursor.get(scope) as { value: number });
      return rotatedOrder(items, (row.value - 1) % items.length);
    },
    status(policy) {
      ensureOpen();
      const current = clock();
      const { stmts } = ensure();
      const account = readAccount(stmts, policy.account, periodKey(policy.period, current));
      const block = blockOf(policy, account, current);
      if (!block) return { available: true, used: account.used };
      return { available: false, used: account.used, ...block };
    },
    reserve(policy) {
      ensureOpen();
      if (policy.limit === 0) return undefined;
      const { db, stmts } = ensure();
      const reserved = runTx(db, () => {
        // 时钟在拿到写事务锁后读取，避免等待锁期间跨期却按旧周期写入。
        const current = clock();
        const period = periodKey(policy.period, current);
        const account = readAccount(stmts, policy.account, period);
        if (blockOf(policy, account, current)) return undefined;
        const used = roundUnits(account.used + policy.units);
        stmts.writeAccount.run(policy.account, period, used, account.quotaUntil, account.rateUntil);
        return { period, units: policy.units } satisfies Reservation;
      });
      if (!reserved) return undefined;
      let settled = false;
      return (feedback) => {
        if (settled) return;
        settled = true;
        const delta = roundUnits((feedback.used ?? reserved.units) - reserved.units);
        const hasSignal =
          feedback.exhausted === true ||
          (feedback.retryAfterMs !== undefined && feedback.retryAfterMs > 0);
        if (delta === 0 && !hasSignal) return;
        const open = ensure();
        runTx(open.db, () =>
          applyFeedback(open.stmts, policy, reserved, feedback, delta, clock),
        );
      };
    },
    close() {
      if (closed) return;
      closed = true;
      if (store) closeQuietly(store.db);
      store = undefined;
    },
  };
}
