import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Logger } from "../src/logger.js";
import { runBenchmark, runConcurrencyMatrix, runSingleSource } from "../bench/runner.js";
import { compareRuns, regenerateRunReport, writeComparisonOutputs } from "../bench/compare.js";
import { buildStandardDataset, singleQueryDataset } from "../bench/queries.js";
import { delayWithSignal, makeFetchStub } from "./helpers/network.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const tempRoots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempConfig(overrides: { deepseek?: boolean; tavily?: boolean } = {}): { root: string; configPath: string; secretsPath: string } {
  const root = mkdtempSync(join(tmpdir(), "asg-bench-test-"));
  tempRoots.push(root);
  const configPath = join(root, "gateway.yaml");
  const secretsPath = join(root, "secrets.yaml");
  const deepseekLines = overrides.deepseek
    ? [
        "  deepseek:",
        "    enabled: true",
        "    mode: raw",
        "    limit: 5",
        "    api:",
        "      base_url: http://deepseek.test/v1/tools",
        "      timeout_ms: 100",
      ]
    : ["  deepseek:", "    enabled: false"];
  const tavilyLines = overrides.tavily
    ? [
        "  tavily:",
        "    enabled: true",
        "    limit: 5",
        "    timeout_ms: 100",
      ]
    : [];
  const tavilySecretLines = overrides.tavily
    ? ["  tavily:", '    api_key: "tv-run-secret"']
    : [];
  writeFileSync(
    configPath,
    [
      "gateway:",
      "  host: 127.0.0.1",
      "  port: 3000",
      "logging:",
      "  level: error",
      '  file: ""',
      "flaresolverr:",
      "  enabled: false",
      "search:",
      "  max_results: 5",
      "  max_concurrent: 2",
      "  sources:",
      "    searxng:",
      "      type: searxng",
      "      url: http://searx.test",
      "      timeout_ms: 5000",
      "  routing:",
      "    categories:",
      "      general:",
      "        mode: auto",
      "        fallback: [searxng]",
      "      news:",
      "        mode: auto",
      "        fallback: [searxng]",
      "  reverse_image:",
      "    enabled: false",
      "    sources: []",
      ...deepseekLines,
      ...tavilyLines,
      "rerank:",
      "  enabled: false",
      "ad_filter:",
      "  enabled: false",
      "  level: off",
      "browser:",
      "  enabled: false",
      "embedding:",
      "  enabled: false",
      "extensions:",
      "  demo:",
      "    config:",
      "      enabled: false",
      '      api_key: "inline-secret-value"',
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    secretsPath,
    [
      "gateway:",
      '  token: "gateway-secret-token"',
      "search:",
      "  deepseek:",
      '    api_key: "sk-run-secret"',
      ...tavilySecretLines,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o600 },
  );
  return { root, configPath, secretsPath };
}

function searxngStub(options: {
  delayMs?: number;
  resultCount?: number;
  onSearch?: () => void;
} = {}) {
  const delayMs = options.delayMs ?? 0;
  return makeFetchStub(async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/config") {
      return new Response(
        JSON.stringify({
          engines: [{ name: "mock", enabled: true }],
          categories: ["general", "news"],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (parsed.pathname === "/search") {
      options.onSearch?.();
      const q = parsed.searchParams.get("q") ?? "";
      const count = options.resultCount ?? 2;
      const body = JSON.stringify({
        query: q,
        results: Array.from({ length: count }, (_, index) => ({
          url: `https://searx.example/${encodeURIComponent(q)}/${index}`,
          title: `Result ${index}`,
          content: "content",
          engine: "mock",
          score: 0.9 - index * 0.1,
        })),
      });
      const response = () =>
        new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
      if (delayMs > 0) return delayWithSignal(delayMs, response, init.signal);
      return response();
    }
    throw new Error(`意外请求：${url}`);
  });
}

async function settleVirtual<T>(promise: Promise<T>, label: string, maxMs = 2000): Promise<T> {
  let settled = false;
  let value: T | undefined;
  let failure: unknown;
  void promise.then(
    (v) => {
      settled = true;
      value = v;
    },
    (err) => {
      settled = true;
      failure = err;
    },
  );
  await vi.advanceTimersByTimeAsync(0);
  let elapsed = 0;
  while (!settled) {
    if (elapsed >= maxMs) throw new Error(`${label} 在虚拟时钟 ${maxMs}ms 内未结束`);
    await vi.advanceTimersByTimeAsync(1);
    elapsed += 1;
  }
  if (failure !== undefined) throw failure;
  return value as T;
}

function readArtifacts(runDir: string): string {
  return ["manifest.json", "checkpoint.json", "records.jsonl", "summary.json", "report.md"]
    .filter((file) => existsSync(join(runDir, file)))
    .map((file) => readFileSync(join(runDir, file), "utf8"))
    .join("\n");
}

type SingleSourceRunRecord = Awaited<ReturnType<typeof runSingleSource>>["record"];

function expectInvalidSingleSourceRecord(record: SingleSourceRunRecord): void {
  expect(record.ok).toBe(false);
  expect(record.errorCode).toBe("SEARCH_INVALID");
  expect(record.outcomeKind).toBe("invalid");
  expect(record.upstreamInvoked).toBe(false);
  expect(record.upstreamInvokedReason).toBe("invalid");
  expect(record.realtimeUpstreamHit).toBe(false);
  expect(record.sourceMetrics[0]).toMatchObject({
    called: false,
    status: "skipped",
    skipReason: "invalid",
    error: { kind: "invalid" },
  });
}

function expectNoSkippedMetricTiming(record: SingleSourceRunRecord): void {
  const metric = record.sourceMetrics[0];
  expect(metric?.callMs).toBeUndefined();
  expect(metric?.startedAtMs).toBeUndefined();
  expect(metric?.endedAtMs).toBeUndefined();
}

function expectZeroSingleCriticalPath(record: SingleSourceRunRecord): void {
  expect(record.criticalPath?.sourceIntervals).toEqual([]);
  expect(record.criticalPath?.upstreamWorkMs).toBe(0);
  expect(record.criticalPath?.upstreamSpanMs).toBe(0);
  expect(record.criticalPath?.concurrencyPeak).toBe(0);
}

describe("测试运行器（正式配置/启动路径 + 断点 + 脱敏）", () => {
  it("5×20 对照：单页候选和输出分别受控，不增加搜索请求", async () => {
    vi.useFakeTimers();
    const { root, configPath, secretsPath } = makeTempConfig();
    for (const [numResults, recallLimit, expectedPool] of [[2, undefined, 8], [2, 4, 4], [5, 4, 4]] as const) {
      let calls = 0;
      const stub = searxngStub({ resultCount: 8, onSearch: () => { calls++; } });
      vi.stubGlobal("fetch", stub.fetch);
      const options = {
        outDir: join(root, `compare-${numResults}-${recallLimit}`),
        numResults, recallLimit, rounds: 20,
        load: { configPath, secretsPath, env: {} }, logger: silentLogger,
      };
      const run = await settleVirtual(runBenchmark(options), "5×20 对照");
      expect(calls).toBe(100);
      expect(run.records).toHaveLength(100);
      for (const record of run.records) {
        expect(record.ok).toBe(true);
        expect(record.sourceMetrics.find((s) => s.called)?.rawCount).toBe(expectedPool);
        expect(record.finalCount).toBe(Math.min(numResults, expectedPool));
      }
      await expect(runBenchmark({ ...options, resume: true, recallLimit: 1 })).rejects.toThrow("召回目标");
    }
  });

  it("5×20 子集运行、显式覆盖写入清单、断点中断与续跑去重", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { root, configPath, secretsPath } = makeTempConfig();
    const outDir = join(root, "run");
    const stub = searxngStub({ delayMs: 5, resultCount: 2 });
    vi.stubGlobal("fetch", stub.fetch);
    const controller = new AbortController();
    let recordEvents = 0;
    const first = await settleVirtual(
      runBenchmark({
        outDir,
        rounds: 2,
        overrides: { concurrency: 2 },
        load: { configPath, secretsPath, env: {} },
        logger: silentLogger,
        codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === "record") {
            recordEvents += 1;
            if (recordEvents === 5) controller.abort();
          }
        },
      }),
      "initial run",
    );
    expect(first.manifest.status).toBe("interrupted");
    expect(first.records).toHaveLength(5);
    expect(first.summary.sampleCounts.planned).toBe(10);
    expect(first.summary.sampleCounts.completed).toBe(5);
    expect(first.summary.sampleCounts.missing).toBe(5);
    expect(first.manifest.missingRequestIds).toHaveLength(5);
    expect(readFileSync(join(outDir, "records.jsonl"), "utf8").trim().split("\n")).toHaveLength(5);
    const checkpointAfterAbort = JSON.parse(readFileSync(join(outDir, "checkpoint.json"), "utf8")) as {
      completedCount: number;
      missingCount: number;
      status: string;
    };
    expect(checkpointAfterAbort).toMatchObject({ completedCount: 5, missingCount: 5, status: "interrupted" });
    expect(readFileSync(join(outDir, "report.md"), "utf8")).toContain("缺失样本 ID");
    expect(first.manifest.parameters).toMatchObject({
      submitConcurrency: 5,
      gatewayConcurrencyLimit: 2,
      gatewayConcurrencyConfigured: 2,
      numResultsRequested: 5,
    });
    expect(first.manifest.dataset.digest).toBe(buildStandardDataset(2).digest);

    const resumed = await settleVirtual(
      runBenchmark({
        outDir,
        rounds: 2,
        overrides: { concurrency: 2 },
        load: { configPath, secretsPath, env: {} },
        logger: silentLogger,
        codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
        resume: true,
      }),
      "resume run",
    );
    expect(resumed.manifest.status).toBe("completed");
    expect(resumed.requestsExecuted).toBe(5);
    expect(resumed.resumed).toBe(true);
    expect(resumed.records).toHaveLength(10);
    expect(new Set(resumed.records.map((r) => r.requestId)).size).toBe(10);
    expect(resumed.manifest.resumeInfo).toMatchObject({ attempts: 1, previousStatus: "interrupted" });
    expect(resumed.manifest.missingRequestIds).toEqual([]);
    expect(resumed.summary.sampleCounts).toMatchObject({ planned: 10, completed: 10, missing: 0, unfinished: 0 });
    expect(resumed.summary.missingMetrics).toEqual([]);
    expect(resumed.summary.overall.latency.wallMs.count).toBe(10);
    expect(resumed.summary.overall.successRate.rate).toBe(1);
    expect(resumed.summary.overall.finalNonEmptyRate.rate).toBe(1);
    expect(resumed.records[0]!.sourceMetricsOrigin).toBe("metrics");
    expect(resumed.records[0]!.criticalPathOrigin).toBe("metrics");
    expect(typeof resumed.records[0]!.metrics?.queueMs).toBe("number");
    expect("batchTimings" in (resumed.records[0]!.metrics ?? {})).toBe(false);
    expect("cacheHit" in (resumed.records[0]!.metrics ?? {})).toBe(false);
    const checkpointFinal = JSON.parse(readFileSync(join(outDir, "checkpoint.json"), "utf8")) as {
      completedCount: number;
      missingCount: number;
      status: string;
    };
    expect(checkpointFinal).toMatchObject({ completedCount: 10, missingCount: 0, status: "completed" });
    const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8")) as {
      measurementBoundary: string;
      config: { overrides: Array<{ path: string }>; effectiveSettings: { search: { max_concurrent: number; engines?: unknown } } };
      runtime: { dependencies: { search?: { maxConcurrent?: number; engines?: unknown } } };
    };
    expect(manifest.measurementBoundary).toBe("service");
    expect(manifest.runtime.dependencies.search?.engines).toBeUndefined();
    expect(manifest.runtime.dependencies.search?.maxConcurrent).toBe(2);
    expect(manifest.config.overrides.map((item) => item.path)).toEqual(
      expect.arrayContaining(["search.max_concurrent"]),
    );
    expect(manifest.config.effectiveSettings.search).toMatchObject({ max_concurrent: 2 });
    const report = readFileSync(join(outDir, "report.md"), "utf8");
    expect(report).toContain("测量边界：**service**");
    expect(report).toContain("分位数算法");
    expect(report).toContain("关键路径（T-04）");
    expect(report).toContain("按源分组");
    expect(report).toContain("按批次分组");
    expect(report).toContain("eval/run_eval.py");
    const allArtifacts = readArtifacts(outDir);
    expect(allArtifacts).not.toContain("gateway-secret-token");
    expect(allArtifacts).not.toContain("sk-run-secret");
    expect(allArtifacts).not.toContain("inline-secret-value");
    expect(allArtifacts).not.toContain("量子计算最新突破");
    expect(allArtifacts).not.toContain("Result 0");
  });

  it("单源诊断复用正式加载链，记录测量边界为 single-source", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const { root, configPath, secretsPath } = makeTempConfig();
    const outDir = join(root, "single");
    const stub = searxngStub({ resultCount: 1 });
    vi.stubGlobal("fetch", stub.fetch);
    const result = await settleVirtual(
      runSingleSource({
        outDir,
        sourceId: "searxng:mock",
        query: "单源隐私关键词",
        language: "en",
        categories: "general",
        load: { configPath, secretsPath, env: {} },
        logger: silentLogger,
        codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
      }),
      "single run",
    );
    expect(stub.calls).toHaveLength(2);
    expect(new URL(stub.calls[0]!.url).pathname).toBe("/config");
    const searchCalls = stub.calls.filter((call) => new URL(call.url).pathname === "/search");
    expect(searchCalls).toHaveLength(1);
    const searxngUrl = new URL(searchCalls[0]!.url);
    expect(searxngUrl.searchParams.get("engines")).toBe("mock");
    expect(searxngUrl.searchParams.has("categories")).toBe(false);
    expect(searxngUrl.searchParams.get("language")).toBe("en");
    expect(result.manifest.status).toBe("completed");
    expect(result.manifest.measurementBoundary).toBe("single-source");
    expect(result.manifest.dataset.digest).toBe(singleQueryDataset("单源隐私关键词").digest);
    expect(result.record.kind).toBe("single-source");
    expect(result.record.ok).toBe(true);
    expect(result.record.finalCount).toBe(1);
    expect(result.record.sourceMetricsOrigin).toBe("single-source");
    expect(result.record.metricsMissing).toEqual(["metrics"]);
    expect(result.summary.sampleCounts).toMatchObject({ planned: 1, completed: 1, missing: 0 });
    expect(readFileSync(join(outDir, "report.md"), "utf8")).toContain("单源=直接调用单个源");
    expect(readArtifacts(outDir)).not.toContain("单源隐私关键词");
  });

  it("单源 SearXNG 保留源限定类别语义并去掉源前缀", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_100_000);
    const { root, configPath, secretsPath } = makeTempConfig();
    const stub = searxngStub({ resultCount: 1 });
    vi.stubGlobal("fetch", stub.fetch);
    const result = await settleVirtual(
      runSingleSource({
        outDir: join(root, "single-qualified-searxng"),
        sourceId: "searxng",
        query: "限定类别",
        categories: "searxng:News",
        load: { configPath, secretsPath, env: {} },
        logger: silentLogger,
        codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
      }),
      "single qualified searxng",
    );
    expect(result.record.ok).toBe(true);
    expect(stub.calls).toHaveLength(2);
    expect(new URL(stub.calls[0]!.url).pathname).toBe("/config");
    const searchCalls = stub.calls.filter((call) => new URL(call.url).pathname === "/search");
    expect(searchCalls).toHaveLength(1);
    const params = new URL(searchCalls[0]!.url).searchParams;
    expect(params.get("categories")).toBe("News");
    expect(params.has("engines")).toBe(false);
  });

  it("单源边界：空 searxng: 与冲突源限定类别直接 invalid 且不外发", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_200_000);
    const { root, configPath, secretsPath } = makeTempConfig();
    const stub = makeFetchStub(async (url) => {
      throw new Error(`不应请求：${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const cases = [
      { sourceId: "searxng:", categories: "general" },
      { sourceId: "searxng:exa", categories: "general" },
      { sourceId: "searxng:mock", categories: "gateway.search:exa:" },
      { sourceId: "searxng:mock", categories: "gateway.search:exa:general" },
      { sourceId: "searxng", categories: "gateway.search:exa:general" },
    ];
    for (const [index, item] of cases.entries()) {
      const result = await settleVirtual(
        runSingleSource({
          outDir: join(root, `single-invalid-${index}`),
          sourceId: item.sourceId,
          categories: item.categories,
          query: "边界",
          load: { configPath, secretsPath, env: {} },
          logger: silentLogger,
          codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
        }),
        `single invalid ${index}`,
      );
      expectInvalidSingleSourceRecord(result.record);
      expectNoSkippedMetricTiming(result.record);
      expectZeroSingleCriticalPath(result.record);
    }
    expect(stub.calls).toHaveLength(0);
  });

  it("单源 provider 的源限定类别矛盾时直接 invalid 且不外发", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_300_000);
    const { root, configPath, secretsPath } = makeTempConfig({ deepseek: true });
    const stub = makeFetchStub(async (url) => {
      throw new Error(`不应请求：${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const result = await settleVirtual(
      runSingleSource({
        outDir: join(root, "single-provider-mismatch"),
        sourceId: "gateway.upstream:deepseek",
        categories: "gateway.search:exa:general",
        query: "矛盾",
        load: { configPath, secretsPath, env: {} },
        logger: silentLogger,
        codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
      }),
      "single provider mismatch",
    );
    expect(result.record.ok).toBe(false);
    expect(result.record.errorCode).toBe("SEARCH_INVALID");
    expect(result.record.outcomeKind).toBe("invalid");
    expect(result.record.upstreamInvoked).toBe(false);
    expect(result.record.sourceMetrics[0]).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "invalid",
      error: { kind: "invalid" },
    });
    expect(result.record.sourceMetrics[0]?.callMs).toBeUndefined();
    expect(result.record.criticalPath?.sourceIntervals).toEqual([]);
    expect(result.record.criticalPath?.upstreamWorkMs).toBe(0);
    expect(result.record.criticalPath?.upstreamSpanMs).toBe(0);
    expect(stub.calls).toHaveLength(0);
  });

  it("单源 gateway provider 经 ctx.config.request 传递 language/safeSearch 且只外发一次", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_400_000);
    const { root, configPath, secretsPath } = makeTempConfig({ tavily: true });
    const stub = makeFetchStub(async (url, init) => {
      if (url !== "https://api.tavily.com/search") throw new Error(`意外请求：${url}`);
      const body = JSON.parse(String(init.body)) as { topic?: string; language?: string; safe_search?: boolean };
      expect(body.topic).toBe("news");
      expect(body.language).toBe("zh-CN");
      expect(body.safe_search).toBe(true);
      return new Response(
        JSON.stringify({
          results: [{ url: "https://tavily.example/one", title: "Tavily One", content: "c", score: 0.8 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", stub.fetch);
    const result = await settleVirtual(
      runSingleSource({
        outDir: join(root, "single-tavily"),
        sourceId: "gateway.search:tavily",
        query: "参数",
        language: "zh-CN",
        safeSearch: "2",
        categories: "gateway.search:tavily:news",
        load: { configPath, secretsPath, env: {} },
        logger: silentLogger,
        codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
      }),
      "single tavily",
    );
    expect(result.record.ok).toBe(true);
    expect(result.record.finalCount).toBe(1);
    expect(stub.calls).toHaveLength(1);
  });

  it("单源 provider 直接调用复用注册表与凭据解析，不经过 searxng", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_500_000);
    const { root, configPath, secretsPath } = makeTempConfig({ deepseek: true });
    const outDir = join(root, "single-provider");
    let searxngCalls = 0;
    let deepseekCalls = 0;
    const stub = makeFetchStub(async (url, init) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/search") {
        searxngCalls += 1;
        throw new Error("单源 provider 不应请求 searxng");
      }
      if (parsed.pathname === "/v1/tools/search") {
        deepseekCalls += 1;
        expect(JSON.parse(String(init.body)).count).toBe(4);
        return new Response(
          JSON.stringify({
            results: [
              { url: "https://deepseek.example/one", title: "DS One", summary: "s", rerank_score: 2.0 },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`意外请求：${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const result = await settleVirtual(
      runSingleSource({
        outDir,
        sourceId: "deepseek",
        query: "单源 provider 隐私词",
        numResults: 1,
        recallLimit: 4,
        load: { configPath, secretsPath, env: {} },
        logger: silentLogger,
        codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
      }),
      "single provider",
    );
    expect(result.manifest.measurementBoundary).toBe("single-source");
    expect(result.record.ok).toBe(true);
    expect(result.record.sourceId).toBe("gateway.upstream:deepseek");
    expect(result.manifest.parameters.recallLimitRequested).toBe(4);
    expect(result.record.sourceMetrics[0]?.recallLimit).toBe(4);
    expect(result.record.finalCount).toBe(1);
    expect(result.record.sourceMetrics[0]).toMatchObject({ sourceId: "gateway.upstream:deepseek", role: "explicit", status: "success" });
    expect(searxngCalls).toBe(0);
    expect(deepseekCalls).toBe(1);
    expect(readArtifacts(outDir)).not.toContain("单源 provider 隐私词");
    expect(readArtifacts(outDir)).not.toContain("sk-run-secret");
  });

  it("单源 provider 超时不依赖底层 fetch 响应 AbortSignal，且记为 timeout 而非 cancelled", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_600_000);
    const { root, configPath, secretsPath } = makeTempConfig({ deepseek: true });
    const outDir = join(root, "single-timeout");
    const stub = makeFetchStub((url) => {
      if (url.includes("deepseek.test")) {
        // 模拟忽略 AbortSignal 的挂起请求：预算到点后仍必须返回终态。
        return new Promise<Response>(() => {});
      }
      throw new Error(`意外请求：${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const result = await settleVirtual(
      runSingleSource({
        outDir,
        sourceId: "gateway.upstream:deepseek",
        query: "单源超时",
        recallLimit: 3,
        load: { configPath, secretsPath, env: {} },
        logger: silentLogger,
        codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
      }),
      "single timeout",
      500,
    );
    expect(result.record.ok).toBe(false);
    expect(result.record.errorCode).toBe("SEARCH_TIMEOUT");
    expect(result.record.timedOut).toBe(true);
    expect(result.record.cancelled).toBe(false);
    expect(result.record.sourceMetrics[0]).toMatchObject({
      sourceId: "gateway.upstream:deepseek",
      status: "timeout",
      recallLimit: 3,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("并发矩阵 2/3/5 槽分别记录提交并发与网关并发上限", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000_000);
    const { root, configPath, secretsPath } = makeTempConfig();
    const outDir = join(root, "matrix");
    vi.stubGlobal("fetch", searxngStub({ delayMs: 5, resultCount: 1 }).fetch);
    const matrix = await settleVirtual(
      runConcurrencyMatrix({
        outDir,
        rounds: 1,
        limits: [2, 3, 5],
        load: { configPath, secretsPath, env: {} },
        logger: silentLogger,
        codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
      }),
      "matrix run",
      3000,
    );
    expect(matrix.runs).toHaveLength(3);
    expect(matrix.summary.limits).toEqual([2, 3, 5]);
    expect(matrix.summary.submitConcurrency).toBe(5);
    for (const limit of [2, 3, 5]) {
      const runDir = join(outDir, `concurrency-${limit}`);
      expect(existsSync(join(runDir, "manifest.json"))).toBe(true);
      const manifest = JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8")) as {
        status: string;
        parameters: { gatewayConcurrencyLimit: number; submitConcurrency: number };
        dataset: { totalQueries: number };
      };
      expect(manifest.status).toBe("completed");
      expect(manifest.parameters.gatewayConcurrencyLimit).toBe(limit);
      expect(manifest.parameters.submitConcurrency).toBe(5);
      expect(manifest.dataset.totalQueries).toBe(5);
    }
    const matrixReport = readFileSync(join(outDir, "matrix-report.md"), "utf8");
    expect(matrixReport).toContain("提交并发量：5");
    expect(matrixReport).toContain("2, 3, 5");
    expect(matrixReport).toContain("除网关并发上限外");
    const comparison = compareRuns(join(outDir, "concurrency-2"), join(outDir, "concurrency-5"));
    expect(comparison.comparability.comparable).toBe(false);
    expect(comparison.differences.configuration.some((d) => d.path.includes("gatewayConcurrencyLimit") || d.path.includes("max_concurrent"))).toBe(true);
    expect(comparison.warnings.join("\n")).toContain("配置不一致");
  });

  it("对比：配置差异与快速空返回不得当作性能提升", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(4_000_000);
    const { root, configPath, secretsPath } = makeTempConfig();
    const common = {
      rounds: 1,
      overrides: { concurrency: 2 },
      load: { configPath, secretsPath, env: {} },
      logger: silentLogger,
      codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
    };
    const baselineDir = join(root, "baseline");
    vi.stubGlobal("fetch", searxngStub({ delayMs: 10, resultCount: 2 }).fetch);
    await settleVirtual(runBenchmark({ ...common, outDir: baselineDir }), "baseline");
    vi.unstubAllGlobals();
    const candidateDir = join(root, "candidate-empty-fast");
    vi.stubGlobal("fetch", searxngStub({ delayMs: 1, resultCount: 0 }).fetch);
    await settleVirtual(runBenchmark({ ...common, outDir: candidateDir }), "candidate");
    const comparison = compareRuns(baselineDir, candidateDir);
    expect(comparison.differences.load).toEqual([]);
    expect(comparison.warnings.join("\n")).toContain("不能解释为性能提升");
    expect(comparison.warnings.join("\n")).toContain("快速空返回");
    expect(comparison.metricDeltas.find((d) => d.metric === "overall.latency.wallMs.avg")?.delta).toBeLessThan(0);
    expect(comparison.metricDeltas.find((d) => d.metric === "overall.finalNonEmptyRate")?.delta).toBeLessThan(0);
    const outCompare = join(root, "compare-out");
    const paths = writeComparisonOutputs(outCompare, comparison);
    expect(existsSync(paths.jsonPath)).toBe(true);
    expect(existsSync(paths.markdownPath)).toBe(true);
    const markdown = readFileSync(paths.markdownPath, "utf8");
    expect(markdown).toContain("基线对比");
    expect(markdown).toContain("不能解释为性能提升");
    expect(markdown).toContain("eval/run_eval.py");
    expect(markdown).not.toContain("量子计算最新突破");
    expect(markdown).not.toContain("缓存差异");

    vi.unstubAllGlobals();
    const configDir = join(root, "candidate-config-diff");
    vi.stubGlobal("fetch", searxngStub({ delayMs: 1, resultCount: 2 }).fetch);
    await settleVirtual(
      runBenchmark({ ...common, overrides: { concurrency: 3 }, outDir: configDir }),
      "candidate config diff",
    );
    const configComparison = compareRuns(baselineDir, configDir);
    expect(configComparison.differences.configuration.length).toBeGreaterThan(0);
    expect(configComparison.comparability.comparable).toBe(false);
    expect(configComparison.comparability.reasons.join("\n")).toContain("配置");
    expect("cache" in configComparison.differences).toBe(false);
    const regenerated = regenerateRunReport(configDir);
    expect(regenerated.report).toContain("搜索性能与观测报告");
  });
});
