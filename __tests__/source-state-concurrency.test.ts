import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createSourceState } from "../src/sources/state.js";

const TSX_CLI = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const WORKER_PATH = fileURLToPath(new URL("./source-state-worker.ts", import.meta.url));
const WORKER_TIMEOUT_MS = 15_000;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDbPath(): string {
  const root = mkdtempSync(join(tmpdir(), "asg-source-state-process-"));
  roots.push(root);
  return join(root, "state.sqlite");
}

function workerArgs(args: string[]): string[] {
  return [TSX_CLI, WORKER_PATH, ...args];
}

function runWorker<T>(args: string[]): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, workerArgs(args), { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`子进程超时：${args.join(" ")}\n${stderr}`));
    }, WORKER_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`子进程失败(${String(code)})：${args.join(" ")}\n${stderr || stdout}`));
        return;
      }
      const last = stdout.trim().split("\n").at(-1) ?? "{}";
      resolve(JSON.parse(last) as T);
    });
  });
}

interface ReadyWorker {
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  done: Promise<void>;
}

function spawnReadyWorker(args: string[], label: string): ReadyWorker {
  const child = spawn(process.execPath, workerArgs(args), { stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let readySettled = false;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  let resolveDone!: () => void;
  let rejectDone!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const failReady = (err: Error): void => {
    if (readySettled) return;
    readySettled = true;
    rejectReady(err);
  };
  const timer = setTimeout(() => {
    const err = new Error(`子进程超时：${label}\n${stderr}`);
    child.kill("SIGKILL");
    failReady(err);
    rejectDone(err);
  }, WORKER_TIMEOUT_MS);
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
    if (!readySettled && stdout.includes('"ready":true')) {
      readySettled = true;
      resolveReady();
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  child.on("error", (err) => {
    clearTimeout(timer);
    failReady(err);
    rejectDone(err);
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (code !== 0) {
      const err = new Error(`子进程失败(${String(code)})：${label}\n${stderr || stdout}`);
      failReady(err);
      rejectDone(err);
      return;
    }
    failReady(new Error(`子进程未就绪即退出：${label}`));
    resolveDone();
  });
  return { child, ready, done };
}

function spawnRace(path: string, account: string, role: string, now: number): ReadyWorker {
  return spawnReadyWorker(["race", path, account, role, String(now)], role);
}

describe("SourceState 多进程并发与重启", () => {
  it("多进程轮询游标原子递增，无丢失且重启后延续", async () => {
    const path = tempDbPath();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        runWorker<{ starts: string[] }>(["orders", path, "shared", "8"])),
    );
    const starts = results.flatMap((result) => result.starts);
    expect(starts).toHaveLength(40);
    const counts: Record<string, number> = { a: 0, b: 0, c: 0, d: 0 };
    for (const start of starts) counts[start] = (counts[start] ?? 0) + 1;
    expect(counts).toEqual({ a: 10, b: 10, c: 10, d: 10 });

    const state = createSourceState({ path });
    // 已消耗 40 次游标，下一请求回到初始偏移。
    expect(state.order("shared", ["a", "b", "c", "d"], 1)[0]).toBe("a");
    state.close();
  }, 30_000);

  it("多进程并发预扣无超额无丢失，重启后耗尽状态保持", async () => {
    const path = tempDbPath();
    const now = Date.parse("2026-07-01T00:00:00.000Z");
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        runWorker<{ successes: number }>([
          "reserve-spam",
          path,
          "shared-acct",
          "17",
          "10",
          String(now),
        ])),
    );
    const successes = results.reduce((sum, result) => sum + result.successes, 0);
    expect(successes).toBe(17);

    const policy = {
      account: "shared-acct",
      limit: 17,
      period: "once" as const,
      retryMs: 60_000,
      units: 1,
      unit: "request",
    };
    const state = createSourceState({ path, now: () => now });
    expect(state.status(policy)).toEqual({
      available: false,
      used: 17,
      reason: "quota_exhausted",
    });
    expect(state.reserve(policy)).toBeUndefined();
    state.close();

    const restarted = createSourceState({ path, now: () => now });
    expect(restarted.status(policy)).toEqual({
      available: false,
      used: 17,
      reason: "quota_exhausted",
    });
    restarted.close();
  }, 30_000);

  it("进程未结算即退出时保留预扣，明确耗尽跨进程重启保持", async () => {
    const path = tempDbPath();
    const now = Date.parse("2026-07-02T00:00:00.000Z");
    const hold = await runWorker<{ reserved: boolean }>([
      "hold",
      path,
      "crash-acct",
      String(now),
    ]);
    expect(hold.reserved).toBe(true);

    const state = createSourceState({ path, now: () => now });
    const crashPolicy = {
      account: "crash-acct",
      limit: 10,
      period: "once" as const,
      retryMs: 60_000,
      units: 1,
      unit: "request",
    };
    expect(state.status(crashPolicy)).toEqual({ available: true, used: 1 });
    const settle = state.reserve(crashPolicy);
    expect(settle).toBeTypeOf("function");
    settle!({});
    expect(state.status(crashPolicy)).toEqual({ available: true, used: 2 });
    state.close();

    const exhausted = await runWorker<{ exhausted: boolean }>([
      "exhaust",
      path,
      "exhaust-acct",
      String(now),
      "60000",
    ]);
    expect(exhausted.exhausted).toBe(true);
    const restarted = createSourceState({ path, now: () => now });
    const exhaustPolicy = {
      account: "exhaust-acct",
      limit: 10,
      period: "once" as const,
      retryMs: 60_000,
      units: 1,
      unit: "request",
    };
    expect(restarted.status(exhaustPolicy)).toEqual({
      available: false,
      used: 1,
      retryAt: now + 60_000,
      reason: "quota_exhausted",
    });
    restarted.close();
  }, 30_000);

  it("跨进程并发结算：成功反馈不覆盖明确耗尽，用量增量不丢失", async () => {
    const path = tempDbPath();
    const now = Date.parse("2026-07-03T00:00:00.000Z");
    const exhaust = spawnRace(path, "race-acct", "exhaust", now);
    const success = spawnRace(path, "race-acct", "success", now);
    await Promise.all([exhaust.ready, success.ready]);
    // 两个进程都已预扣后同时放行结算，覆盖两种先后顺序。
    exhaust.child.stdin.end("go\n");
    success.child.stdin.end("go\n");
    await Promise.all([exhaust.done, success.done]);

    const state = createSourceState({ path, now: () => now });
    const policy = {
      account: "race-acct",
      limit: 100,
      period: "once" as const,
      retryMs: 60_000,
      units: 1,
      unit: "request",
    };
    expect(state.status(policy)).toEqual({
      available: false,
      used: 3,
      retryAt: now + 60_000,
      reason: "quota_exhausted",
    });
    state.close();
  }, 30_000);

  it("预占在获得写事务锁后读取时钟，等待跨期不会写回旧周期", async () => {
    const path = tempDbPath();
    const marker = join(dirname(path), "released");
    const jan = Date.parse("2026-01-31T23:59:59.000Z");
    const feb = Date.parse("2026-02-01T00:00:01.000Z");
    const state = createSourceState({
      path,
      now: () => (existsSync(marker) ? feb : jan),
    });
    const lock = spawnReadyWorker(
      ["lock", path, marker, "150"],
      "lock",
    );
    await lock.ready;
    const policy = {
      account: "boundary",
      limit: 1,
      period: "monthly" as const,
      retryMs: 60_000,
      units: 1,
      unit: "request",
    };
    const settle = state.reserve(policy);
    await lock.done;
    expect(settle).toBeTypeOf("function");
    expect(state.status(policy)).toEqual({
      available: false,
      used: 1,
      retryAt: Date.parse("2026-03-01T00:00:00.000Z"),
      reason: "quota_exhausted",
    });
    expect(state.reserve(policy)).toBeUndefined();
    settle!({ used: 1 });
    state.close();
  }, 30_000);
});
