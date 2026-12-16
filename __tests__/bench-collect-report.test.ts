import { afterEach, describe, expect, it, vi } from "vitest";
import { Logger } from "../src/logger.js";
import { ErrorCodes } from "../src/utils/errors.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import type { CriticalPathMetric } from "../src/search/metrics.js";
import type { RequestRecord, RunManifest } from "../bench/types.js";
import { collectRequestRecord, parseRenderedOutcome } from "../bench/collect.js";
import {
  computeRequestGroupStats,
  computeSummary,
  QUANTILE_ALGORITHM,
  quantileSorted,
} from "../bench/stats.js";
import { renderReport } from "../bench/report.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";
import { delayWithSignal, makeFetchStub } from "./helpers/network.js";
import { FakeCorpusStore, FakeEmbeddingProvider } from "./helpers/fakes.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };
const SEARXNG_URL = "http://searx.test";
const DEEPSEEK_BASE = "http://deepseek.test/v1/tools";
const JSON_HEADERS = { "Content-Type": "application/json" };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function settleVirtual<T>(promise: Promise<T>, label: string, maxMs = 500): Promise<T> {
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

type SearxngMode = "ok" | "empty" | "slow" | "timeout" | "http429" | "http500";
type DeepseekMode = "ok" | "empty" | "slow" | "auth" | "rate" | "timeout" | "http500";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function makeStub(searxngMode: SearxngMode, deepseekMode: DeepseekMode) {
  return makeFetchStub(async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/config") {
      return jsonResponse({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
    }
    if (parsed.pathname === "/search") {
      const payload = jsonResponse({
        query: parsed.searchParams.get("q") ?? "",
        results:
          searxngMode === "ok" || searxngMode === "slow"
            ? [
                {
                  url: "https://searx.example/one",
                  title: "Searx One",
                  content: "content",
                  engine: "mock",
                  score: 0.8,
                },
              ]
            : [],
      });
      if (searxngMode === "timeout") {
        return delayWithSignal(80, () => payload, init.signal);
      }
      if (searxngMode === "slow") {
        return delayWithSignal(10, () => payload, init.signal);
      }
      if (searxngMode === "http429") return new Response("too many requests", { status: 429 });
      if (searxngMode === "http500") return new Response("upstream error", { status: 500 });
      return payload;
    }
    if (parsed.pathname === "/v1/tools/search") {
      const body = jsonResponse(
        deepseekMode === "empty"
          ? { results: [] }
          : {
              results: [
                {
                  url: "https://deepseek.example/one",
                  title: "DeepSeek One",
                  summary: "summary",
                  rerank_score: 2.1,
                },
              ],
            },
        deepseekMode === "auth" ? 401 : deepseekMode === "rate" ? 429 : deepseekMode === "http500" ? 500 : 200,
      );
      if (deepseekMode === "timeout") return delayWithSignal(80, () => body, init.signal);
      if (deepseekMode === "slow") return delayWithSignal(10, () => body, init.signal);
      return body;
    }
    throw new Error(`意外请求：${url}`);
  });
}

function makeService(
  stubFetch: ReturnType<typeof makeFetchStub>["fetch"],
  options: { semantic?: boolean; embedding?: FakeEmbeddingProvider; corpus?: FakeCorpusStore } = {},
) {
  vi.stubGlobal("fetch", stubFetch);
  const settings = makeSettings({
    searxng: { url: SEARXNG_URL, timeout_ms: 50 },
    search: {
      quota_enabled: false,
      cache_ttl_ms: 300000,
      max_concurrent: 2,
      max_results: 5,
      routing: { categories: { general: { resident: ["searxng", "gateway.upstream:deepseek"], order: ["searxng", "gateway.upstream:deepseek"] } } },
      deepseek: {
        enabled: true,
        mode: "raw",
        limit: 5,
        api: { base_url: DEEPSEEK_BASE, timeout_ms: 30 },
      },
    },
    rerank: { enabled: false, engine_boost: {} },
    ad_filter: { enabled: false, level: "off" },
    embedding: { enabled: options.semantic === true },
    corpus: { enabled: options.semantic === true },
  });
  const captured: SearchMetrics[] = [];
  const svc = createSearchService(
    searchServiceDeps(settings, makeSecrets({ search: { deepseek: { api_key: "test-key" } } })),
    domainFilter,
    silentLogger,
    {
      ...(options.embedding ? { embeddingProvider: options.embedding } : {}),
      ...(options.corpus ? { corpus: options.corpus } : {}),
      metricsSink: (metrics) => captured.push(metrics),
    },
  );
  return { svc, captured, settings };
}

async function runSimulatedCase(
  searxngMode: SearxngMode,
  deepseekMode: DeepseekMode,
  options: { semantic?: boolean; embedding?: FakeEmbeddingProvider; corpus?: FakeCorpusStore } = {},
) {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const stub = makeStub(searxngMode, deepseekMode);
  const { svc, captured } = makeService(stub.fetch, options);
  const query = "bench fake query";
  const outcome = await settleVirtual(svc.search({ query, numResults: 5 }), `search ${searxngMode}/${deepseekMode}`);
  expect(captured.length).toBeLessThanOrEqual(1);
  const metrics = captured.at(-1);
  const record = collectRequestRecord({
    runId: "test-run",
    requestId: "req-1",
    queryId: "q-1",
    query,
    params: { query, numResults: 5 },
    submittedAt: new Date(Date.now() - 5).toISOString(),
    finishedAt: new Date().toISOString(),
    wallMs: 5,
    outcome,
    ...(metrics ? { metrics } : {}),
    round: 1,
    slot: 0,
    submitOrder: 0,
    requestedLimit: 5,
    effectiveLimit: 5,
    semanticEnabled: options.semantic === true,
    secretValues: ["test-key"],
  });
  expect(JSON.stringify(record)).not.toContain(query);
  expect(vi.getTimerCount()).toBe(0);
  return { outcome, metrics, record };
}

describe("假源模拟（复用现有 network/fakes 与 Vitest 虚拟时钟）", () => {
  it("慢响应与正常返回：采集墙钟/队列/批次等原始打点，并标注缺失的主线增量指标", async () => {
    const { outcome, metrics, record } = await runSimulatedCase("slow", "slow");
    expect(outcome.ok).toBe(true);
    expect(metrics).toBeDefined();
    expect(record.ok).toBe(true);
    expect(record.finalCount).toBe(2);
    expect(record.localOnly).toBe(false);
    expect(record.upstreamInvoked).toBe(true);
    expect(record.realtimeUpstreamHit).toBe(true);
    // 主线已提供 T-02/T-03/T-04 增量字段：直接消费 metrics，不再回退 legacy。
    expect(record.sourceMetricsOrigin).toBe("metrics");
    expect(record.sourceMetrics.some((s) => s.sourceId === "gateway.upstream:deepseek")).toBe(true);
    expect(record.sourceMetrics.some((s) => s.role === "searxng")).toBe(true);
    expect(record.metrics?.queueMs).toEqual(expect.any(Number));
    expect(record.metrics?.batchTimings).toBeInstanceOf(Array);
    expect(record.metrics?.generalWaitMs).toEqual(expect.any(Number));
    expect(record.metrics?.query).toBeUndefined();
    expect(record.metricsMissing).toEqual([]);
    expect(record.criticalPathOrigin).toBe("metrics");
    expect(record.criticalPathMissing).toEqual([]);
    expect(record.metrics?.finalCount).toBe(2);
    expect(record.metrics?.resultSources).toEqual(
      expect.arrayContaining(["searxng", "gateway.upstream:deepseek"]),
    );
    expect(record.derivation).not.toContain("finalCount=rendered-text");
  });

  it("空结果：成功且候选为空不当作上游故障", async () => {
    const { outcome, record } = await runSimulatedCase("empty", "empty");
    expect(outcome.ok).toBe(true);
    expect(record.ok).toBe(true);
    expect(record.finalCount).toBe(0);
    expect(record.outcomeKind).toBe("empty");
    expect(record.realtimeUpstreamHit).toBe(false);
    expect(record.degraded).toBe(false);
    expect(record.timedOut).toBe(false);
  });

  it("鉴权失败：沿用 SEARCH_AUTH_REQUIRED，不误判超时/限流", async () => {
    const { outcome, record } = await runSimulatedCase("http500", "auth");
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(ErrorCodes.SEARCH_AUTH_REQUIRED);
    expect(record.ok).toBe(false);
    expect(record.errorCode).toBe(ErrorCodes.SEARCH_AUTH_REQUIRED);
    expect(record.timedOut).toBe(false);
    expect(record.rateLimited).toBe(false);
  });

  it("限流 429：标记 rateLimited 且保留上游错误码", async () => {
    const { outcome, record } = await runSimulatedCase("http429", "rate");
    expect(outcome.ok).toBe(false);
    expect(record.ok).toBe(false);
    expect(record.rateLimited).toBe(true);
    expect(record.timedOut).toBe(false);
  });

  it("超时：虚拟时钟到点返回 SEARCH_TIMEOUT 并清理计时器", async () => {
    const { outcome, record } = await runSimulatedCase("timeout", "timeout");
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(ErrorCodes.SEARCH_TIMEOUT);
    expect(record.timedOut).toBe(true);
  });

  it("部分成功：一个源成功一个源鉴权失败，保留可用结果并标记降级", async () => {
    const { outcome, record } = await runSimulatedCase("ok", "auth");
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toContain("以下结果不含 DeepSeek");
    expect(record.ok).toBe(true);
    expect(record.finalCount).toBeGreaterThanOrEqual(1);
    expect(record.degraded).toBe(true);
    expect(record.incomplete).toBe(true);
    expect(record.sourceMetrics.some((s) => s.sourceId === "gateway.upstream:deepseek" && s.status === "failed")).toBe(true);
    expect(record.sourceMetrics.some((s) => s.role === "searxng" && s.status === "success")).toBe(true);
  });

  it("语义层失败：复用 FakeEmbeddingProvider/FakeCorpusStore，区分语义降级与配置关闭", async () => {
    const embedding = new FakeEmbeddingProvider(4, true);
    const corpus = new FakeCorpusStore();
    const { record } = await runSimulatedCase("ok", "empty", {
      semantic: true,
      embedding,
      corpus,
    });
    expect(embedding.probeCalls).toBe(0);
    expect(record.semanticStatus).toBe("degraded");
    expect(record.semanticFailure).toBe(true);
    expect(record.degraded).toBe(true);
  });

  it("降级统计：被路由策略排除/显式模式未列入的跳过不算降级", () => {
    const metrics: SearchMetrics = {
      query: "策略跳过",
      cacheHit: false,
      totalMs: 4,
      preMs: 1,
      queueMs: 0,
      batchTimings: [],
      generalWaitMs: 0,
      upstreamMs: 2,
      upstreamBatches: 1,
      upstreamRaw: 1,
      engineCounts: { mock: 1 },
      localMs: 1,
      mergeMs: 0,
      renderMs: 0,
      residualMs: 1,
      semantic: null,
      degraded: false,
      requestId: "svc-policy-skip",
      category: "general",
      categories: ["general"],
      cacheStatus: "miss",
      resultLimit: 5,
      totalBudgetMs: 1000,
      routeMs: 0,
      filterMs: 1,
      fusionMs: 0,
      semanticMs: 0,
      semanticStatus: "disabled",
      finalCount: 1,
      resultSources: ["gateway.search:ok"],
      outcome: "success",
      incomplete: false,
      localOnly: false,
      sourceMetrics: [
        {
          sourceId: "gateway.search:ok",
          role: "rotating",
          batch: 1,
          planned: true,
          called: true,
          status: "success",
          rawCount: 1,
          cleanedCount: 1,
          independentContribution: 1,
          sharedCandidates: 0,
        },
        {
          sourceId: "gateway.search:excluded",
          role: "rotating",
          batch: 0,
          planned: false,
          called: false,
          status: "skipped",
          skipReason: "excluded",
        },
        {
          sourceId: "gateway.search:not-listed",
          role: "rotating",
          batch: 0,
          planned: false,
          called: false,
          status: "skipped",
          skipReason: "not_allowed",
        },
      ],
    };
    const record = collectRequestRecord({
      runId: "run",
      requestId: "req-policy-skip",
      queryId: "policy-skip",
      query: "策略跳过",
      params: { query: "策略跳过" },
      submittedAt: new Date(0).toISOString(),
      finishedAt: new Date(4).toISOString(),
      wallMs: 4,
      outcome: { ok: true, text: "# Search: x\n\n## 结果\n\n1. [Hit](https://ok.example) · mock" },
      metrics,
      round: 1,
      slot: 0,
      submitOrder: 0,
      requestedLimit: 5,
      effectiveLimit: 5,
      semanticEnabled: false,
    });
    expect(record.degraded).toBe(false);
    expect(record.incomplete).toBe(false);
    expect(record.ok).toBe(true);
  });

  it("取消：主线 outcome/sourceMetrics 状态被计入取消统计", () => {
    const criticalPath: CriticalPathMetric = {
      wallMs: 4,
      upstreamWorkMs: 4,
      upstreamSpanMs: 4,
      globalQueueMs: 0,
      concurrencyPeak: 1,
      blockingStage: "upstream",
      blockingSource: "gateway.upstream:demo",
      stages: { route: 0, upstream: 4 },
      sourceIntervals: [{ sourceId: "gateway.upstream:demo", startMs: 0, endMs: 4 }],
    };
    const metrics: SearchMetrics = {
      query: "取消查询正文",
      cacheHit: false,
      totalMs: 4,
      preMs: 0,
      queueMs: 0,
      batchTimings: [],
      generalWaitMs: 0,
      upstreamMs: 0,
      upstreamBatches: 0,
      upstreamRaw: 0,
      engineCounts: {},
      localMs: 0,
      mergeMs: 0,
      renderMs: 0,
      residualMs: 0,
      semantic: null,
      degraded: false,
      requestId: "svc-req-1",
      category: "general",
      categories: ["general"],
      cacheStatus: "miss",
      resultLimit: 5,
      totalBudgetMs: 1000,
      routeMs: 0,
      filterMs: 0,
      fusionMs: 0,
      semanticMs: 0,
      semanticStatus: "disabled",
      finalCount: 0,
      resultSources: [],
      outcome: "cancelled",
      incomplete: false,
      localOnly: false,
      sourceMetrics: [
        {
          sourceId: "gateway.upstream:demo",
          role: "resident",
          batch: 1,
          planned: true,
          called: true,
          status: "cancelled",
          callMs: 4,
          startedAtMs: 0,
          endedAtMs: 4,
          queueMs: 0,
          rawCount: 0,
          cleanedCount: 0,
          error: { kind: "cancelled", message: "请求已取消" },
        },
      ],
      criticalPath,
    };
    const record = collectRequestRecord({
      runId: "run",
      requestId: "req-cancel",
      queryId: "cancel",
      query: "取消查询正文",
      params: { query: "取消查询正文" },
      submittedAt: new Date(0).toISOString(),
      finishedAt: new Date(4).toISOString(),
      wallMs: 4,
      outcome: { ok: false, code: ErrorCodes.SEARCH_TIMEOUT, text: "cancelled" },
      metrics,
      round: 1,
      slot: 0,
      submitOrder: 0,
      requestedLimit: 5,
      effectiveLimit: 5,
      semanticEnabled: true,
    });
    expect(record.cancelled).toBe(true);
    expect(record.sourceMetricsOrigin).toBe("metrics");
    expect(record.sourceMetrics[0]!.status).toBe("cancelled");
    expect(record.criticalPathOrigin).toBe("metrics");
    expect(record.metricsMissing).toEqual([]);
    expect(JSON.stringify(record)).not.toContain("取消查询正文");
    const stats = computeRequestGroupStats("overall", [record]);
    expect(stats.cancelRate).toEqual({ numerator: 1, denominator: 1, rate: 1 });
  });

  it("渲染文本解析：区分本地召回与纯本地结果", () => {
    const localOnly = parseRenderedOutcome(
      "# Search: x\n\n*1 个结果*\n\n## 结果\n\n1. [A](https://a.example) · 本地缓存\n   正文",
    );
    expect(localOnly).toEqual({ finalCount: 1, localRecallCount: 1, localOnly: true });
    const mixed = parseRenderedOutcome(
      "# Search: x\n\n*2 个结果*\n\n## 结果\n\n1. [A](https://a.example) · 本地缓存\n\n2. [B](https://b.example)",
    );
    expect(mixed).toEqual({ finalCount: 2, localRecallCount: 1, localOnly: false });
    const empty = parseRenderedOutcome("# Search: x\n\n*0 个结果*\n\n## 结果\n\n*没有找到结果。*");
    expect(empty).toEqual({ finalCount: 0, localRecallCount: 0, localOnly: false });
  });
});

describe("主线条目 sourceMetrics/criticalPath 的统计与报告（T-02/T-03/T-04/T-09）", () => {
  function makeManifest(records: RequestRecord[]): RunManifest {
    return {
      schemaVersion: 1,
      runId: "run-report",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(1).toISOString(),
      status: "completed",
      factoryId: "formal-service",
      codeVersion: { packageVersion: "test", gatewayVersion: "test", gitCommit: "abc", gitBranch: "test", gitDirty: false },
      testTime: { startedAt: new Date(0).toISOString(), finishedAt: new Date(10).toISOString(), timezone: "UTC" },
      dataset: { version: "test", digest: "digest", rounds: 1, queriesPerRound: 2, totalQueries: records.length },
      measurementBoundary: "service",
      parameters: {
        scenario: "standard",
        rounds: 1,
        queriesPerRound: 2,
        submitConcurrency: 2,
        gatewayConcurrencyLimit: 2,
        gatewayConcurrencyConfigured: 2,
        numResultsRequested: 5,
      },
      config: {
        configPath: "/tmp/gateway.yaml",
        secretsPath: "/tmp/secrets.yaml",
        workingDirectory: "/tmp",
        configDigest: "cfg",
        effectiveSettings: {},
        overrides: [],
        warnings: [],
      },
      redaction: { applied: true, policyVersion: 1, notes: ["test"] },
      runtime: {
        sources: [],
        enabledSourceIds: [],
        dependencies: {},
        warnings: [],
      },
      progress: { plannedCount: records.length, completedCount: records.length, missingCount: 0, updatedAt: new Date(1).toISOString() },
      missingRequestIds: [],
    };
  }

  function baseMetrics(overrides: Partial<SearchMetrics>): SearchMetrics {
    return {
      query: "隐私查询词",
      cacheHit: false,
      totalMs: 20,
      preMs: 5,
      queueMs: 5,
      batchTimings: [{ engines: "", ms: 5, results: 1 }],
      generalWaitMs: 0,
      upstreamMs: 5,
      upstreamBatches: 1,
      upstreamRaw: 2,
      engineCounts: { mock: 1 },
      localMs: 2,
      mergeMs: 3,
      renderMs: 1,
      residualMs: 4,
      semantic: null,
      degraded: false,
      requestId: "svc-req",
      category: "general",
      categories: ["general"],
      cacheStatus: "miss",
      resultLimit: 5,
      totalBudgetMs: 1000,
      routeMs: 1,
      filterMs: 2,
      fusionMs: 3,
      semanticMs: 0,
      semanticStatus: "disabled",
      finalCount: 2,
      resultSources: ["gateway.upstream:fast", "gateway.upstream:slow"],
      outcome: "success",
      incomplete: false,
      localOnly: false,
      ...overrides,
    };
  }

  function makeRecord(overrides: {
    requestId: string;
    query: string;
    category: string;
    categories?: string;
    metrics: SearchMetrics;
    ok: boolean;
    wallMs: number;
    text: string;
    errorCode?: string;
    submittedAt?: string;
    finishedAt?: string;
    round?: number;
    slot?: number;
  }): RequestRecord {
    return collectRequestRecord({
      runId: "run-report",
      requestId: overrides.requestId,
      queryId: overrides.requestId,
      query: overrides.query,
      params: { query: overrides.query, ...(overrides.categories ? { categories: overrides.categories } : {}) },
      submittedAt: overrides.submittedAt ?? new Date(0).toISOString(),
      finishedAt: overrides.finishedAt ?? new Date(20).toISOString(),
      wallMs: overrides.wallMs,
      outcome: {
        ok: overrides.ok,
        ...(overrides.errorCode ? { code: overrides.errorCode as never } : {}),
        text: overrides.text,
      },
      metrics: overrides.metrics,
      round: overrides.round ?? 1,
      slot: overrides.slot ?? 0,
      submitOrder: 0,
      requestedLimit: 5,
      effectiveLimit: 5,
      semanticEnabled: false,
    });
  }

  it("重叠源关键路径、源/批次分组与分位数口径", () => {
    const cpA: CriticalPathMetric = {
      wallMs: 55,
      upstreamWorkMs: 60,
      upstreamSpanMs: 50,
      globalQueueMs: 5,
      concurrencyPeak: 2,
      blockingStage: "upstream",
      blockingSource: "gateway.upstream:slow",
      stages: { route: 1, global_queue: 5, upstream: 50, filter: 2, fusion: 3, semantic: 0, render: 1 },
      sourceIntervals: [
        { sourceId: "gateway.upstream:fast", startMs: 0, endMs: 10 },
        { sourceId: "gateway.upstream:slow", startMs: 0, endMs: 50 },
      ],
    };
    const recordA = makeRecord({
      requestId: "r-a",
      query: "隐私查询词A",
      category: "general",
      wallMs: 55,
      ok: true,
      text: "# Search: 隐私查询词A\n\n*2 个结果*\n\n## 结果\n\n1. [A](https://a.example)\n\n2. [B](https://b.example)",
      submittedAt: new Date(10_000).toISOString(),
      finishedAt: new Date(10_055).toISOString(),
      metrics: baseMetrics({
        query: "隐私查询词A",
        criticalPath: cpA,
        finalCount: 2,
        resultSources: ["gateway.upstream:fast", "gateway.upstream:slow"],
        outcome: "success",
        sourceMetrics: [
          {
            sourceId: "gateway.upstream:fast",
            role: "rotating",
            batch: 1,
            planned: true,
            called: true,
            status: "success",
            queueMs: 2,
            callMs: 10,
            startedAtMs: 0,
            endedAtMs: 10,
            rawCount: 2,
            cleanedCount: 2,
            independentContribution: 1,
            sharedCandidates: 0,
            billing: { calls: 1, billedCalls: 1, estimatedCostUsd: 0.001, billingKnown: true },
          },
          {
            sourceId: "gateway.upstream:slow",
            role: "rotating",
            batch: 2,
            planned: true,
            called: true,
            status: "success",
            queueMs: 3,
            callMs: 50,
            startedAtMs: 0,
            endedAtMs: 50,
            rawCount: 3,
            cleanedCount: 2,
            independentContribution: 2,
            sharedCandidates: 1,
            billing: { calls: 1, billingKnown: false },
          },
          {
            sourceId: "gateway.upstream:fallback",
            role: "fallback",
            batch: 3,
            planned: true,
            called: false,
            status: "not_triggered",
            skipReason: "usable_results",
          },
        ],
      }),
    });
    const cpB: CriticalPathMetric = {
      wallMs: 31,
      upstreamWorkMs: 30,
      upstreamSpanMs: 30,
      globalQueueMs: 0,
      concurrencyPeak: 1,
      blockingStage: "upstream",
      blockingSource: "searxng:mock",
      stages: { route: 0, global_queue: 0, upstream: 30, render: 1 },
      sourceIntervals: [{ sourceId: "searxng:mock", startMs: 0, endMs: 30 }],
    };
    const recordB = makeRecord({
      requestId: "r-b",
      query: "隐私查询词B",
      category: "news",
      categories: "news",
      wallMs: 31,
      ok: false,
      errorCode: ErrorCodes.SEARCH_TIMEOUT,
      text: "[SEARCH_TIMEOUT] 搜索失败（timeout）：searxng 请求超时",
      submittedAt: new Date(10_001).toISOString(),
      finishedAt: new Date(10_032).toISOString(),
      metrics: baseMetrics({
        query: "隐私查询词B",
        category: "news",
        categories: ["news"],
        criticalPath: cpB,
        outcome: "timeout",
        errorCode: ErrorCodes.SEARCH_TIMEOUT,
        finalCount: 0,
        resultSources: [],
        incomplete: true,
        sourceMetrics: [
          {
            sourceId: "searxng:mock",
            role: "searxng",
            batch: 1,
            planned: true,
            called: true,
            status: "timeout",
            queueMs: 0,
            callMs: 30,
            startedAtMs: 0,
            endedAtMs: 30,
            rawCount: 0,
            cleanedCount: 0,
            error: { kind: "timeout", message: "searxng timeout", retryable: true },
          },
        ],
      }),
    });
    expect(JSON.stringify(recordA)).not.toContain("隐私查询词A");
    expect(JSON.stringify(recordB)).not.toContain("隐私查询词B");
    const manifest = makeManifest([recordA, recordB]);
    const summary = computeSummary(manifest, [recordA, recordB]);
    expect(summary.quantileAlgorithm).toBe(QUANTILE_ALGORITHM);
    expect(quantileSorted([10, 20, 30, 40], 0.9)).toBeCloseTo(37, 6);
    expect(quantileSorted([10, 20, 30, 40], 0.5)).toBeCloseTo(25, 6);
    expect(summary.overall.sampleCount).toBe(2);
    expect(summary.overall.successRate.rate).toBe(0.5);
    expect(summary.overall.finalNonEmptyRate).toEqual({ numerator: 1, denominator: 2, rate: 0.5 });
    expect(summary.overall.timeoutRate.rate).toBe(0.5);
    expect(summary.overall.realtimeUpstreamResultRate).toEqual({ numerator: 1, denominator: 2, rate: 0.5 });
    expect(summary.overall.latency.wallMs.avg).toBeCloseTo(43, 6);
    expect(summary.byCategory.general?.sampleCount).toBe(1);
    expect(summary.byCategory.news?.timeoutRate.rate).toBe(1);
    expect(summary.bySource["gateway.upstream:fast"]?.contribution).toMatchObject({
      known: true,
      independentTotal: 1,
      sharedTotal: 0,
    });
    expect(summary.bySource["gateway.upstream:slow"]?.contribution).toMatchObject({
      known: true,
      independentTotal: 2,
      sharedTotal: 1,
    });
    expect(summary.bySource["gateway.upstream:fallback"]?.notTriggeredCount).toBe(1);
    expect(summary.byBatch["batch-1"]?.calledCount).toBe(2);
    expect(summary.byBatch["batch-2"]?.calledCount).toBe(1);

    const cp = summary.criticalPathSummary;
    expect(cp.metricsOriginCount).toBe(2);
    expect(cp.upstreamWorkMs.avg).toBe(45);
    expect(cp.upstreamSpanMs.avg).toBe(40);
    expect(cp.overlapDetectedCount).toBe(1);
    expect(cp.blockingSourceCounts["gateway.upstream:slow"]).toBe(1);
    expect(cp.blockingStageCounts.upstream).toBe(2);
    expect(cp.batchTimeline.multiBatchRecords).toBe(1);
    expect(cp.batchTimeline.overlappingBatchRecords).toBe(1);

    const report = renderReport(manifest, summary);
    expect(report).toContain("分位数算法：linear interpolation (R-7 / type 7)");
    expect(report).toContain("测量边界：**service**");
    expect(report).toContain("按类别分组");
    expect(report).toContain("按源分组");
    expect(report).toContain("按批次分组");
    expect(report).toContain("关键路径（T-04）");
    expect(report).toContain("upstreamWorkMs");
    expect(report).toContain("upstreamSpanMs");
    expect(report).toContain("eval/run_eval.py");
    expect(report).toContain("独立=1 / 共享=0");
    expect(report).not.toContain("隐私查询词A");
    expect(report).not.toContain("隐私查询词B");
    expect(summary.missingMetrics).toEqual([]);
  });

  it("分母为零时比率标记 N/A，空批次保持不适用", () => {
    const stats = computeRequestGroupStats("empty", [], 0);
    expect(stats.successRate).toEqual({ numerator: 0, denominator: 0, rate: null });
    expect(stats.realtimeUpstreamResultRate.rate).toBeNull();
    expect(stats.throughput.requestsPerSecond).toBeNull();
    expect(stats.latency.wallMs.avg).toBeNull();
  });

  it("旧打点记录纳入统计时报告缺失指标（不伪造 sourceMetrics/criticalPath）", () => {
    const legacyMetrics: SearchMetrics = {
      query: "旧打点查询",
      cacheHit: false,
      totalMs: 12,
      preMs: 2,
      queueMs: 1,
      batchTimings: [{ engines: "", ms: 5, results: 1 }],
      generalWaitMs: 0,
      upstreamMs: 5,
      upstreamBatches: 1,
      upstreamRaw: 1,
      engineCounts: { mock: 1 },
      localMs: 2,
      mergeMs: 1,
      renderMs: 1,
      residualMs: 1,
      semantic: null,
      degraded: false,
    };
    expect(legacyMetrics.sourceMetrics).toBeUndefined();
    expect(legacyMetrics.criticalPath).toBeUndefined();
    const record = makeRecord({
      requestId: "legacy-1",
      query: "旧打点查询",
      category: "general",
      wallMs: 12,
      ok: true,
      text: "# Search: x\n\n*1 个结果*\n\n## 结果\n\n1. [A](https://a.example)",
      metrics: legacyMetrics,
    });
    expect(record.sourceMetricsOrigin).toBe("legacy");
    expect(record.sourceMetrics).toEqual([
      {
        sourceId: "searxng",
        role: "searxng",
        batch: 1,
        planned: true,
        called: true,
        status: "success",
        queueMs: 0,
        callMs: 5,
        startedAtMs: 2,
        endedAtMs: 7,
        rawCount: 1,
        billing: { calls: 1, billingKnown: false },
      },
    ]);
    expect(record.criticalPathOrigin).toBe("legacy");
    expect(record.criticalPath).toEqual({
      wallMs: 12,
      upstreamWorkMs: 5,
      upstreamSpanMs: 5,
      globalQueueMs: 1,
      concurrencyPeak: 1,
      blockingStage: "upstream",
      blockingSource: "searxng",
      stages: {
        route: 0,
        global_queue: 1,
        upstream: 5,
        filter: 0,
        fusion: 0,
        semantic: 1,
        render: 1,
      },
      sourceIntervals: [{ sourceId: "searxng", startMs: 2, endMs: 7 }],
    });
    expect(record.criticalPathMissing).toEqual([
      "criticalPath",
      "upstreamSpanMs",
      "concurrencyPeak",
      "sourceIntervals",
    ]);
    expect(record.metricsMissing).toEqual([
      "criticalPath",
      "routeMs",
      "filterMs",
      "fusionMs",
      "semanticStatus",
      "cacheStatus",
      "sourceMetrics",
      "finalCount",
      "resultSources",
    ]);
    expect(record.metrics).toEqual({
      cacheHit: false,
      totalMs: 12,
      preMs: 2,
      queueMs: 1,
      batchTimings: [{ engines: "", ms: 5, results: 1 }],
      generalWaitMs: 0,
      upstreamMs: 5,
      upstreamBatches: 1,
      upstreamRaw: 1,
      engineCounts: { mock: 1 },
      localMs: 2,
      mergeMs: 1,
      renderMs: 1,
      residualMs: 1,
      semantic: null,
      degraded: false,
    });
    expect(record.derivation).toEqual([
      "finalCount=rendered-text",
      "localOnly=rendered-text",
      "realtimeUpstreamHit=finalCount-vs-localRecall",
    ]);
    const manifest = makeManifest([record]);
    const summary = computeSummary(manifest, [record]);
    expect(summary.overall.missingMetrics).toEqual([
      "cacheStatus",
      "criticalPath",
      "criticalPath.concurrencyPeak",
      "criticalPath.sourceIntervals",
      "criticalPath.upstreamSpanMs",
      "filterMs",
      "finalCount",
      "fusionMs",
      "resultSources",
      "routeMs",
      "semanticStatus",
      "sourceMetrics",
    ]);
    expect(summary.missingMetrics).toEqual([
      "cacheStatus",
      "concurrencyPeak",
      "criticalPath",
      "criticalPath.concurrencyPeak",
      "criticalPath.sourceIntervals",
      "criticalPath.upstreamSpanMs",
      "filterMs",
      "finalCount",
      "fusionMs",
      "resultSources",
      "routeMs",
      "semanticStatus",
      "sourceIntervals",
      "sourceMetrics",
      "upstreamSpanMs",
    ]);
    expect(summary.criticalPathSummary.legacyOriginCount).toBe(1);
    expect(summary.criticalPathSummary.metricsOriginCount).toBe(0);
    expect(summary.bySource.searxng?.missingMetrics).toContain("cleanedCount");
    expect(renderReport(manifest, summary)).toContain("缺失指标");
  });
});
