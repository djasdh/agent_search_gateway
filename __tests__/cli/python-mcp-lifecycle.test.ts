import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TSX = join(REPO, "node_modules", "tsx", "dist", "cli.mjs");
const CLI = join(REPO, "src", "cli", "asg.ts");
const PYTHON = process.env.ASG_PYTHON?.trim() || "python3";
const PYTHON_TOOL = "python";

// 单个用例在 2 worker 并行运行时给足启动与清理余量。
const TEST_TIMEOUT = 60_000;
const REQUEST_TIMEOUT = 30_000;
const PID_WAIT_TIMEOUT = 20_000;
const EXIT_TIMEOUT = 5_000;
const PID_GONE_TIMEOUT = 5_000;
const COMBINATION_TIMEOUT = 20_000;

type JsonObject = Record<string, unknown>;

interface Rpc {
  child: ChildProcessWithoutNullStreams;
  lines: string[];
  stderr: string[];
  closed: Promise<{ code: number | null }>;
  request(method: string, params?: JsonObject): number;
  notify(method: string, params?: JsonObject): void;
}

const children: ChildProcessWithoutNullStreams[] = [];
const dirs: string[] = [];

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProtocol(line: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (!isRecord(value) || value.jsonrpc !== "2.0") return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function startCli(root: string, cwd: string): Rpc {
  const child = spawn(
    process.execPath,
    [TSX, CLI, "--root", root, "python", "--mcp"],
    {
      cwd,
      env: { ...process.env, ASG_PYTHON: PYTHON },
      stdio: "pipe",
      detached: process.platform !== "win32",
    },
  );
  children.push(child);
  const lines: string[] = [];
  const stderr: string[] = [];
  let nextId = 1;

  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.trim()) lines.push(line);
  });
  child.stderr.on("data", (chunk) => {
    stderr.push(String(chunk));
  });
  const closed = new Promise<{ code: number | null }>((done) => {
    child.once("close", (code) => done({ code }));
  });

  const write = (message: JsonObject): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const request = (method: string, params: JsonObject = {}): number => {
    const id = nextId++;
    write({ id, method, params });
    return id;
  };
  const notify = (method: string, params: JsonObject = {}): void => {
    write({ method, params });
  };
  return { child, lines, stderr, closed, request, notify };
}

async function waitMessage(
  rpc: Rpc,
  id: number,
  timeoutMs = REQUEST_TIMEOUT,
): Promise<JsonObject> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = rpc.lines
      .map(parseProtocol)
      .find((message) => message?.id === id);
    if (found) return found;
    if (rpc.child.exitCode !== null || rpc.child.signalCode !== null) {
      throw new Error(
        `CLI 提前退出 code=${rpc.child.exitCode}; stderr=${rpc.stderr.join("")}`,
      );
    }
    await sleep(25);
  }
  throw new Error(`等待响应 ${id} 超时；stderr=${rpc.stderr.join("")}`);
}

async function initialize(rpc: Rpc): Promise<void> {
  const initId = rpc.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "asg-python-lifecycle-test", version: "1.0.0" },
  });
  const init = await waitMessage(rpc, initId);
  if (init.error) {
    throw new Error(`initialize 失败: ${JSON.stringify(init.error)}`);
  }
  rpc.notify("notifications/initialized");
}

function sendPythonCall(rpc: Rpc, code: string): number {
  return rpc.request("tools/call", {
    name: PYTHON_TOOL,
    arguments: { code },
  });
}

function workspace(): { root: string; work: string } {
  const parent = mkdtempSync(join(tmpdir(), "asg-python-mcp-"));
  dirs.push(parent);
  const root = join(parent, "root");
  const work = join(parent, "work");
  mkdirSync(root);
  mkdirSync(work);
  return { root, work };
}

function longCode(pidFile: string): string {
  return [
    "import os, pathlib, time",
    `pathlib.Path(${JSON.stringify(pidFile)}).write_text(str(os.getpid()))`,
    "time.sleep(60)",
  ].join("\n");
}

async function waitPid(
  file: string,
  child: ChildProcessWithoutNullStreams,
): Promise<number> {
  const deadline = Date.now() + PID_WAIT_TIMEOUT;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`CLI 提前退出 code=${child.exitCode}`);
    }
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8").trim();
      if (/^\d+$/.test(text)) return Number(text);
    }
    await sleep(25);
  }
  throw new Error(`等待长脚本 PID 超时: ${file}`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number): Promise<boolean> {
  const deadline = Date.now() + PID_GONE_TIMEOUT;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await sleep(25);
  }
  return !alive(pid);
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, fail) => {
      const timer = setTimeout(() => fail(new Error(`${label} 超时`)), ms);
      timer.unref();
    }),
  ]);
}

afterEach(() => {
  for (const child of children.splice(0)) {
    if (!child.pid) continue;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // 进程已退出
      }
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("asg python --mcp 生命周期", () => {
  it(
    "stdin EOF 终止运行中的长脚本并及时正常退出，stdout 全是协议消息",
    { timeout: TEST_TIMEOUT },
    async () => {
      const { root, work } = workspace();
      const rpc = startCli(root, work);
      await initialize(rpc);

      const pidFile = join(work, "long.pid");
      sendPythonCall(rpc, longCode(pidFile));
      const pid = await waitPid(pidFile, rpc.child);

      const started = Date.now();
      rpc.child.stdin.end();
      const exit = await withTimeout(
        rpc.closed,
        EXIT_TIMEOUT,
        "stdin EOF 后 CLI 退出",
      );
      expect(exit.code).toBe(0);
      expect(Date.now() - started).toBeLessThan(EXIT_TIMEOUT);
      expect(await waitDead(pid)).toBe(true);
      expect(rpc.lines.length).toBeGreaterThan(0);
      for (const line of rpc.lines) {
        expect(parseProtocol(line), line).toBeTruthy();
      }
    },
  );

  it(
    "notifications/cancelled 终止长脚本后同会话下一次调用成功",
    { timeout: TEST_TIMEOUT },
    async () => {
      const { root, work } = workspace();
      const rpc = startCli(root, work);
      await initialize(rpc);

      const pidFile = join(work, "cancelled.pid");
      const cancelledId = sendPythonCall(rpc, longCode(pidFile));
      const pid = await waitPid(pidFile, rpc.child);

      rpc.notify("notifications/cancelled", {
        requestId: cancelledId,
        reason: "测试主动取消",
      });
      expect(await waitDead(pid)).toBe(true);

      const nextId = sendPythonCall(rpc, 'print("after-cancel")');
      const next = await waitMessage(rpc, nextId);
      expect(next.error).toBeUndefined();
      expect(JSON.stringify(next.result)).toContain("after-cancel");

      rpc.child.stdin.end();
      const exit = await withTimeout(
        rpc.closed,
        EXIT_TIMEOUT,
        "取消后 CLI 退出",
      );
      expect(exit.code).toBe(0);
    },
  );

  it("--mcp 与 -c/--json 等参数组合被拒绝", { timeout: TEST_TIMEOUT }, () => {
    const { root, work } = workspace();
    const cases = [
      ["python", "--mcp", "-c", "print(1)"],
      ["--json", "python", "--mcp"],
      ["--jsonl", "python", "--mcp"],
      ["python", "--mcp", "-"],
    ];
    for (const args of cases) {
      const result = spawnSync(
        process.execPath,
        [TSX, CLI, "--root", root, ...args],
        {
          cwd: work,
          env: { ...process.env, ASG_PYTHON: PYTHON },
          encoding: "utf8",
          timeout: COMBINATION_TIMEOUT,
        },
      );
      expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBeGreaterThan(0);
    }
  });
});
