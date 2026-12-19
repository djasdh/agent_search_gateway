import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const ROOT = process.cwd();
const su = await import(pathToFileURL(join(ROOT, "scripts/self-update/cli.mjs")).href);
const realFetch = globalThis.fetch;
const dirs: string[] = [];
const servers: Server[] = [];
const savedEnv = new Map<string, string | undefined>();
const PROXY_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
];
const OLD_RESTART = Date.now() - 5000;

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function write(file: string, text: string, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (mode !== undefined) chmodSync(file, mode);
}

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, "utf8"));
}

function setEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

afterEach(async () => {
  globalThis.fetch = realFetch;
  await Promise.all(servers.splice(0).map(closeServer));
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FAKE_ASG = `#!/usr/bin/env node
import fs from "node:fs";

const entry = { args: process.argv.slice(2), cwd: process.cwd() };
const scenarioPath = process.env.ASG_SCENARIO;
if (scenarioPath) {
  entry.version = JSON.parse(fs.readFileSync("data/current.json", "utf8")).version;
}
fs.appendFileSync(process.env.ASG_LOG, JSON.stringify(entry) + "\\n");
if (!scenarioPath) {
  process.exit(Number(process.env.ASG_EXIT || 0));
}
const scenario = JSON.parse(fs.readFileSync(scenarioPath, "utf8"));
const call = fs.existsSync(scenario.counter)
  ? Number(fs.readFileSync(scenario.counter, "utf8"))
  : 0;
fs.writeFileSync(scenario.counter, String(call + 1));
const step = scenario.steps[Math.min(call, scenario.steps.length - 1)];
if (step.health) {
  fs.writeFileSync(scenario.health, JSON.stringify(step.health));
}
process.exit(step.exit || 0);
`;

function installAsg(root: string): void {
  write(join(root, "bin/asg.mjs"), FAKE_ASG, 0o755);
}

function fakeBin(): { bin: string; log: string } {
  const base = tmp("asg-bin-");
  const log = join(base, "service.log");
  const bin = join(base, "bin");
  write(log, "");
  for (const name of ["systemctl", "launchctl", "schtasks"]) {
    write(
      join(bin, name),
      `#!/bin/sh\necho "${name} $*" >> "$ASG_SERVICE_LOG"\necho active\nexit 0\n`,
      0o755,
    );
  }
  return { bin, log };
}

function readCalls(file: string): any[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe.skipIf(process.platform !== "linux")("restartGateway 根目录隔离重启", () => {
  const cases = [
    {
      name: "只走本根入口并忽略 active systemctl",
      install: true,
      exit: "0",
      result: { ran: true, ok: true },
      calls: 1,
    },
    {
      name: "入口非 0 时保留退出码",
      install: true,
      exit: "7",
      result: { ran: true, ok: false, code: 7 },
      calls: 1,
    },
    {
      name: "缺失入口时不执行并给出手动入口",
      install: false,
      exit: "0",
      result: { ran: false, ok: false },
      calls: 0,
    },
  ];
  it.each(cases)("$name", async ({ install, exit, result, calls }) => {
    const fake = fakeBin();
    const root = tmp("asg-root-");
    const asgLog = join(root, "asg.log");
    setEnv("PATH", `${fake.bin}${delimiter}${process.env.PATH ?? ""}`);
    setEnv("ASG_SERVICE_LOG", fake.log);
    setEnv("ASG_LOG", asgLog);
    setEnv("ASG_EXIT", exit);
    if (install) installAsg(root);

    const actual = await su.restartGateway(root);

    expect(actual).toMatchObject(result);
    expect(String(actual.manual)).toContain(join(root, "bin/asg.mjs"));
    expect(readFileSync(fake.log, "utf8")).toBe("");
    expect(readCalls(asgLog).length).toBe(calls);
    expect(
      readCalls(asgLog).every(
        (call) => call.cwd === root && call.args.join() === "restart",
      ),
    ).toBe(true);
  });
});

async function healthServer(
  bodies: string[],
): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = [];
  let index = 0;
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { connection: "close" });
    res.end(bodies[Math.min(index++, bodies.length - 1)]);
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return { port: (server.address() as AddressInfo).port, requests };
}

function healthJson(version: string, uptimeSec: number): string {
  return JSON.stringify({ gateway: { version, uptimeSec } });
}

describe("waitForHealth 版本与进程校验", () => {
  const rejected: Array<[string, string[], Record<string, unknown>]> = [
    ["版本不匹配", [healthJson("1.0.0", 0)], { expectedVersion: "2.0.0" }],
    [
      "旧进程 uptime",
      [healthJson("2.0.0", 3600)],
      { expectedVersion: "2.0.0", restartStartedAt: OLD_RESTART },
    ],
    ["非法 JSON", ["{not-json"], { expectedVersion: "2.0.0" }],
    [
      "版本非字符串",
      ['{"gateway":{"version":["2.0.0"],"uptimeSec":0}}'],
      { expectedVersion: "2.0.0" },
    ],
  ];
  it.each(rejected)("拒绝%s并持续重试至超时", async (_name, bodies, options) => {
    const stub = await healthServer(bodies);
    const healthy = await su.waitForHealth({
      port: stub.port,
      ...options,
      timeoutMs: 180,
      intervalMs: 15,
    });
    expect(healthy).toBe(false);
    expect(stub.requests.length).toBeGreaterThanOrEqual(2);
  });

  const accepted: Array<[string, string[], Record<string, unknown>, number]> = [
    [
      "旧版后新版",
      [healthJson("1.0.0", 0), healthJson("2.0.0", 0)],
      { expectedVersion: "2.0.0" },
      2,
    ],
    [
      "旧进程后新进程",
      [healthJson("2.0.0", 3600), healthJson("2.0.0", 0)],
      { expectedVersion: "2.0.0", restartStartedAt: OLD_RESTART },
      2,
    ],
    ["无 expectedVersion 保持 HTTP 200 原语义", ["not-json"], {}, 1],
  ];
  it.each(accepted)("接受%s", async (_name, bodies, options, polls) => {
    const stub = await healthServer(bodies);
    expect(
      await su.waitForHealth({
        port: stub.port,
        ...options,
        timeoutMs: 500,
        intervalMs: 10,
      }),
    ).toBe(true);
    expect(stub.requests.length).toBe(polls);
    expect(stub.requests.every((path) => path === "/health")).toBe(true);
  });
});

type FixtureEntry = { body?: string; file?: string };

function releaseFixture(
  dir: string,
  versions: string[],
): Record<string, FixtureEntry> {
  const archive = join(dir, "release.tar.gz");
  write(join(dir, "stage/dist/index.js"), "// fake release\n");
  const tar = spawnSync(
    "tar",
    ["-czf", archive, "-C", join(dir, "stage"), "dist"],
    { encoding: "utf8" },
  );
  if (tar.status !== 0) throw new Error(tar.stderr);
  const sha = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const fixture: Record<string, FixtureEntry> = {};
  for (const version of versions) {
    const asset = su.buildAssetName(version, su.platformTag());
    const archiveUrl = `https://example.test/${asset}`;
    const sumsUrl = `https://example.test/${version}.sums`;
    fixture[
      `https://api.github.com/repos/djasdh/agent_search_gateway/releases/tags/v${version}`
    ] = {
      body: JSON.stringify({
        tag_name: `v${version}`,
        assets: [
          { name: asset, browser_download_url: archiveUrl },
          { name: "SHA256SUMS", browser_download_url: sumsUrl },
        ],
      }),
    };
    fixture[archiveUrl] = { file: archive };
    fixture[sumsUrl] = { body: `${sha}  ${asset}\n` };
  }
  return fixture;
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function installFetchStub(fixture: Record<string, FixtureEntry>): void {
  globalThis.fetch = async (input, init) => {
    const url = requestUrl(input);
    const entry = fixture[url];
    if (entry) {
      return new Response(entry.file ? readFileSync(entry.file) : entry.body);
    }
    if (new URL(url).hostname === "127.0.0.1") {
      return realFetch(input, init);
    }
    throw new Error(`测试禁止真实网络请求: ${url}`);
  };
}

async function updateFixture(steps: Array<{ health: unknown }>) {
  const dir = tmp("asg-update-");
  const root = join(dir, "root");
  const fake = fakeBin();
  const state = join(dir, "state");
  const healthFile = join(state, "health.json");
  const asgLog = join(state, "asg.log");
  const scenarioFile = join(state, "scenario.json");
  const platform = su.platformTag();
  const oldVersion = "1.0.0";
  const oldDir = join(root, `data/releases/${oldVersion}-${platform}`);
  const fixture = releaseFixture(dir, ["2.0.0", "3.0.0"]);
  write(join(oldDir, "dist/index.js"), "// old release\n");
  write(
    join(root, "data/current.json"),
    JSON.stringify({ dir: oldDir, version: oldVersion }),
  );
  write(
    join(root, "data/installed.json"),
    JSON.stringify({
      current: {
        version: oldVersion,
        dir: `data/releases/${oldVersion}-${platform}`,
        installedAt: null,
      },
      previous: null,
    }),
  );
  cpSync(join(ROOT, "scripts"), join(root, "scripts"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"), "dir");
  installAsg(root);
  write(
    healthFile,
    JSON.stringify({ gateway: { version: oldVersion, uptimeSec: 3600 } }),
  );
  write(
    scenarioFile,
    JSON.stringify({ counter: join(state, "counter"), health: healthFile, steps }),
  );
  const server = createServer((_req, res) => {
    res.writeHead(200, { connection: "close" });
    res.end(readFileSync(healthFile, "utf8"));
  });
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  write(
    join(root, "gateway.yaml"),
    `gateway:\n  port: ${(server.address() as AddressInfo).port}\n`,
  );
  setEnv("PATH", `${fake.bin}${delimiter}${process.env.PATH ?? ""}`);
  setEnv("ASG_SERVICE_LOG", fake.log);
  setEnv("ASG_LOG", asgLog);
  setEnv("ASG_SCENARIO", scenarioFile);
  setEnv("ASG_UPDATE_HEALTH_TIMEOUT_MS", "250");
  setEnv("ASG_UPDATE_HEALTH_INTERVAL_MS", "20");
  for (const key of [...PROXY_KEYS, "GITHUB_TOKEN"]) setEnv(key, "");
  installFetchStub(fixture);
  const { main } = await import(
    pathToFileURL(join(root, "scripts/self-update/cli.mjs")).href
  );
  const run = async (version: string) => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const code = await main(["--version", version]);
      const output = [...out.mock.calls, ...err.mock.calls]
        .map((call) => String(call[0]))
        .join("");
      return { code, output };
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  };
  return { root, asgLog, serviceLog: fake.log, run };
}

describe.skipIf(process.platform !== "linux")(
  "apply 与回滚真实接线（Linux 集成）",
  () => {
    it(
      "成功切换后，旧进程仍返回 200 旧版本时拒绝更新并成功回滚",
      { timeout: 15000 },
      async () => {
        const steps = [0, 1, 2].map(() => ({
          health: { gateway: { version: "2.0.0", uptimeSec: 0 } },
        }));
        const fx = await updateFixture(steps);
        const first = await fx.run("2.0.0");
        expect(first.code, first.output).toBe(0);
        expect(readJson(join(fx.root, "data/current.json")).version).toBe(
          "2.0.0",
        );

        const second = await fx.run("3.0.0");
        expect(second.code, second.output).toBe(1);
        expect(readJson(join(fx.root, "data/current.json")).version).toBe(
          "2.0.0",
        );
        expect(
          readJson(join(fx.root, "data/installed.json")).current.version,
        ).toBe("2.0.0");
        expect(
          readJson(join(fx.root, "data/installed.json")).lastRollback,
        ).toMatchObject({ version: "3.0.0" });
        expect(second.output).toContain("回滚后健康检查通过（版本 2.0.0）");
        expect(second.output).toContain("更新失败，已回滚到 2.0.0");
        expect(readCalls(fx.asgLog).map((call) => call.version)).toEqual([
          "2.0.0",
          "3.0.0",
          "2.0.0",
        ]);
        expect(readFileSync(fx.serviceLog, "utf8")).toBe("");
      },
    );

    it(
      "apply 拒绝旧进程 uptime，回滚健康检查按上一版本校验",
      { timeout: 15000 },
      async () => {
        const steps = [
          { health: { gateway: { version: "2.0.0", uptimeSec: 3600 } } },
          { health: { gateway: { version: "2.0.0", uptimeSec: 0 } } },
        ];
        const fx = await updateFixture(steps);
        const result = await fx.run("2.0.0");
        expect(result.code, result.output).toBe(1);
        expect(readJson(join(fx.root, "data/current.json")).version).toBe(
          "1.0.0",
        );
        expect(
          readJson(join(fx.root, "data/installed.json")).current.version,
        ).toBe("1.0.0");
        expect(
          readJson(join(fx.root, "data/installed.json")).lastRollback,
        ).toMatchObject({ version: "2.0.0" });
        expect(result.output).toContain("回滚后健康检查仍未通过");
        expect(result.output).not.toContain("回滚后健康检查通过");
        expect(readCalls(fx.asgLog).length).toBe(2);
        expect(readFileSync(fx.serviceLog, "utf8")).toBe("");
      },
    );
  },
);
