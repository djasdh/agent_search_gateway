import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensurePersisted, readInstalledAdapter } from "../../src/extensions/adapter-install.js";
import {
  installExtension,
  removeExtension,
  type InstallDeps,
} from "../../src/extensions/install.js";
import { withWriteLock } from "../../src/extensions/write-lock.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const WRITE_LOCK_URL = pathToFileURL(
  path.join(REPO_ROOT, "src", "extensions", "write-lock.ts"),
).href;
const ADAPTER_INSTALL_URL = pathToFileURL(
  path.join(REPO_ROOT, "src", "extensions", "adapter-install.ts"),
).href;

const tempDirs: string[] = [];

interface WorkerResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface RunningWorker {
  child: ChildProcessWithoutNullStreams;
  done: Promise<WorkerResult>;
}

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-adapter-lock-"));
  tempDirs.push(dir);
  return dir;
}

function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function writeText(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function workerScript(root: string, name: string, body: string): string {
  const file = path.join(root, name);
  writeText(file, body);
  return file;
}

function spawnWorker(script: string, args: string[]): RunningWorker {
  const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  }) as unknown as ChildProcessWithoutNullStreams;
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
  const done = new Promise<WorkerResult>((resolve) => {
    child.on("close", (code) => {
      resolve({ code, stdout: stdout.join(""), stderr: stderr.join("") });
    });
  });
  return { child, done };
}

async function runWorker(script: string, args: string[]): Promise<WorkerResult> {
  return spawnWorker(script, args).done;
}

async function waitForFile(file: string, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fs.existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待文件超时：${file}`);
}

async function killWorker(worker: RunningWorker): Promise<void> {
  worker.child.kill("SIGKILL");
  await worker.done;
}

function timerWorker(root: string): string {
  return workerScript(
    root,
    "timer-worker.mts",
    [
      'import fs from "node:fs";',
      `import { withWriteLock } from ${JSON.stringify(WRITE_LOCK_URL)};`,
      "const [root, key, log, name] = process.argv.slice(2);",
      "await withWriteLock(root, key!, async () => {",
      "  fs.appendFileSync(log!, `${name}:start\\n`);",
      "  await new Promise((resolve) => setTimeout(resolve, 120));",
      "  fs.appendFileSync(log!, `${name}:end\\n`);",
      "});",
      "",
    ].join("\n"),
  );
}

function holdWorker(root: string): string {
  return workerScript(
    root,
    "hold-worker.mts",
    [
      'import fs from "node:fs";',
      `import { withWriteLock } from ${JSON.stringify(WRITE_LOCK_URL)};`,
      "const [root, key, marker] = process.argv.slice(2);",
      "setInterval(() => {}, 1000);",
      "await withWriteLock(root, key!, async () => {",
      "  fs.writeFileSync(marker!, String(process.pid));",
      "  await new Promise(() => {});",
      "});",
      "",
    ].join("\n"),
  );
}

function holdTimedWorker(root: string): string {
  return workerScript(
    root,
    "hold-timed-worker.mts",
    [
      'import fs from "node:fs";',
      `import { withWriteLock } from ${JSON.stringify(WRITE_LOCK_URL)};`,
      "const [root, key, marker, holdMs] = process.argv.slice(2);",
      "await withWriteLock(root, key!, async () => {",
      "  fs.writeFileSync(marker!, String(process.pid));",
      "  await new Promise((resolve) => setTimeout(resolve, Number(holdMs)));",
      "});",
      "",
    ].join("\n"),
  );
}

function stressWorker(root: string): string {
  return workerScript(
    root,
    "stress-worker.mts",
    [
      'import fs from "node:fs/promises";',
      `import { withWriteLock } from ${JSON.stringify(WRITE_LOCK_URL)};`,
      "const [root, key, rounds] = process.argv.slice(2);",
      'const active = `${root}/active`;',
      "try {",
      "  for (let i = 0; i < Number(rounds); i += 1) {",
      "    await withWriteLock(root!, key!, async () => {",
      '      await fs.writeFile(active, "", { flag: "wx" });',
      "      await fs.unlink(active);",
      "    });",
      "  }",
      '  process.stdout.write(JSON.stringify({ ok: true }));',
      "} catch (error) {",
      "  process.stdout.write(JSON.stringify({",
      "    ok: false,",
      "    name: error && error.name ? error.name : null,",
      "    code: error && error.code ? error.code : null,",
      "    message: error instanceof Error ? error.message : String(error),",
      "  }));",
      "  process.exitCode = 1;",
      "}",
      "",
    ].join("\n"),
  );
}

function ensureWorker(root: string): string {
  return workerScript(
    root,
    "ensure-worker.mts",
    [
      `import { ensurePersisted } from ${JSON.stringify(ADAPTER_INSTALL_URL)};`,
      "const [root, targetJson] = process.argv.slice(2);",
      "try {",
      "  const result = await ensurePersisted(root!, JSON.parse(targetJson!));",
      "  process.stdout.write(JSON.stringify({",
      "    ok: true, changed: result.changed, version: result.receipt.version,",
      "    packageSha256: result.receipt.packageSha256,",
      "    id: result.receipt.id, repository: result.receipt.repository,",
      "  }));",
      "} catch (error) {",
      "  process.stdout.write(JSON.stringify({",
      "    ok: false, code: error && error.code ? error.code : null,",
      "    name: error && error.name ? error.name : null,",
      "    message: error instanceof Error ? error.message : String(error),",
      "  }));",
      "  process.exitCode = 2;",
      "}",
      "",
    ].join("\n"),
  );
}

function parseWorkerJson(result: WorkerResult): Record<string, unknown> {
  try {
    return JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    throw new Error(`worker 输出不是 JSON：${result.stdout}\n${result.stderr}`);
  }
}

function lockDirFor(root: string, key: string): string {
  const digest = createHash("sha256").update(key).digest("hex");
  return path.join(root, "data", ".locks", `${digest}.lock`);
}

function assertNoOverlap(lines: string[], expected: number): void {
  let active: string | null = null;
  let started = 0;
  for (const line of lines) {
    const [name, phase] = line.split(":");
    if (phase === "start") {
      expect(active).toBeNull();
      active = name!;
      started += 1;
    } else {
      expect(active).toBe(name);
      active = null;
    }
  }
  expect(active).toBeNull();
  expect(started).toBe(expected);
}

async function waitForStaging(root: string, id: string, timeoutMs = 8_000): Promise<void> {
  const base = path.join(root, "data", "extensions");
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const entries = fs.existsSync(base) ? fs.readdirSync(base) : [];
    if (entries.some((name) => name.startsWith(`.staging-${id}-`))) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待 staging 超时：${id}`);
}

interface RepoOptions {
  id?: string;
  version?: string;
  entry?: string;
}

function writeLocalRepo(dir: string, options: RepoOptions = {}): { id: string; packageSha256: string } {
  const id = options.id ?? "demo-adapter";
  const version = options.version ?? "1.0.0";
  const entryText = options.entry ?? "export const fetch = {};\n";
  const gatewayText = [
    "search:",
    "  sources:",
    "    demo_source:",
    "      type: mcp",
    "      adapter_only: true",
    "      tool: demo_tool",
    "      transport:",
    "        type: stdio",
    "        command: node",
    "        args: [server.mjs]",
    "extensions:",
    `  ${id}:`,
    "    mcp_sources: [demo_source]",
    "",
  ].join("\n");
  const manifestText = `${JSON.stringify({
    id,
    name: "Demo Adapter",
    version,
    api_version: 2,
    provides: ["fetch"],
    entry: "index.mjs",
    services: ["mcp"],
    objects: [{ type: "note", schema: { type: "object" } }],
  })}\n`;
  const adapterText = `${JSON.stringify({
    schema_version: 1,
    id,
    version,
    kind: "extension",
    gateway_min: "0.1.0",
    requires: { commands: ["npx"], credentials: ["DEMO_KEY"] },
    files: {
      "asg-extension.json": sha256(manifestText),
      "index.mjs": sha256(entryText),
      "gateway.yaml": sha256(gatewayText),
    },
  })}\n`;
  const packageSha256 = sha256(adapterText);
  const catalogEntry = {
    adapterId: id,
    platforms: ["demo"],
    objects: ["note"],
    status: "passed",
    version,
    name: "Demo Adapter",
    gatewayMin: "0.1.0",
    packageSha256,
    requires: { commands: ["npx"], credentials: ["DEMO_KEY"] },
    capabilities: [
      { tool: "object", sourceId: id, capability: { type: "note", searchable: false } },
      { tool: "search", sourceId: `gateway.search:${id}`, capability: { category: "general", requiresQuery: true } },
      { tool: "fetch", sourceId: id, capability: { name: "note" } },
    ],
  };
  writeText(
    path.join(dir, "repository.json"),
    `${JSON.stringify({ schema_version: 1, name: "Test Repo", catalog: "catalog/index.json" })}\n`,
  );
  writeText(path.join(dir, "adapters", id, "adapter.json"), adapterText);
  writeText(path.join(dir, "adapters", id, "asg-extension.json"), manifestText);
  writeText(path.join(dir, "adapters", id, "index.mjs"), entryText);
  writeText(path.join(dir, "adapters", id, "gateway.yaml"), gatewayText);
  writeText(path.join(dir, "catalog", "index.json"), `${JSON.stringify([catalogEntry])}\n`);
  return { id, packageSha256 };
}

function writeRepos(root: string, repos: Record<string, string>): void {
  const lines = ["version: 1", "repositories:"];
  for (const [name, dir] of Object.entries(repos)) {
    lines.push(
      `  ${name}:`,
      "    type: local",
      `    path: ${JSON.stringify(dir)}`,
      "    enabled: true",
    );
  }
  writeText(path.join(root, "repositories.yaml"), `${lines.join("\n")}\n`);
}

function extensionRoot(root: string): string {
  return path.join(root, "data", "extensions");
}

function installedEntries(root: string): string[] {
  const dir = extensionRoot(root);
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("write-lock 跨进程互斥与异常释放", () => {
  it("同进程按 key 串行，不同 key 互不阻塞", async () => {
    const root = tempRoot();
    const events: string[] = [];
    const firstTask = withWriteLock(root, "same", async () => {
      events.push("a-start");
      await new Promise((resolve) => setTimeout(resolve, 30));
      events.push("a-end");
      return "a";
    });
    const secondTask = withWriteLock(root, "same", async () => {
      events.push("b-start");
      events.push("b-end");
      return "b";
    });
    const results = await Promise.all([firstTask, secondTask]);
    expect(results).toEqual(["a", "b"]);
    expect(events).toEqual(["a-start", "a-end", "b-start", "b-end"]);
  });

  it("真实多进程同 key 严格互斥，结束顺序不重叠", async () => {
    const root = tempRoot();
    const script = timerWorker(root);
    const log = path.join(root, "events.log");
    const workers = ["w1", "w2", "w3", "w4"].map((name) =>
      runWorker(script, [root, "shared-key", log, name]),
    );
    const results = await Promise.all(workers);
    expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0]);
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    assertNoOverlap(lines, 4);
  });

  it("持锁进程被 SIGKILL 后锁自动释放", async () => {
    const root = tempRoot();
    const marker = path.join(root, "held.marker");
    const worker = spawnWorker(holdWorker(root), [root, "crash-key", marker]);
    await waitForFile(marker);
    await killWorker(worker);
    await expect(
      withWriteLock(root, "crash-key", async () => "released"),
    ).resolves.toBe("released");
  });

  it("空锁目录与死亡 PID 的唯一 owner 标记可安全恢复", async () => {
    const root = tempRoot();
    const emptyLock = lockDirFor(root, "empty-key");
    fs.mkdirSync(emptyLock, { recursive: true });
    await expect(
      withWriteLock(root, "empty-key", async () => {
        expect(fs.existsSync(lockDirFor(root, "empty-key"))).toBe(true);
        return "recovered-empty";
      }),
    ).resolves.toBe("recovered-empty");
    expect(fs.existsSync(emptyLock)).toBe(false);

    const exited = spawn(process.execPath, ["-e", ""]);
    const deadPid = exited.pid!;
    await new Promise((resolve) => exited.on("close", resolve));
    const staleLock = lockDirFor(root, "dead-key");
    fs.mkdirSync(staleLock, { recursive: true });
    writeText(
      path.join(staleLock, `owner-${deadPid}-deadbeef`),
      JSON.stringify({ pid: deadPid, token: "deadbeef" }),
    );
    await expect(
      withWriteLock(root, "dead-key", async () => "recovered-dead"),
    ).resolves.toBe("recovered-dead");
    expect(fs.existsSync(staleLock)).toBe(false);
  });

  it("未知占用文件不会被递归删除，等待可取消", async () => {
    const root = tempRoot();
    const lockDir = lockDirFor(root, "unknown-key");
    fs.mkdirSync(lockDir, { recursive: true });
    const marker = path.join(lockDir, "owner-999999999-deadbeef");
    const foreign = path.join(lockDir, "not-ours.txt");
    writeText(marker, "{}");
    writeText(foreign, "keep");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    const error = await withWriteLock(
      root,
      "unknown-key",
      async () => "never",
      controller.signal,
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect((error as { name?: string }).name).toBe("AbortError");
    expect(fs.readFileSync(foreign, "utf8")).toBe("keep");
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.readdirSync(lockDir).sort()).toEqual(["not-ours.txt", "owner-999999999-deadbeef"]);
  });

  it("任务抛错后锁释放且可再次获取", async () => {
    const root = tempRoot();
    await expect(
      withWriteLock(root, "error-key", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(
      withWriteLock(root, "error-key", async () => "ok"),
    ).resolves.toBe("ok");
  });

  it("12 个真实进程各 75 次高频持锁写入无竞争失败", async () => {
    const root = tempRoot();
    const script = stressWorker(root);
    const results = await Promise.all(
      Array.from({ length: 12 }, () => runWorker(script, [root, "test", "75"])),
    );
    for (const result of results) {
      expect(result.code).toBe(0);
      expect(parseWorkerJson(result)).toMatchObject({ ok: true });
    }
    expect(fs.existsSync(path.join(root, "active"))).toBe(false);
    expect(fs.readdirSync(path.join(root, "data", ".locks"))).toEqual([]);
  }, 60_000);

  it("非目录锁路径立即报错且不删除占用文件", async () => {
    const root = tempRoot();
    const lockPath = lockDirFor(root, "not-dir-key");
    writeText(lockPath, "foreign");
    const error = await withWriteLock(root, "not-dir-key", async () => "never").then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect((error as Error).message).toContain("不是目录");
    expect(fs.readFileSync(lockPath, "utf8")).toBe("foreign");
  });

  it("未知损坏锁目录无 signal 时有界超时且保留内容", async () => {
    const root = tempRoot();
    const lockDir = lockDirFor(root, "damaged-key");
    fs.mkdirSync(lockDir, { recursive: true });
    writeText(path.join(lockDir, "owner-999999999-deadbeef"), "{}");
    writeText(path.join(lockDir, "not-ours.txt"), "keep");
    vi.stubEnv("ASG_WRITE_LOCK_TIMEOUT_MS", "140");
    const error = await withWriteLock(root, "damaged-key", async () => "never").then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ name: "WriteLockTimeoutError", code: "WRITE_LOCK_TIMEOUT" });
    expect(fs.readFileSync(path.join(lockDir, "not-ours.txt"), "utf8")).toBe("keep");
  });

  it("持有者一直不释放时无 signal 按上限超时且不破坏持锁者", async () => {
    const root = tempRoot();
    const marker = path.join(root, "held.marker");
    const worker = spawnWorker(holdWorker(root), [root, "timeout-key", marker]);
    await waitForFile(marker);
    vi.stubEnv("ASG_WRITE_LOCK_TIMEOUT_MS", "160");
    try {
      const started = Date.now();
      const error = await withWriteLock(root, "timeout-key", async () => "never").then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ name: "WriteLockTimeoutError", code: "WRITE_LOCK_TIMEOUT" });
      expect((error as Error).message).toContain("等待写锁超时");
      expect(Date.now() - started).toBeGreaterThanOrEqual(120);
      expect(fs.existsSync(lockDirFor(root, "timeout-key"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await killWorker(worker);
    }
    await expect(withWriteLock(root, "timeout-key", async () => "after")).resolves.toBe("after");
  });

  it("同进程排队无 signal 也受等待上限约束", async () => {
    const root = tempRoot();
    let releaseHolder!: () => void;
    const holder = withWriteLock(root, "queue-key", () => {
      return new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    vi.stubEnv("ASG_WRITE_LOCK_TIMEOUT_MS", "120");
    try {
      const error = await withWriteLock(root, "queue-key", async () => "never").then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ name: "WriteLockTimeoutError", code: "WRITE_LOCK_TIMEOUT" });
    } finally {
      releaseHolder();
      await holder;
    }
  });

  it("等待跨进程锁期间可取消，取消后不执行回调", async () => {
    const root = tempRoot();
    const marker = path.join(root, "held.marker");
    const worker = spawnWorker(holdWorker(root), [root, "abort-key", marker]);
    await waitForFile(marker);
    const controller = new AbortController();
    let ran = false;
    const waiting = withWriteLock(
      root,
      "abort-key",
      async () => {
        ran = true;
      },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 60);
    const error = await waiting.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect((error as { name?: string }).name).toBe("AbortError");
    expect(ran).toBe(false);
    await killWorker(worker);
    await expect(withWriteLock(root, "abort-key", async () => "after")).resolves.toBe("after");
  });
});

describe("ensurePersisted 多点并发与取消", () => {
  it("多进程同时安装同一目标只有一个 changed=true 且无残留", async () => {
    const root = tempRoot();
    const repoDir = path.join(root, "repo");
    const { packageSha256 } = writeLocalRepo(repoDir);
    writeRepos(root, { local: repoDir });
    const script = ensureWorker(root);
    const log = path.join(root, "holder.marker");
    const holder = spawnWorker(holdTimedWorker(root), [
      root,
      "demo-adapter",
      log,
      "450",
    ]);
    await waitForFile(log);
    const target = JSON.stringify("local:demo-adapter");
    const runs = await Promise.all(
      [0, 1, 2, 3].map(() => runWorker(script, [root, target])),
    );
    await holder.done;
    const outcomes = runs.map((run) => parseWorkerJson(run));
    expect(runs.map((run) => run.code)).toEqual([0, 0, 0, 0]);
    expect(outcomes.filter((item) => item.changed === true)).toHaveLength(1);
    expect(outcomes.filter((item) => item.changed === false)).toHaveLength(3);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ id: "demo-adapter", packageSha256 });
    }
    expect(installedEntries(root)).toEqual(["demo-adapter"]);
    const persisted = await readInstalledAdapter(root, "demo-adapter");
    expect(persisted?.receipt.packageSha256).toBe(packageSha256);
  });

  it("不同包争用同一 ID 只一个成功、其余冲突且文件不混合", async () => {
    const root = tempRoot();
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    const a = writeLocalRepo(repoA, { version: "1.0.0", entry: "export const fetch = { a: 1 };\n" });
    const b = writeLocalRepo(repoB, { version: "2.0.0", entry: "export const fetch = { b: 2 };\n" });
    writeRepos(root, { local: repoA, other: repoB });
    const script = ensureWorker(root);
    const runs = await Promise.all([
      runWorker(script, [root, JSON.stringify("local:demo-adapter")]),
      runWorker(script, [root, JSON.stringify("other:demo-adapter")]),
    ]);
    const outcomes = runs.map((run) => parseWorkerJson(run));
    const success = outcomes.filter((item) => item.ok === true);
    const failures = outcomes.filter((item) => item.ok === false);
    expect(success).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ code: "ADAPTER_CONFLICT" });
    expect(success[0]!.changed).toBe(true);
    const winnerSha = success[0]!.packageSha256;
    expect([a.packageSha256, b.packageSha256]).toContain(winnerSha);
    expect(installedEntries(root)).toEqual(["demo-adapter"]);
    const persisted = await readInstalledAdapter(root, "demo-adapter");
    expect(persisted?.receipt.packageSha256).toBe(winnerSha);
    const expectedEntry = winnerSha === a.packageSha256
      ? "export const fetch = { a: 1 };\n"
      : "export const fetch = { b: 2 };\n";
    expect(
      fs.readFileSync(path.join(extensionRoot(root), "demo-adapter", "index.mjs"), "utf8"),
    ).toBe(expectedEntry);
  });

  it("等待提交锁时取消会清理 staging 且不落盘", async () => {
    const root = tempRoot();
    const repoDir = path.join(root, "repo");
    writeLocalRepo(repoDir);
    writeRepos(root, { local: repoDir });
    let releaseHolder!: () => void;
    const holder = withWriteLock(root, "demo-adapter", () => {
      return new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const controller = new AbortController();
    const pending = ensurePersisted(root, "local:demo-adapter", controller.signal);
    await waitForStaging(root, "demo-adapter");
    controller.abort();
    const error = await pending.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect((error as { name?: string }).name).toBe("AbortError");
    expect(installedEntries(root)).toEqual([]);
    releaseHolder();
    await holder;
  });

  it("已取消信号在开始前直接抛取消错误且不写目录", async () => {
    const root = tempRoot();
    const repoDir = path.join(root, "repo");
    writeLocalRepo(repoDir);
    writeRepos(root, { local: repoDir });
    const controller = new AbortController();
    controller.abort();
    const error = await ensurePersisted(root, "local:demo-adapter", controller.signal).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect((error as { name?: string }).name).toBe("AbortError");
    expect(installedEntries(root)).toEqual([]);
  });
});

describe("install.ts 旧 Release 路径共用 ID 锁", () => {
  function releaseDeps(): InstallDeps {
    const manifestText = `${JSON.stringify({
      id: "demo-adapter",
      name: "Demo Release",
      version: "1.0.0",
      api_version: 2,
      provides: ["fetch"],
      entry: "index.mjs",
    })}\n`;
    const entryText = "export const fetch = {};\n";
    const contents: Record<string, string> = {
      "asg-extension.json": manifestText,
      "index.mjs": entryText,
      SHA256SUMS: `${sha256(manifestText)}  asg-extension.json\n${sha256(entryText)}  index.mjs\n`,
    };
    const release = {
      tag_name: "v1.0.0",
      assets: [
        { name: "asg-extension.json", browser_download_url: "https://example.test/asg-extension.json" },
        { name: "index.mjs", browser_download_url: "https://example.test/index.mjs" },
        { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
      ],
    };
    return {
      fetchJson: async () => release,
      download: async (url, dest) => {
        const name = url.split("/").pop()!;
        writeText(dest, contents[name]!);
        return dest;
      },
      sha256File: async (file) => sha256(fs.readFileSync(file, "utf8")),
      random: () => "locktest",
    };
  }

  it("Release 最终提交等待同一 ID 锁", async () => {
    const root = tempRoot();
    const marker = path.join(root, "held.marker");
    const worker = spawnWorker(holdWorker(root), [root, "demo-adapter", marker]);
    await waitForFile(marker);
    let settled = false;
    const installing = installExtension({ root, repo: "owner/demo", deps: releaseDeps() });
    void installing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settled).toBe(false);
    expect(fs.existsSync(path.join(extensionRoot(root), "demo-adapter"))).toBe(false);
    await killWorker(worker);
    const info = await installing;
    expect(info.id).toBe("demo-adapter");
    expect(fs.existsSync(path.join(extensionRoot(root), "demo-adapter", "index.mjs"))).toBe(true);
  });

  it("卸载等待同一 ID 锁", async () => {
    const root = tempRoot();
    const legacy = path.join(extensionRoot(root), "legacy-ext");
    writeText(path.join(legacy, "asg-extension.json"), "{}\n");
    const marker = path.join(root, "held.marker");
    const worker = spawnWorker(holdWorker(root), [root, "legacy-ext", marker]);
    await waitForFile(marker);
    let settled = false;
    const removing = removeExtension(root, "legacy-ext");
    void removing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settled).toBe(false);
    expect(fs.existsSync(legacy)).toBe(true);
    await killWorker(worker);
    await expect(removing).resolves.toEqual({ id: "legacy-ext", removed: true });
    expect(fs.existsSync(legacy)).toBe(false);
    expect(installedEntries(root)).toEqual([]);
  });
});
