import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSupervisor } from "../../src/cli/runtime/supervisor.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const unixIt = process.platform === "win32" ? it.skip : it;

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asg-supervisor-"));
  tempDirs.push(root);
  return root;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function startHealthServer(): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return `http://127.0.0.1:${port}/`;
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function waitForText(file: string, text: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(text)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`等待日志超时：${text}`);
}

function readLines(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function writeServer(root: string): string {
  const file = path.join(root, "server.mjs");
  fs.writeFileSync(
    file,
    `import http from "node:http";
const port = Number(process.argv[2]);
const lifetimeMs = Number(process.argv[3] || 0);
http.createServer((_req, res) => {
  res.writeHead(200);
  res.end("ok");
}).listen(port, "127.0.0.1");
if (lifetimeMs > 0) setTimeout(() => process.exit(0), lifetimeMs);
else setInterval(() => {}, 1000);
`,
    "utf8",
  );
  return file;
}

function writeSignalWorker(root: string): string {
  const file = path.join(root, "signal-worker.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
const marker = process.argv[2];
const name = process.argv[3];
const mode = process.argv[4] || "ignore";
const record = (line) => fs.appendFileSync(marker, line + "\\n");
process.on("SIGTERM", () => {
  record("term " + name);
  if (mode === "exit") process.exit(0);
});
record("ready " + name);
setInterval(() => {}, 1000);
`,
    "utf8",
  );
  return file;
}

function writeGroupWorker(root: string, marker: string): string {
  const file = path.join(root, "group-worker.mjs");
  const childCode = `const fs = require("node:fs");
process.on("SIGTERM", () => {
  fs.appendFileSync(${JSON.stringify(marker)}, "SIGTERM\\n");
  process.exit(0);
});
fs.appendFileSync(${JSON.stringify(marker)}, "ready\\n");
setTimeout(() => process.exit(0), 5000);
setInterval(() => {}, 1000);`;
  fs.writeFileSync(
    file,
    `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { stdio: "ignore" });
setInterval(() => {}, 1000);
`,
    "utf8",
  );
  return file;
}

function writeLaunch(root: string, services: unknown[]): void {
  const runtime = path.join(root, "data", "runtime");
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, "launch.json"), JSON.stringify({ services }), "utf8");
}

interface HarnessOverrides {
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  stopGraceMs?: number;
  monitorIntervalMs?: number;
}

async function runHarness(
  root: string,
  assertion: (
    done: Promise<number>,
    logFile: string,
    settled: () => boolean,
    abort: () => void,
  ) => Promise<void>,
  overrides: HarnessOverrides = {},
): Promise<number> {
  const controller = new AbortController();
  let finished = false;
  const done = runSupervisor(root, {
    healthTimeoutMs: 1_500,
    healthIntervalMs: 25,
    stopGraceMs: 250,
    monitorIntervalMs: 25,
    ...overrides,
    shutdownSignal: controller.signal,
  }).finally(() => {
    finished = true;
  });
  const logFile = path.join(root, "data", "logs", "supervisor.log");
  let assertionError: unknown;
  try {
    await assertion(done, logFile, () => finished, () => controller.abort());
  } catch (error) {
    assertionError = error;
  }
  controller.abort();
  const code = await done;
  if (assertionError) throw assertionError;
  return code;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map(closeServer));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("supervisor 可选服务", () => {
  it("托管 SearXNG 不继承网关密钥，保留自身启动参数", async () => {
    vi.stubEnv("EXA_API_KEY", "fixture-only");
    const root = tempRoot();
    const port = await freePort();
    const server = writeServer(root);
    fs.appendFileSync(server, `
      if (!process.env.EXA_API_KEY && !process.env.TAVILY_API_KEY && process.env.SEARXNG_SETTINGS_PATH === 'fixture.yml')
        console.log('isolated-env');
    `);
    writeLaunch(root, [{ name: "searxng", cwd: root, command: [process.execPath, server, String(port)],
      env: { TAVILY_API_KEY: "old-launch-value", SEARXNG_SETTINGS_PATH: "fixture.yml" },
      health: `http://127.0.0.1:${port}/` }]);
    await runHarness(root, async () => {
      await waitForText(path.join(root, "data/logs/searxng.log"), "isolated-env");
      expect(process.env.EXA_API_KEY).toBe("fixture-only");
    });
  });

  it("可选服务无法 spawn 时继续启动必需服务且只降级一次", async () => {
    const root = tempRoot();
    const port = await freePort();
    const server = writeServer(root);
    writeLaunch(root, [
      {
        name: "flaresolverr",
        command: [path.join(root, "missing-binary")],
        cwd: root,
        health: `http://127.0.0.1:${port}/`,
        required: false,
      },
      {
        name: "gateway",
        command: [process.execPath, server, String(port)],
        cwd: root,
        health: `http://127.0.0.1:${port}/health`,
      },
    ]);

    const code = await runHarness(root, async (_done, logFile, settled) => {
      await waitForText(logFile, "进入监督模式");
      expect(settled()).toBe(false);
      const log = fs.readFileSync(logFile, "utf8");
      expect(log).toContain("1/2 个服务就绪，进入监督模式");
      expect(log).toContain("启动失败");
      expect(countOccurrences(log, "可选服务已降级")).toBe(1);
      expect(log).not.toContain("健康检查超时");
      expect(log).toContain("[gateway] 健康检查通过");
    });
    expect(code).toBe(0);
  });

  it("可选服务启动后立即退出时只降级一次", async () => {
    const root = tempRoot();
    const port = await freePort();
    const server = writeServer(root);
    writeLaunch(root, [
      {
        name: "flaresolverr",
        command: [process.execPath, "-e", "process.exit(1)"],
        cwd: root,
        health: `http://127.0.0.1:${port}/`,
        required: false,
      },
      {
        name: "gateway",
        command: [process.execPath, server, String(port)],
        cwd: root,
        health: `http://127.0.0.1:${port}/health`,
      },
    ]);

    const code = await runHarness(root, async (_done, logFile) => {
      await waitForText(logFile, "进入监督模式");
      const log = fs.readFileSync(logFile, "utf8");
      expect(log).toContain("1/2 个服务就绪，进入监督模式");
      expect(log).toContain("[flaresolverr] 意外退出");
      expect(countOccurrences(log, "可选服务已降级")).toBe(1);
      expect(log).not.toContain("健康检查超时");
    });
    expect(code).toBe(0);
  });

  it("单个可选服务在启动期退出时仍进入监督模式", async () => {
    const root = tempRoot();
    const port = await freePort();
    writeLaunch(root, [
      {
        name: "flaresolverr",
        command: [process.execPath, "-e", "process.exit(1)"],
        cwd: root,
        health: `http://127.0.0.1:${port}/`,
        required: false,
      },
    ]);

    const code = await runHarness(root, async (_done, logFile, settled) => {
      await waitForText(logFile, "进入监督模式");
      expect(settled()).toBe(false);
      const log = fs.readFileSync(logFile, "utf8");
      expect(log).toContain("0/1 个服务就绪，进入监督模式");
      expect(countOccurrences(log, "可选服务已降级")).toBe(1);
      expect(log).not.toContain("开始停止所有服务");
    });
    expect(code).toBe(0);
  });

  it("可选服务健康超时后主动停止且不误报意外退出", async () => {
    const root = tempRoot();
    const requiredPort = await freePort();
    const optionalPort = await freePort();
    const server = writeServer(root);
    writeLaunch(root, [
      {
        name: "flaresolverr",
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        cwd: root,
        health: `http://127.0.0.1:${optionalPort}/`,
        required: false,
      },
      {
        name: "gateway",
        command: [process.execPath, server, String(requiredPort)],
        cwd: root,
        health: `http://127.0.0.1:${requiredPort}/health`,
      },
    ]);

    const code = await runHarness(root, async (_done, logFile) => {
      await waitForText(logFile, "进入监督模式", 8_000);
      const log = fs.readFileSync(logFile, "utf8");
      expect(log).toContain("1/2 个服务就绪，进入监督模式");
      expect(log).toContain("健康检查超时");
      expect(log).toContain("[flaresolverr] 已按要求停止");
      expect(log).not.toContain("意外退出");
      expect(countOccurrences(log, "可选服务已降级")).toBe(1);
    });
    expect(code).toBe(0);
  });

  it("可选服务健康后崩溃时仍报告意外退出且不停止整栈", async () => {
    const root = tempRoot();
    const requiredPort = await freePort();
    const optionalPort = await freePort();
    const server = writeServer(root);
    writeLaunch(root, [
      {
        name: "flaresolverr",
        command: [process.execPath, server, String(optionalPort), "1000"],
        cwd: root,
        health: `http://127.0.0.1:${optionalPort}/`,
        required: false,
      },
      {
        name: "gateway",
        command: [process.execPath, server, String(requiredPort)],
        cwd: root,
        health: `http://127.0.0.1:${requiredPort}/health`,
      },
    ]);

    const code = await runHarness(root, async (_done, logFile, settled) => {
      await waitForText(logFile, "进入监督模式");
      expect(fs.readFileSync(logFile, "utf8")).toContain("2/2 个服务就绪，进入监督模式");
      await waitForText(logFile, "[flaresolverr] 意外退出");
      expect(settled()).toBe(false);
      const log = fs.readFileSync(logFile, "utf8");
      expect(countOccurrences(log, "可选服务已降级")).toBe(1);
    });
    expect(code).toBe(0);
  });
});

describe("supervisor 运行与停止", () => {
  it("未配置健康检查的持续运行服务计入就绪汇总", async () => {
    const root = tempRoot();
    writeLaunch(root, [
      {
        name: "worker",
        command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        cwd: root,
      },
    ]);

    const code = await runHarness(root, async (_done, logFile, settled) => {
      await waitForText(logFile, "进入监督模式");
      expect(settled()).toBe(false);
      const log = fs.readFileSync(logFile, "utf8");
      expect(log).toContain("1/1 个服务就绪，进入监督模式");
      expect(log).not.toContain("0/1 个服务");
    });
    expect(code).toBe(0);
  });

  it("已在运行的外部服务跳过启动并在停止时保留", async () => {
    const root = tempRoot();
    const healthUrl = await startHealthServer();
    const marker = path.join(root, "spawned.marker");
    writeLaunch(root, [
      {
        name: "external",
        command: [
          process.execPath,
          "-e",
          `require("fs").writeFileSync(${JSON.stringify(marker)}, "spawned")`,
        ],
        cwd: root,
        health: healthUrl,
      },
    ]);

    const code = await runHarness(root, async (_done, logFile, settled) => {
      await waitForText(logFile, "进入监督模式");
      expect(settled()).toBe(false);
      const log = fs.readFileSync(logFile, "utf8");
      expect(log).toContain("[external] 已在运行");
      expect(log).toContain("跳过启动并纳入监督");
      expect(log).toContain("1/1 个服务就绪，进入监督模式");
      expect(log).not.toContain("[external] 启动：");
    });
    expect(code).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    const response = await fetch(healthUrl);
    expect(response.status).toBe(200);
    await response.text();
  });

  unixIt("并行等待各服务停止宽限期且每个服务只收到一次终止信号", async () => {
    const root = tempRoot();
    const worker = writeSignalWorker(root);
    const marker = path.join(root, "parallel.marker");
    writeLaunch(root, [
      {
        name: "alpha",
        command: [process.execPath, worker, marker, "alpha"],
        cwd: root,
      },
      {
        name: "beta",
        command: [process.execPath, worker, marker, "beta"],
        cwd: root,
      },
    ]);

    const code = await runHarness(
      root,
      async (_done, logFile, settled) => {
        await waitForText(logFile, "进入监督模式");
        await waitForText(marker, "ready alpha");
        await waitForText(marker, "ready beta");
        expect(settled()).toBe(false);
        expect(fs.readFileSync(logFile, "utf8")).toContain("2/2 个服务就绪，进入监督模式");
      },
      { stopGraceMs: 800 },
    );
    expect(code).toBe(0);
    const lines = readLines(marker);
    expect(lines.filter((line) => line === "term alpha")).toEqual(["term alpha"]);
    expect(lines.filter((line) => line === "term beta")).toEqual(["term beta"]);
    const log = fs.readFileSync(path.join(root, "data", "logs", "supervisor.log"), "utf8");
    expect(log).toContain("2 个进程未在");
  });

  unixIt("健康超时停止尚未结束时重复停止不会再次发送信号", async () => {
    const root = tempRoot();
    const worker = writeSignalWorker(root);
    const marker = path.join(root, "timeout-stop.marker");
    const port = await freePort();
    writeLaunch(root, [
      {
        name: "flaresolverr",
        command: [process.execPath, worker, marker, "flaresolverr"],
        cwd: root,
        health: `http://127.0.0.1:${port}/`,
        required: false,
      },
    ]);

    const code = await runHarness(
      root,
      async (done, _logFile, _settled, abort) => {
        await waitForText(marker, "ready flaresolverr");
        await waitForText(marker, "term flaresolverr");
        abort();
        await done;
      },
      { healthTimeoutMs: 800, healthIntervalMs: 25, stopGraceMs: 800 },
    );
    expect(code).toBe(0);
    const lines = readLines(marker);
    expect(lines.filter((line) => line === "term flaresolverr")).toEqual(["term flaresolverr"]);
  });

  unixIt("停止时向服务发送 SIGTERM 并等待其优雅退出", async () => {
    const root = tempRoot();
    const worker = writeSignalWorker(root);
    const marker = path.join(root, "graceful.marker");
    writeLaunch(root, [
      {
        name: "worker",
        command: [process.execPath, worker, marker, "worker", "exit"],
        cwd: root,
      },
    ]);

    const code = await runHarness(root, async (_done, logFile, settled) => {
      await waitForText(logFile, "进入监督模式");
      await waitForText(marker, "ready worker");
      expect(settled()).toBe(false);
      expect(fs.readFileSync(logFile, "utf8")).toContain("1/1 个服务就绪，进入监督模式");
    });
    expect(code).toBe(0);
    const lines = readLines(marker);
    expect(lines.filter((line) => line === "term worker")).toEqual(["term worker"]);
    const log = fs.readFileSync(path.join(root, "data", "logs", "supervisor.log"), "utf8");
    expect(log).toContain("[worker] 已退出");
    expect(log).not.toContain("已按要求停止");
    expect(log).not.toContain("强制结束");
    expect(log).not.toContain("意外退出");
  });

  unixIt("停止时向服务进程组转发信号", async () => {
    const root = tempRoot();
    const marker = path.join(root, "group.marker");
    const worker = writeGroupWorker(root, marker);
    writeLaunch(root, [
      {
        name: "worker",
        command: [process.execPath, worker],
        cwd: root,
      },
    ]);

    const code = await runHarness(root, async (_done, logFile, settled) => {
      await waitForText(logFile, "进入监督模式");
      await waitForText(marker, "ready");
      expect(settled()).toBe(false);
    });
    expect(code).toBe(0);
    await waitForText(marker, "SIGTERM");
    expect(readLines(marker)).toEqual(["ready", "SIGTERM"]);
  });
});
