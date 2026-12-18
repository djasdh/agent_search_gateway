import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFormalRuntimeFactory } from "../bench/runtime.js";
import { EXTRA_QUERIES, QUERIES } from "../bench/queries.js";
import type { RuntimeFactoryInput, SearchRuntimeFactory } from "../bench/types.js";
import { runBenchTiming } from "../scripts/bench-timing.js";
import { cacheStoreAvailable } from "../src/extensions/cache-store.js";
import { extensionsDir } from "../src/extensions/loader.js";
import type { EngineProvider } from "../src/engines/provider.js";
import {
  allProviders,
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import { webSearchResult } from "../src/engines/web.js";
import { Logger } from "../src/logger.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";

const tempRoots: string[] = [];
const PLUGIN_SECRET = "sk-timing-plugin-secret-N03-7f3c9a";

const GATEWAY_CONFIG = [
  "gateway:",
  "  host: 127.0.0.1",
  "  port: 3000",
  "logging:",
  "  level: error",
  '  file: ""',
  "searxng:",
  "  url: http://127.0.0.1:9",
  "  timeout_ms: 200",
  "flaresolverr:",
  "  url: http://127.0.0.1:8192",
  "  enabled: false",
  "  timeout_ms: 1000",
  "search:",
  "  max_results: 3",
  "  max_concurrent: 2",
  "  routing:",
  "    categories:",
  "      general:",
  "        mode: explicit",
  "        resident: [gateway.search:timing]",
  "      news:",
  "        mode: explicit",
  "        resident: [gateway.search:timing]",
  "  reverse_image:",
  "    enabled: false",
  "    sources: []",
  "rerank:",
  "  enabled: false",
  "ad_filter:",
  "  enabled: false",
  "  level: off",
  "browser:",
  "  enabled: false",
  "embedding:",
  "  enabled: false",
  "plugin_cache:",
  "  enabled: true",
  "",
].join("\n");

const PLUGIN_ENTRY = [
  "export const engine = {",
  "  id: 'gateway.search:timing',",
  "  group: 'gateway.search',",
  "  name: 'timing',",
  "  capabilities: () => [{ category: 'general' }, { category: 'news' }],",
  "  available: () => true,",
  "  runtime: {",
  "    kind: 'search',",
  "    async search(query, options, ctx) {",
  "      if (!ctx.cache) throw new Error('cache missing');",
  "      const cached = await ctx.cache.remember('shared', 60000, () => 'loaded');",
  "      return {",
  "        ok: true,",
  "        latencyMs: 0,",
  "        results: [{",
  "          ref: 'timing-probe@item1',",
  "          text: `query=${query};cache=${cached};categories=${options.categories.join(',')}`,",
  "          score: 0.9,",
  "        }],",
  "      };",
  "    },",
  "  },",
  "};",
  "export async function resolve(address) {",
  "  return { type: 'item', data: { address } };",
  "}",
  "",
].join("\n");

const PLUGIN_FAILURE_ENTRY = [
  "export const engine = {",
  "  id: 'gateway.search:timing',",
  "  group: 'gateway.search',",
  "  name: 'timing',",
  "  capabilities: () => [{ category: 'general' }, { category: 'news' }],",
  "  available: () => true,",
  "  runtime: {",
  "    kind: 'search',",
  "    async search(query, options, ctx) {",
  "      if (!ctx.cache) throw new Error('cache missing');",
  "      const cached = await ctx.cache.remember('shared', 60000, () => 'loaded');",
  "      const token = ctx.pluginSecrets?.token;",
  "      if (!token) {",
  "        return { ok: false, latencyMs: 0, error: { kind: 'invalid', message: '缺少插件凭据' } };",
  "      }",
  "      return {",
  "        ok: false,",
  "        latencyMs: 0,",
  "        error: {",
  "          kind: 'api',",
  "          status: 401,",
  "          message: `插件鉴权失败 token=${token} cache=${cached} categories=${options.categories.join(',')}`,",
  "          upstreamCode: `E_AUTH_${token}`,",
  "        },",
  "      };",
  "    },",
  "  },",
  "};",
  "export async function resolve(address) {",
  "  return { type: 'item', data: { address } };",
  "}",
  "",
].join("\n");

interface Fixture {
  root: string;
  outDir: string;
  configPath: string;
  secretsPath: string;
}

interface FixtureOptions {
  failWithSecret?: boolean;
}

function createFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "asg-bench-timing-"));
  tempRoots.push(root);
  const pluginDir = join(extensionsDir(root), "timing-probe");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "asg-extension.json"),
    JSON.stringify({
      id: "timing-probe",
      name: "Timing Probe",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      services: ["cache"],
      objects: [{ type: "item", schema: { type: "object" } }],
    }),
    "utf8",
  );
  writeFileSync(join(pluginDir, "index.mjs"), options.failWithSecret ? PLUGIN_FAILURE_ENTRY : PLUGIN_ENTRY, "utf8");
  const configPath = join(root, "gateway.yaml");
  const secretsPath = join(root, "secrets.yaml");
  writeFileSync(configPath, GATEWAY_CONFIG, "utf8");
  writeFileSync(
    secretsPath,
    `gateway:\n  token: ""\nextensions:\n  timing-probe:\n    token: "${PLUGIN_SECRET}"\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  return { root, outDir: join(root, "out"), configPath, secretsPath };
}

function captureLogs(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  });
  return lines;
}

function trackedFactory(closes: number[]): SearchRuntimeFactory {
  const real = createFormalRuntimeFactory();
  return {
    id: real.id,
    async create(input: RuntimeFactoryInput) {
      const handle = await real.create(input);
      return {
        ...handle,
        async close() {
          closes.push(1);
          await handle.close();
        },
      };
    },
  };
}

function loadOptions(fixture: Fixture) {
  return { configPath: fixture.configPath, secretsPath: fixture.secretsPath, env: {} };
}

function filterProvider(): EngineProvider {
  return {
    id: "gateway.search:filter-probe",
    group: "gateway.search",
    name: "filter-probe",
    kind: "gateway",
    displayName: "Filter Probe",
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    runtime: {
      kind: "search",
      async search() {
        return webSearchResult([
          { url: "https://old.example.com/a", title: "old", content: "old", engine: "probe", score: 0.9 },
          { url: "https://new.example.com/b", title: "new", content: "new", engine: "probe", score: 0.8 },
        ], 1);
      },
    },
  };
}

function filterSettings(hostsFile: string) {
  return makeSettings({
    ad_filter: { enabled: true, level: "ads", hosts_file: hostsFile, extra_domains: [], allowlist: [] },
    rerank: { enabled: false },
    embedding: { enabled: false },
    search: {
      max_results: 5,
      max_concurrent: 2,
      routing: { categories: { general: { mode: "explicit", resident: ["gateway.search:filter-probe"] } } },
    },
  });
}

function expectClosed(closes: number[], closeSpy: ReturnType<typeof vi.spyOn>): void {
  expect(closes).toEqual([1]);
  expect(closeSpy).toHaveBeenCalledTimes(1);
  expect(allProviders().some((provider) => provider.id === "gateway.search:timing")).toBe(false);
}

function expectRedactedSourceFailure(record: Record<string, unknown>): void {
  const sourceMetrics = record.sourceMetrics as Array<Record<string, unknown>>;
  const sourceMetric = sourceMetrics.find((metric) => metric.sourceId === "gateway.search:timing");
  expect(sourceMetric).toMatchObject({
    sourceId: "gateway.search:timing",
    called: true,
    status: "failed",
    rawCount: 0,
    cleanedCount: 0,
  });
  const error = sourceMetric!.error as Record<string, unknown>;
  expect(error).toMatchObject({ kind: "api", status: 401 });
  expect(error.message).toContain("插件鉴权失败");
  expect(error.message).toContain("[REDACTED]");
  expect(error.message).toContain("cache=loaded");
  expect(error.upstreamCode).toContain("[REDACTED]");
  expect(JSON.stringify(sourceMetric)).not.toContain(PLUGIN_SECRET);
}

interface RoundsFixtureRun {
  fixture: Fixture;
  logs: string[];
  errors: string[];
  rawRows: string;
  rows: Array<Record<string, unknown>>;
}

async function runRoundsFixture(options: FixtureOptions = {}): Promise<RoundsFixtureRun> {
  const fixture = createFixture(options);
  vi.spyOn(process, "cwd").mockReturnValue(fixture.root);
  const logs = captureLogs();
  const errors: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map((arg) => String(arg)).join(" "));
  });
  const closeSpy = vi.spyOn(Logger.prototype, "close");
  const closes: number[] = [];

  await runBenchTiming({
    argv: ["node", "scripts/bench-timing.ts", "--rounds=2", "--distinct"],
    outDir: fixture.outDir,
    load: loadOptions(fixture),
    factory: trackedFactory(closes),
  });

  expect(logs[0]).toBe("语义层=关闭 maxResults=3");
  const header = logs.find((line) => line.startsWith("并发槽=2 输出="));
  expect(header).toBeDefined();
  const outFile = header!.slice("并发槽=2 输出=".length);
  expect(outFile.startsWith(join(fixture.outDir, "search-rounds-"))).toBe(true);
  const rawRows = readFileSync(outFile, "utf8");
  const rows = rawRows
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(rows).toHaveLength(10);
  expect(rows.filter((row) => row.round === 1).map((row) => row.query).sort()).toEqual(
    QUERIES.map((query) => query.query).sort(),
  );
  expect(rows.filter((row) => row.round === 2).map((row) => row.query).sort()).toEqual(
    [...EXTRA_QUERIES[0]].sort(),
  );
  expectClosed(closes, closeSpy);
  return { fixture, logs, errors, rawRows, rows };
}

async function expectRunFailure(promise: Promise<void>): Promise<Error> {
  const failure = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  return failure as Error;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetExternalEngineProvidersForTests();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!cacheStoreAvailable())("scripts/bench-timing 正式运行期工厂", () => {
  it("单轮模式加载插件、对象注册表与缓存，保留 RUN 输出和指标含义并关闭资源", async () => {
    const fixture = createFixture();
    vi.spyOn(process, "cwd").mockReturnValue(fixture.root);
    const logs = captureLogs();
    const closeSpy = vi.spyOn(Logger.prototype, "close");
    const closes: number[] = [];

    await runBenchTiming({
      argv: ["node", "scripts/bench-timing.ts"],
      outDir: fixture.outDir,
      load: loadOptions(fixture),
      factory: trackedFactory(closes),
    });

    expect(logs[0]).toBe("语义层=关闭 maxResults=3");
    const runLines = logs.filter((line) => line.startsWith("RUN "));
    expect(runLines).toHaveLength(QUERIES.length);
    const records = runLines.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
    for (const [index, record] of records.entries()) {
      expect(record.label).toBe("run");
      expect(record.query).toBe(QUERIES[index]!.query);
      expect(record.outcome).toBe("success");
      expect(record.finalCount).toBe(1);
      expect(record.resultSources).toEqual(["gateway.search:timing"]);
      const sourceMetric = (record.sourceMetrics as Array<Record<string, unknown>>).find(
        (metric) => metric.sourceId === "gateway.search:timing",
      );
      expect(sourceMetric).toMatchObject({
        sourceId: "gateway.search:timing",
        called: true,
        status: "success",
        rawCount: 1,
        cleanedCount: 1,
      });
      expect(typeof record.totalMs).toBe("number");
    }
    expect(readFileSync(join(fixture.outDir, "search-metrics.jsonl"), "utf8")).toBe(
      `${runLines.join("\n")}\n`,
    );
    expect(logs.at(-1)).toBe(`\nwrote ${join(fixture.outDir, "search-metrics.jsonl")} (${QUERIES.length} runs)`);
    expect(existsSync(join(fixture.root, "data", "plugin-cache.sqlite"))).toBe(true);
    expectClosed(closes, closeSpy);
  });

  it("单轮模式源错误消息与 upstreamCode 含插件凭据时 stdout/JSONL 脱敏且保留失败状态与计数", async () => {
    const fixture = createFixture({ failWithSecret: true });
    vi.spyOn(process, "cwd").mockReturnValue(fixture.root);
    const logs = captureLogs();
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((arg) => String(arg)).join(" "));
    });
    const closeSpy = vi.spyOn(Logger.prototype, "close");
    const closes: number[] = [];

    await runBenchTiming({
      argv: ["node", "scripts/bench-timing.ts"],
      outDir: fixture.outDir,
      load: loadOptions(fixture),
      factory: trackedFactory(closes),
    });

    expect(logs[0]).toBe("语义层=关闭 maxResults=3");
    const runLines = logs.filter((line) => line.startsWith("RUN "));
    expect(runLines).toHaveLength(QUERIES.length);
    const jsonl = readFileSync(join(fixture.outDir, "search-metrics.jsonl"), "utf8");
    expect(jsonl).toBe(`${runLines.join("\n")}\n`);
    expect(jsonl + logs.join("\n") + errors.join("\n")).not.toContain(PLUGIN_SECRET);

    const records = runLines.map((line) => JSON.parse(line.slice(4)) as Record<string, unknown>);
    for (const [index, record] of records.entries()) {
      expect(record.label).toBe("run");
      expect(record.query).toBe(QUERIES[index]!.query);
      expect(record.outcome).toBe("auth_required");
      expect(record.errorCode).toBe("SEARCH_AUTH_REQUIRED");
      expect(record.finalCount).toBe(0);
      expect(record.resultSources).toEqual([]);
      expect(typeof record.totalMs).toBe("number");
      expectRedactedSourceFailure(record);
    }
    expect(logs.at(-1)).toBe(`\nwrote ${join(fixture.outDir, "search-metrics.jsonl")} (${QUERIES.length} runs)`);
    expectClosed(closes, closeSpy);
  });

  it("--rounds 源错误消息与 upstreamCode 含插件凭据时持久化脱敏且保留失败状态、计数与实测 wallMs", async () => {
    const { logs, errors, rawRows, rows } = await runRoundsFixture({ failWithSecret: true });
    expect(logs.filter((line) => /^第 \d+ 轮 .* ms，成功 0\/5$/.test(line))).toHaveLength(2);
    expect(rawRows + logs.join("\n") + errors.join("\n")).not.toContain(PLUGIN_SECRET);
    for (const row of rows) {
      expect(row.ok).toBe(false);
      expect(row.code).toBe("SEARCH_AUTH_REQUIRED");
      expect(row.outcome).toBe("auth_required");
      expect(row.errorCode).toBe("SEARCH_AUTH_REQUIRED");
      expect(row.finalCount).toBe(0);
      expect(row.resultSources).toEqual([]);
      expect(row.wallMs).toBeTypeOf("number");
      expect(Number.isFinite(row.wallMs)).toBe(true);
      expect(row.wallMs as number).toBeGreaterThanOrEqual(0);
      expect(row.roundMs).toBeTypeOf("number");
      expect(row.query).toBeTypeOf("string");
      expectRedactedSourceFailure(row);
    }
  });

  it("--rounds/--distinct 保留输出格式与共享服务轮次，并清理资源", async () => {
    const { fixture, logs, rows } = await runRoundsFixture();
    expect(logs.filter((line) => /^第 \d+ 轮 .* ms，成功 5\/5$/.test(line))).toHaveLength(2);
    for (const row of rows) {
      expect(row.ok).toBe(true);
      expect(row.id).toBeTypeOf("string");
      expect(row.wallMs).toBeTypeOf("number");
      expect(row.roundMs).toBeTypeOf("number");
      expect(row.finalCount).toBe(1);
      expect(row.resultSources).toEqual(["gateway.search:timing"]);
      expect(row.query).toBeTypeOf("string");
    }
    expect(existsSync(join(fixture.root, "data", "plugin-cache.sqlite"))).toBe(true);
  });

  it("将运行期警告与已脱敏扩展错误写入 stderr，单次输出且不污染 stdout/JSONL", async () => {
    const fixture = createFixture();
    vi.spyOn(process, "cwd").mockReturnValue(fixture.root);
    const logs = captureLogs();
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((arg) => String(arg)).join(" "));
    });
    const real = createFormalRuntimeFactory();
    const factory: SearchRuntimeFactory = {
      id: real.id,
      async create(input: RuntimeFactoryInput) {
        const handle = await real.create(input);
        const warnings = [
          `加载警告 ${PLUGIN_SECRET}`,
          `第三方扩展加载失败，继续使用内置实现：重复错误 ${PLUGIN_SECRET}`,
        ];
        return {
          ...handle,
          status: {
            ...handle.status,
            warnings,
            dependencies: {
              ...handle.status.dependencies,
              extensions: {
                loadedFetch: 0,
                loadedEngines: 0,
                errors: [
                  { id: "extensions", error: `重复错误 ${PLUGIN_SECRET}` },
                  { id: "bad-plugin", error: `脱敏错误 ${PLUGIN_SECRET}` },
                  { id: "bad-plugin", error: `脱敏错误 ${PLUGIN_SECRET}` },
                ],
              },
            },
          },
        };
      },
    };

    await runBenchTiming({
      argv: ["node", "scripts/bench-timing.ts"],
      outDir: fixture.outDir,
      load: loadOptions(fixture),
      factory,
    });

    expect(errors).toEqual([
      "加载警告 [REDACTED]",
      "第三方扩展加载失败，继续使用内置实现：重复错误 [REDACTED]",
      "扩展 bad-plugin 加载失败：脱敏错误 [REDACTED]",
    ]);
    expect(errors.join("\n")).not.toContain(PLUGIN_SECRET);
    const stdoutAndJsonl = readFileSync(join(fixture.outDir, "search-metrics.jsonl"), "utf8") + logs.join("\n");
    expect(stdoutAndJsonl).not.toContain("加载警告");
    expect(stdoutAndJsonl).not.toContain("重复错误");
    expect(stdoutAndJsonl).not.toContain("脱敏错误");
    expect(stdoutAndJsonl).not.toContain(PLUGIN_SECRET);
  });

  it("运行期初始化错误含插件凭据时错误事由与 cause 均脱敏", async () => {
    const fixture = createFixture();
    vi.spyOn(process, "cwd").mockReturnValue(fixture.root);
    const logs = captureLogs();
    const closeSpy = vi.spyOn(Logger.prototype, "close");
    const real = createFormalRuntimeFactory();
    const factory: SearchRuntimeFactory = {
      id: real.id,
      async create() {
        throw new Error(`初始化失败 token=${PLUGIN_SECRET}`, {
          cause: new Error(`上游响应 ${PLUGIN_SECRET}`),
        });
      },
    };

    const failure = await expectRunFailure(runBenchTiming({
      argv: ["node", "scripts/bench-timing.ts"],
      outDir: fixture.outDir,
      load: loadOptions(fixture),
      factory,
    }));

    expect(failure.message).toBe("初始化失败 token=[REDACTED]");
    expect(String(failure.stack)).not.toContain(PLUGIN_SECRET);
    const cause = failure.cause as Error;
    expect(cause).toBeInstanceOf(Error);
    expect(cause.message).toBe("上游响应 [REDACTED]");
    expect(String(cause.stack)).not.toContain(PLUGIN_SECRET);
    expect(logs).toEqual([]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("运行期关闭错误含插件凭据时拒绝信息与 cause 均脱敏", async () => {
    const fixture = createFixture();
    vi.spyOn(process, "cwd").mockReturnValue(fixture.root);
    const logs = captureLogs();
    const real = createFormalRuntimeFactory();
    const factory: SearchRuntimeFactory = {
      id: real.id,
      async create(input: RuntimeFactoryInput) {
        const handle = await real.create(input);
        return {
          ...handle,
          async close() {
            await handle.close();
            throw new Error(`关闭失败 token=${PLUGIN_SECRET}`, {
              cause: new Error(`清理失败 ${PLUGIN_SECRET}`),
            });
          },
        };
      },
    };

    const failure = await expectRunFailure(runBenchTiming({
      argv: ["node", "scripts/bench-timing.ts"],
      outDir: fixture.outDir,
      load: loadOptions(fixture),
      factory,
    }));

    expect(failure.message).toBe("关闭失败 token=[REDACTED]");
    expect(String(failure.stack)).not.toContain(PLUGIN_SECRET);
    const cause = failure.cause as Error;
    expect(cause).toBeInstanceOf(Error);
    expect(cause.message).toBe("清理失败 [REDACTED]");
    expect(String(cause.stack)).not.toContain(PLUGIN_SECRET);
    expect(logs.join("\n")).not.toContain(PLUGIN_SECRET);
  });

  it("参数错误时仍关闭运行期与日志", async () => {
    const fixture = createFixture();
    vi.spyOn(process, "cwd").mockReturnValue(fixture.root);
    const logs = captureLogs();
    const closeSpy = vi.spyOn(Logger.prototype, "close");
    const closes: number[] = [];

    await expect(
      runBenchTiming({
        argv: ["node", "scripts/bench-timing.ts", "--rounds=0"],
        outDir: fixture.outDir,
        load: loadOptions(fixture),
        factory: trackedFactory(closes),
      }),
    ).rejects.toThrow("轮数须为正整数");

    expect(logs[0]).toBe("语义层=关闭 maxResults=3");
    expectClosed(closes, closeSpy);
  });
});

describe("RuntimeSearchService 域名过滤", () => {
  it("默认按每个服务配置构建一次，显式动态函数仍动态生效", async () => {
    const root = mkdtempSync(join(tmpdir(), "asg-timing-filter-"));
    tempRoots.push(root);
    const hostsFile = join(root, "hosts");
    writeFileSync(hostsFile, "0.0.0.0 old.example.com\n", "utf8");
    setExternalEngineProviders([filterProvider()]);
    const logger = new Logger("error");
    const settings = filterSettings(hostsFile);
    const service = createRuntimeSearchService(settings, makeSecrets(), logger);
    writeFileSync(hostsFile, "0.0.0.0 new.example.com\n", "utf8");

    const first = await service.search({ query: "q1", categories: "general" });
    const second = await service.search({ query: "q2", categories: "general" });
    expect(first.results?.map((result) => result.ref)).toEqual(["web@https://new.example.com/b"]);
    expect(second.results?.map((result) => result.ref)).toEqual(["web@https://new.example.com/b"]);

    let dynamic = { enabled: true, blocked: new Set(["old.example.com"]), allowlist: new Set<string>(), count: 1 };
    let dynamicCalls = 0;
    const dynamicService = createRuntimeSearchService(settings, makeSecrets(), logger, {
      domainFilter: () => { dynamicCalls += 1; return dynamic; },
    });
    dynamic = { enabled: true, blocked: new Set(["new.example.com"]), allowlist: new Set<string>(), count: 1 };
    const dynamicFirst = await dynamicService.search({ query: "q3", categories: "general" });
    dynamic = { enabled: true, blocked: new Set(), allowlist: new Set<string>(), count: 0 };
    const dynamicSecond = await dynamicService.search({ query: "q4", categories: "general" });
    expect(dynamicFirst.results?.map((result) => result.ref).sort()).toEqual(["web@https://old.example.com/a"]);
    expect(dynamicSecond.results?.map((result) => result.ref).sort()).toEqual([
      "web@https://new.example.com/b",
      "web@https://old.example.com/a",
    ]);
    expect(dynamicCalls).toBeGreaterThanOrEqual(2);
  });
});
