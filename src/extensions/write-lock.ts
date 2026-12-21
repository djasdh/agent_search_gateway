/** 按 key 的跨进程互斥写锁。
 *
 * 单一文件系统协议（Node 20+ 通用，无运行时分支）：
 * 先在锁目录内创建唯一临时目录与 owner 标记文件，再原子 rename 到锁路径；
 * 锁目录因含标记文件而非空，目标已被占用时 rename 失败。
 * 释放/过期清理只删除自己的标记或确认 PID 已退出的唯一标记，再 rmdir 空目录，
 * 绝不递归删除共享锁路径。等待以异步重试实现，支持取消与有界等待。
 */

import { createHash, randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { abortError } from "../utils/timeout.js";

const LOCK_RETRY_MS = 15;
const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 30_000;
const LOCK_WAIT_TIMEOUT_ENV = "ASG_WRITE_LOCK_TIMEOUT_MS";
const OWNER_MARKER_RE = /^owner-(\d+)-([0-9a-f]{8,})$/;

const queueTails = new Map<string, Promise<void>>();

interface PendingLock {
  lockDir: string;
  tempDir: string;
  markerName: string;
}

interface WaitBudget {
  timeoutMs: number;
  deadline: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCodeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function isTimeoutSignal(signal?: AbortSignal): boolean {
  const reason = signal?.reason as { name?: unknown } | undefined;
  return reason?.name === "TimeoutError";
}

function signalAbortError(signal?: AbortSignal): Error {
  return abortError(isTimeoutSignal(signal));
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signalAbortError(signal);
}

function resolveWaitTimeoutMs(): number {
  const raw = process.env[LOCK_WAIT_TIMEOUT_ENV];
  if (raw !== undefined && raw.trim() !== "") {
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) return Math.ceil(value);
  }
  return DEFAULT_LOCK_WAIT_TIMEOUT_MS;
}

function createWaitBudget(): WaitBudget {
  const timeoutMs = resolveWaitTimeoutMs();
  return { timeoutMs, deadline: Date.now() + timeoutMs };
}

function lockTimeoutError(lockDir: string, timeoutMs: number): Error {
  const error = new Error(`等待写锁超时（${timeoutMs}ms）：${lockDir}`);
  error.name = "WriteLockTimeoutError";
  (error as NodeJS.ErrnoException).code = "WRITE_LOCK_TIMEOUT";
  return error;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signalAbortError(signal));
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      reject(signalAbortError(signal));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function lockDirectoryPath(root: string, key: string): string {
  const digest = createHash("sha256").update(key).digest("hex");
  return path.join(path.resolve(root), "data", ".locks", `${digest}.lock`);
}

function ownerMarkerName(pid: number, token: string): string {
  return `owner-${pid}-${token}`;
}

function ownerPidOf(markerName: string): number | null {
  const match = OWNER_MARKER_RE.exec(markerName);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCodeOf(error) === "EPERM";
  }
}

async function mkdirLockParent(lockDir: string): Promise<void> {
  try {
    await fsp.mkdir(path.dirname(lockDir), { recursive: true });
  } catch (error) {
    throw new Error(`无法创建写锁目录：${messageOf(error)}`);
  }
}

function isIgnorableRemoveError(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") return true;
  return process.platform === "win32" && (code === "EPERM" || code === "EBUSY");
}

async function unlinkMarker(markerPath: string, label: string): Promise<void> {
  try {
    await fsp.unlink(markerPath);
  } catch (error) {
    if (isIgnorableRemoveError(error)) return;
    throw new Error(`${label}：${messageOf(error)}`);
  }
}

async function rmdirIfEmpty(dir: string, label: string): Promise<void> {
  try {
    await fsp.rmdir(dir);
  } catch (error) {
    if (isIgnorableRemoveError(error)) return;
    throw new Error(`${label}：${messageOf(error)}`);
  }
}

async function removeOwnLockDirectory(dir: string, markerName: string): Promise<void> {
  await unlinkMarker(path.join(dir, markerName), "移除锁标记失败");
  await rmdirIfEmpty(dir, "移除锁目录失败");
}

async function preparePendingLock(lockDir: string, signal?: AbortSignal): Promise<PendingLock> {
  throwIfAborted(signal);
  await mkdirLockParent(lockDir);
  const token = randomBytes(8).toString("hex");
  const tempDir = path.join(path.dirname(lockDir), `.tmp-${process.pid}-${token}`);
  const markerName = ownerMarkerName(process.pid, token);
  try {
    await fsp.mkdir(tempDir);
    await fsp.writeFile(
      path.join(tempDir, markerName),
      JSON.stringify({ pid: process.pid, token }),
      { flag: "wx" },
    );
  } catch (error) {
    try {
      await removeOwnLockDirectory(tempDir, markerName);
    } catch (cleanupError) {
      throw new Error(
        `创建写锁临时目录失败：${messageOf(error)}；清理临时目录失败：${messageOf(cleanupError)}`,
      );
    }
    throw new Error(`创建写锁临时目录失败：${messageOf(error)}`);
  }
  return { lockDir, tempDir, markerName };
}

async function lstatDirectoryOptional(target: string): Promise<boolean | null> {
  try {
    const stat = await fsp.lstat(target);
    return stat.isDirectory();
  } catch (error) {
    if (errorCodeOf(error) === "ENOENT") return null;
    throw error;
  }
}

async function readLockDirNames(lockDir: string): Promise<string[] | undefined> {
  try {
    return await fsp.readdir(lockDir);
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "ENOENT") return undefined;
    if (code === "ENOTDIR") throw new Error(`写锁路径不是目录：${lockDir}`);
    throw new Error(`读取写锁目录失败：${messageOf(error)}`);
  }
}

async function removeStaleLockMarker(lockDir: string, marker: string): Promise<void> {
  const pid = ownerPidOf(marker);
  if (pid === null || isProcessAlive(pid)) return;
  await unlinkMarker(path.join(lockDir, marker), "清理过期锁标记失败");
  await rmdirIfEmpty(lockDir, "清理过期写锁目录失败");
}

async function clearStaleLockDirectory(lockDir: string): Promise<void> {
  const names = await readLockDirNames(lockDir);
  if (names === undefined) return;
  if (names.length === 0) {
    await rmdirIfEmpty(lockDir, "清理空写锁目录失败");
    return;
  }
  if (names.length === 1) await removeStaleLockMarker(lockDir, names[0]!);
}

function isContentionRenameError(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EBUSY" || code === "ENOTDIR") {
    return true;
  }
  return process.platform === "win32" && (code === "EPERM" || code === "EACCES");
}

async function probeLockPath(
  pending: PendingLock,
  renameError: unknown,
): Promise<boolean> {
  let present: boolean | null;
  try {
    present = await lstatDirectoryOptional(pending.lockDir);
  } catch (error) {
    throw new Error(`检查写锁路径失败：${messageOf(error)}`);
  }
  if (present === false) throw new Error(`写锁路径不是目录：${pending.lockDir}`);
  if (present === null) {
    if (isContentionRenameError(renameError)) return false;
    throw new Error(`获取写锁失败：${messageOf(renameError)}`);
  }
  if (!isContentionRenameError(renameError)) {
    throw new Error(`获取写锁失败：${messageOf(renameError)}`);
  }
  await clearStaleLockDirectory(pending.lockDir);
  return false;
}

async function tryRenameToLock(pending: PendingLock): Promise<boolean> {
  try {
    await fsp.rename(pending.tempDir, pending.lockDir);
    return true;
  } catch (error) {
    return probeLockPath(pending, error);
  }
}

function appendCleanupFailure(error: unknown, cleanupError: unknown): never {
  const suffix = `；清理临时锁目录失败：${messageOf(cleanupError)}`;
  if (error instanceof Error) {
    error.message = `${error.message}${suffix}`;
    throw error;
  }
  throw new Error(`${messageOf(error)}${suffix}`);
}

function assertWaitActive(lockDir: string, signal: AbortSignal | undefined, budget: WaitBudget): void {
  throwIfAborted(signal);
  if (Date.now() >= budget.deadline) throw lockTimeoutError(lockDir, budget.timeoutMs);
}

async function waitForLockAcquisition(
  pending: PendingLock,
  signal: AbortSignal | undefined,
  budget: WaitBudget,
): Promise<void> {
  for (;;) {
    assertWaitActive(pending.lockDir, signal, budget);
    if (await tryRenameToLock(pending)) return;
    const remaining = budget.deadline - Date.now();
    if (remaining <= 0) throw lockTimeoutError(pending.lockDir, budget.timeoutMs);
    await abortableSleep(Math.min(LOCK_RETRY_MS, remaining), signal);
  }
}

async function acquireFileLock(
  pending: PendingLock,
  signal: AbortSignal | undefined,
  budget: WaitBudget,
): Promise<() => Promise<void>> {
  try {
    await waitForLockAcquisition(pending, signal, budget);
  } catch (error) {
    try {
      await removeOwnLockDirectory(pending.tempDir, pending.markerName);
    } catch (cleanupError) {
      appendCleanupFailure(error, cleanupError);
    }
    throw error;
  }
  if (signal?.aborted) {
    await removeOwnLockDirectory(pending.lockDir, pending.markerName);
    throw signalAbortError(signal);
  }
  return async () => {
    await removeOwnLockDirectory(pending.lockDir, pending.markerName);
  };
}

function waitForTurn(
  previous: Promise<void>,
  signal: AbortSignal | undefined,
  budget: WaitBudget,
  lockDir: string,
): Promise<void> {
  const remaining = budget.deadline - Date.now();
  if (signal?.aborted) return Promise.reject(signalAbortError(signal));
  if (remaining <= 0) return Promise.reject(lockTimeoutError(lockDir, budget.timeoutMs));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    const onAbort = (): void => settle(() => reject(signalAbortError(signal)));
    timer = setTimeout(
      () => settle(() => reject(lockTimeoutError(lockDir, budget.timeoutMs))),
      remaining,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    previous.then(
      () => settle(resolve),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

async function withProcessQueue<T>(
  key: string,
  signal: AbortSignal | undefined,
  budget: WaitBudget,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = queueTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  queueTails.set(key, tail);
  const cleanup = (): void => {
    if (queueTails.get(key) === tail) queueTails.delete(key);
  };
  try {
    await waitForTurn(previous, signal, budget, key);
  } catch (error) {
    release();
    void tail.then(cleanup);
    throw error;
  }
  try {
    return await fn();
  } finally {
    release();
    void tail.then(cleanup);
  }
}

/**
 * 在同一 `root` 下按 `key` 串行执行跨进程写操作。
 * `signal` 取消等待并抛出既有取消错误；未提供 signal 时等待也受
 * `ASG_WRITE_LOCK_TIMEOUT_MS`（默认 30s）上限约束。
 * 已进入 `fn` 后的取消由 `fn` 自行处理并清理。
 */
export async function withWriteLock<T>(
  root: string,
  key: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  const lockDir = lockDirectoryPath(root, key);
  const budget = createWaitBudget();
  return withProcessQueue(lockDir, signal, budget, async () => {
    const pending = await preparePendingLock(lockDir, signal);
    const release = await acquireFileLock(pending, signal, budget);
    try {
      return await fn();
    } finally {
      await release();
    }
  });
}
