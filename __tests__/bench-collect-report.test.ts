import { afterEach, describe, expect, it, vi } from "vitest";
import { Logger } from "../src/logger.js";
import { ErrorCodes } from "../src/utils/errors.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import type { CriticalPathMetric, SourceExecutionMetric } from "../src/search/metrics.js";
import type { RequestRecord, RunManifest, SingleSourceResult } from "../bench/types.js";
import { collectRequestRecord, collectSingleSourceRecord } from "../bench/collect.js";
import {
  computeRequestGroupStats,
  computeSourceStats,
  computeSummary,
  QUANTILE_ALGORITHM,
  quantileSorted,
} from "../bench/stats.js";
import { renderReport } from "../bench/report.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";
import { delayWithSignal, makeFetchStub } from "./helpers/network.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";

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

type SearxngMode = "ok" | "empty" | "slow" | "timeout" | "http429" | "http401" | "http500";
type DeepseekMode = "ok" | "empty" | "slow" | "auth" | "rate" | "timeout" | "http500";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function searxngResultsFor(mode: SearxngMode) {
  if (mode !== "ok" && mode !== "slow") return [];
  return [
    {
      url: "https://searx.example/one",
      title: "Searx One",
      content: "content",
      engine: "mock",
      score: 0.8,
    },
  ];
}

function searxngStubResponse(
  searxngMode: SearxngMode,
  parsed: URL,
  init: RequestInit,
): Response | Promise<Response> {
  const payload = jsonResponse({
    query: parsed.searchParams.get("q") ?? "",
    results: searxngResultsFor(searxngMode),
  });
  if (searxngMode === "timeout") return delayWithSignal(80, () => payload, init.signal);
  if (searxngMode === "slow") return delayWithSignal(10, () => payload, init.signal);
  if (searxngMode === "http429") return new Response("too many requests", { status: 429 });
  if (searxngMode === "http401") return new Response("unauthorized", { status: 401 });
  if (searxngMode === "http500") return new Response("upstream error", { status: 500 });
  return payload;
}

function deepseekStatus(mode: DeepseekMode): number {
  if (mode === "auth") return 401;
  if (mode === "rate") return 429;
  if (mode === "http500") return 500;
  return 200;
}

function deepseekBody(mode: DeepseekMode): Response {
  const body =
    mode === "empty"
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
        };
  return jsonResponse(body, deepseekStatus(mode));
}

function deepseekStubResponse(
  deepseekMode: DeepseekMode,
  init: RequestInit,
): Response | Promise<Response> {
  const body = deepseekBody(deepseekMode);
  if (deepseekMode === "timeout") return delayWithSignal(80, () => body, init.signal);
  if (deepseekMode === "slow") return delayWithSignal(10, () => body, init.signal);
  return body;
}

function makeStub(searxngMode: SearxngMode, deepseekMode: DeepseekMode) {
  return makeFetchStub(async (url, init) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/config") {
      return jsonResponse({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
    }
    if (parsed.pathname === "/search") {
      return await searxngStubResponse(searxngMode, parsed, init);
    }
    if (parsed.pathname === "/v1/tools/search") {
      return await deepseekStubResponse(deepseekMode, init);
    }
    throw new Error(`意外请求：${url}`);
  });
}

function makeService(
  stubFetch: ReturnType<typeof makeFetchStub>["fetch"],
  options: { semantic?: boolean; embedding?: FakeEmbeddingProvider } = {},
) {
  vi.stubGlobal("fetch", stubFetch);
  const settings = makeSettings({
    search: {
      max_concurrent: 2,
      max_results: 5,
      sources: {
        web: { type: "searxng", url: SEARXNG_URL, timeout_ms: 50 },
      },
      routing: { categories: { general: { resident: ["web", "gateway.upstream:deepseek"], order: ["web", "gateway.upstream:deepseek"] } } },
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
  });
  const captured: SearchMetrics[] = [];
  const svc = createSearchService(
    searchServiceDeps(settings, makeSecrets({ search: { deepseek: { api_key: "test-key" } } })),
    domainFilter,
    silentLogger,
    {
      ...(options.embedding ? { embeddingProvider: options.embedding } : {}),
      metricsSink: (metrics) => captured.push(metrics),
    },
  );
  return { svc, captured, settings };
}

async function runSimulatedCase(
  searxngMode: SearxngMode,
  deepseekMode: DeepseekMode,
  options: { semantic?: boolean; embedding?: FakeEmbeddingProvider } = {},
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

function expectNoLegacyRecordFields(record: RequestRecord): void {
  const metrics = record.metrics ?? {};
  expect("cacheHit" in record).toBe(false);
  expect("localOnly" in record).toBe(false);
  expect("cacheHit" in metrics).toBe(false);
  expect("cacheStatus" in metrics).toBe(false);
  expect("batchTimings" in metrics).toBe(false);
  expect("generalWaitMs" in metrics).toBe(false);
}

describe("假源模拟（复用现有 network/fakes 与 Vitest 虚拟时钟）", () => {
  it("慢响应与正常返回：直接采集当前 SearchMetrics 的源级与关键路径字段", async () => {
    const { outcome, metrics, record } = await runSimulatedCase("slow", "slow");
    expect(outcome.ok).toBe(true);
    expect(metrics).toBeDefined();
    expect(record.ok).toBe(true);
    expect(record.finalCount).toBe(2);
    expect(record.upstreamInvoked).toBe(true);
    expect(record.realtimeUpstreamHit).toBe(true);
    expect(record.sourceMetricsOrigin).toBe("metrics");
    expect(record.sourceMetrics.some((s) => s.sourceId === "gateway.upstream:deepseek")).toBe(true);
    expect(record.sourceMetrics.some((s) => s.sourceId === "web" && s.role === "resident")).toBe(true);
    expect(record.metrics?.query).toBeUndefined();
    expect(record.metricsMissing).toEqual([]);
    expect(record.criticalPathOrigin).toBe("metrics");
    expect(record.criticalPathMissing).toEqual([]);
    expect(record.metrics?.finalCount).toBe(2);
    expect(record.metrics?.resultSources).toEqual(
      expect.arrayContaining(["web", "gateway.upstream:deepseek"]),
    );
    expectNoLegacyRecordFields(record);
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
    const { outcome, record } = await runSimulatedCase("http401", "auth");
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
    expect(
      record.sourceMetrics.some((s) => s.sourceId === "web" && s.role === "resident" && s.status === "success"),
    ).toBe(true);
  });

  it("语义层失败：复用 FakeEmbeddingProvider，区分语义降级与配置关闭", async () => {
    const embedding = new FakeEmbeddingProvider(4, true);
    const { record } = await runSimulatedCase("ok", "empty", {
      semantic: true,
      embedding,
    });
    expect(embedding.probeCalls).toBe(0);
    expect(record.semanticStatus).toBe("degraded");
    expect(record.semanticFailure).toBe(true);
    expect(record.degraded).toBe(true);
  });

  it("降级统计：被路由策略排除/显式模式未列入的跳过不算降级", () => {
    const metrics = {
      query: "策略跳过",
      totalMs: 4,
      semantic: null,
      degraded: false,
      requestId: "svc-policy-skip",
      category: "general",
      categories: ["general"],
      semanticStatus: "disabled",
      finalCount: 1,
      resultSources: ["gateway.search:ok"],
      outcome: "success",
      incomplete: false,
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
    } as SearchMetrics;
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
    const metrics = {
      query: "取消查询正文",
      totalMs: 4,
      queueMs: 0,
      semantic: null,
      degraded: false,
      requestId: "svc-req-1",
      category: "general",
      categories: ["general"],
      semanticStatus: "disabled",
      finalCount: 0,
      resultSources: [],
      outcome: "cancelled",
      incomplete: false,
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
    } as unknown as SearchMetrics;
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

  it("不从渲染文本猜测 finalCount/realtimeUpstreamHit/localOnly", () => {
    const metrics = {
      query: "文本含本地标记",
      totalMs: 3,
      semantic: null,
      degraded: false,
      semanticStatus: "disabled",
      finalCount: undefined,
      resultSources: undefined,
    } as unknown as SearchMetrics;
    const record = collectRequestRecord({
      runId: "run",
      requestId: "req-no-guess",
      queryId: "no-guess",
      query: "文本含本地标记",
      params: { query: "文本含本地标记" },
      submittedAt: new Date(0).toISOString(),
      finishedAt: new Date(3).toISOString(),
      wallMs: 3,
      outcome: {
        ok: true,
        text: "# Search: x\n\n*2 个结果*\n\n## 结果（本地语料）\n\n1. [A](https://a.example) · 本地缓存\n\n2. [B](https://b.example)",
      },
      metrics,
      round: 1,
      slot: 0,
      submitOrder: 0,
      requestedLimit: 5,
      effectiveLimit: 5,
      semanticEnabled: false,
    });
    expect(record.finalCount).toBeUndefined();
    expect(record.realtimeUpstreamHit).toBeNull();
    expect(record.sourceMetricsOrigin).toBe("none");
    expect(record.sourceMetrics).toEqual([]);
    expect(record.criticalPath).toBeUndefined();
    expect(record.criticalPathOrigin).toBe("none");
    expect(record.derivation).toEqual([]);
  });
});

describe("单源诊断采集（唯一源级 metric、调用状态与结构化限流/配额）", () => {
  const base = {
    runId: "run-single", query: "单源", submittedAt: new Date(0).toISOString(),
    finishedAt: new Date(5).toISOString(), wallMs: 5, requestedLimit: 5, effectiveLimit: 5,
  };
  const metricOf = (overrides: Partial<SourceExecutionMetric> = {}): SourceExecutionMetric => ({
    sourceId: "web:mock", role: "resident", planned: true, called: false,
    status: "skipped", skipReason: "invalid",
    error: { kind: "invalid", message: "invalid" }, ...overrides,
  });
  const resultOf = (
    overrides: Partial<Omit<SingleSourceResult, "metric">> = {},
    metricOverrides: Partial<SourceExecutionMetric> = {},
  ): SingleSourceResult => ({
    ok: false, code: ErrorCodes.SEARCH_UPSTREAM,
    ...overrides,
    metric: metricOf(metricOverrides),
  });
  const collectSingle = (
    sourceId: string, result?: SingleSourceResult, thrown?: unknown,
  ) => collectSingleSourceRecord({
    ...base, sourceId, ...(thrown !== undefined ? { thrown } : result ? { result } : {}),
  });

  it("仅明确 called:true 才计出站；未调用无调用区间，角色只认 metric.role", () => {
    const cases = [
      ["web:mock", "resident", false, ErrorCodes.SEARCH_INVALID, "invalid", "skipped", "invalid", false],
      ["gateway.search:exa", "explicit", false, ErrorCodes.SEARCH_UPSTREAM, "disabled", "skipped", "disabled", false],
      ["web:mock", "resident", false, ErrorCodes.SEARCH_TIMEOUT, "cancelled", "cancelled", "cancelled", true],
      ["web:mock", "resident", undefined, ErrorCodes.SEARCH_UPSTREAM, "network", "skipped", "network", false],
    ] as const;
    for (const [sourceId, role, called, code, errorKind, status, skipReason, cancelled] of cases) {
      const result = resultOf(
        { ok: false, code },
        {
          sourceId,
          role,
          called,
          status,
          skipReason,
          error: { kind: errorKind, message: cancelled ? "请求已取消" : errorKind },
        },
      );
      const record = collectSingle(sourceId, result);
      expect(record).toMatchObject({
        sourceId,
        upstreamInvoked: false,
        upstreamInvokedReason: skipReason,
        realtimeUpstreamHit: false,
        outcomeKind: cancelled ? "cancelled" : errorKind === "invalid" ? "invalid" : "upstream_error",
      });
      const metric = record.sourceMetrics[0]!;
      expect(metric).toMatchObject({
        sourceId,
        role,
        status,
        skipReason,
      });
      expect(metric.callMs).toBeUndefined();
      expect(metric.called).not.toBe(true);
      expect(metric.startedAtMs).toBeUndefined();
      expect(metric.endedAtMs).toBeUndefined();
      expect(record.criticalPath).toMatchObject({
        sourceIntervals: [], upstreamWorkMs: 0, upstreamSpanMs: 0, concurrencyPeak: 0,
      });
      const ref = computeSourceStats("single", [{ requestId: record.requestId, source: metric }]);
      expect(ref).toMatchObject({ calledCount: 0, callMs: { count: 0 } });
    }
    const thrownRecord = collectSingle("deepseek", undefined, new Error("boom"));
    expect(thrownRecord).toMatchObject({ sourceId: "deepseek", upstreamInvoked: false });
    expect(thrownRecord.sourceMetrics[0]).toMatchObject({
      sourceId: "deepseek", role: "explicit", called: false, status: "skipped", skipReason: "network",
    });
    expect(thrownRecord.criticalPath?.sourceIntervals).toEqual([]);

    const missingRecord = collectSingle("deepseek");
    expect(missingRecord).toMatchObject({ sourceId: "deepseek", upstreamInvoked: false });
    expect(missingRecord.sourceMetrics[0]).toMatchObject({ called: false, status: "skipped" });
    expect(missingRecord.criticalPath?.sourceIntervals).toEqual([]);

    const roleFromMetric = collectSingle("web:mock", resultOf(
      { ok: true, code: undefined },
      { called: true, status: "success", skipReason: undefined, error: undefined, cleanedCount: 1 },
    ));
    expect(roleFromMetric.sourceMetrics[0]).toMatchObject({
      sourceId: "web:mock", role: "resident", called: true, status: "success",
    });
  });

  it("实际 metric.error.kind 区分 invalid/timeout 失败与未调用", () => {
    const invalidCalled = collectSingle("gateway.search:exa", resultOf(
      { ok: false, code: ErrorCodes.SEARCH_INVALID },
      {
        sourceId: "gateway.search:exa", role: "explicit", called: true, status: "failed",
        skipReason: undefined, error: { kind: "invalid", message: "bad result" },
      },
    ));
    expect(invalidCalled).toMatchObject({
      ok: false, errorCode: ErrorCodes.SEARCH_INVALID, outcomeKind: "invalid",
      upstreamInvoked: true, timedOut: false,
    });
    expect(invalidCalled.sourceMetrics[0]).toMatchObject({
      called: true, status: "failed", error: { kind: "invalid", message: "bad result" },
    });

    const timeoutCalled = collectSingle("web:mock", resultOf(
      { ok: false, code: ErrorCodes.SEARCH_TIMEOUT },
      {
        called: true, status: "timeout", skipReason: undefined,
        error: { kind: "timeout", message: "timed out" },
      },
    ));
    expect(timeoutCalled).toMatchObject({
      ok: false, errorCode: ErrorCodes.SEARCH_TIMEOUT, outcomeKind: "timeout",
      timedOut: true, cancelled: false, upstreamInvoked: true,
    });

    const cancelled = collectSingle("web:mock", resultOf(
      { ok: false, code: ErrorCodes.SEARCH_TIMEOUT },
      {
        called: true, status: "cancelled", skipReason: "cancelled",
        error: { kind: "cancelled", message: "请求已取消" },
      },
    ));
    expect(cancelled).toMatchObject({
      ok: false, outcomeKind: "cancelled", cancelled: true, timedOut: false,
    });
  });

  it("正式错误码优先于内部 error.kind，缺失码时按结构化 metric 分类且保留原始观测", () => {
    const cases = [
      [ErrorCodes.SEARCH_UPSTREAM, "invalid", ErrorCodes.SEARCH_UPSTREAM, "upstream_error", false],
      [ErrorCodes.SEARCH_AUTH_REQUIRED, "invalid", ErrorCodes.SEARCH_AUTH_REQUIRED, "auth_required", false],
      [ErrorCodes.SEARCH_UPSTREAM, "timeout", ErrorCodes.SEARCH_UPSTREAM, "timeout", true],
      [undefined, "invalid", ErrorCodes.SEARCH_INVALID, "invalid", false],
    ] as const;
    for (const [code, errorKind, expectedCode, outcomeKind, timedOut] of cases) {
      const record = collectSingle("gateway.search:exa", resultOf(
        { ok: false, code },
        {
          sourceId: "gateway.search:exa", role: "explicit", called: true, status: "failed",
          skipReason: undefined, error: { kind: errorKind, message: errorKind },
        },
      ));
      expect(record).toMatchObject({
        ok: false, errorCode: expectedCode, outcomeKind, errorMessage: errorKind,
        timedOut, cancelled: false, upstreamInvoked: true,
      });
      expect(record.sourceMetrics[0]).toMatchObject({
        called: true, status: "failed", error: { kind: errorKind, message: errorKind },
      });
      expect(record.criticalPath).toMatchObject({ wallMs: 5, sourceIntervals: [] });
      expect(record.criticalPath?.stages).not.toHaveProperty("source_call");
    }
  });

  it("裸别名采用规范化源标识与分组，实际调用记录调用区间且不重推 metric", () => {
    const metric = metricOf({
      sourceId: "gateway.upstream:deepseek", role: "explicit", called: true, status: "success",
      skipReason: undefined, error: undefined, callMs: 4, startedAtMs: 0, endedAtMs: 5,
      rawCount: 1, cleanedCount: 1, independentContribution: 1, sharedCandidates: 0,
      billing: {
        upstreamCalls: 1,
        usage: [{ unit: "requests", amount: 1 }],
        cost: { currency: "USD", amount: 0.001, estimated: true },
      },
    });
    const record = collectSingle("deepseek", { ok: true, finalCount: 1, metric });
    expect(record).toMatchObject({
      sourceId: "gateway.upstream:deepseek", upstreamInvoked: true, ok: true,
      outcomeKind: "success", finalCount: 1, realtimeUpstreamHit: true,
    });
    expect(record.sourceMetrics[0]).toMatchObject({
      sourceId: "gateway.upstream:deepseek", role: "explicit", called: true, status: "success",
      callMs: 4, startedAtMs: 0, endedAtMs: 5, cleanedCount: 1,
      independentContribution: 1, sharedCandidates: 0,
      billing: {
        upstreamCalls: 1,
        usage: [{ unit: "requests", amount: 1 }],
        cost: { currency: "USD", amount: 0.001, estimated: true },
      },
    });
    expect(record.criticalPath).toMatchObject({
      wallMs: 5,
      stages: { source_call: 4 },
      sourceIntervals: [{ sourceId: "gateway.upstream:deepseek", startMs: 0, endMs: 5 }],
      upstreamWorkMs: 4, upstreamSpanMs: 5,
    });
  });

  it("单源按 finalCount 统计交付，按清洗结果区分正常为空与过滤后为空", () => {
    const limited = collectSingleSourceRecord({
      ...base, sourceId: "web:mock", requestedLimit: 5, effectiveLimit: 2,
      result: resultOf(
        { ok: true, code: undefined, finalCount: 2 },
        { called: true, status: "success", skipReason: undefined, error: undefined, rawCount: 4, cleanedCount: 4 },
      ),
    });
    expect(limited).toMatchObject({
      ok: true, finalCount: 2, fullQuota: true, realtimeUpstreamHit: true, outcomeKind: "success",
    });

    const empty = collectSingle("web:mock", resultOf(
      { ok: true, code: undefined, finalCount: 0 },
      {
        called: true, status: "empty", skipReason: undefined, error: undefined,
        rawCount: 0, cleanedCount: 0,
      },
    ));
    expect(empty).toMatchObject({ ok: true, finalCount: 0, outcomeKind: "empty", realtimeUpstreamHit: false });

    const filtered = collectSingle("web:mock", resultOf(
      { ok: true, code: undefined, finalCount: 0 },
      {
        called: true, status: "empty", skipReason: undefined, error: undefined,
        rawCount: 3, cleanedCount: 0,
      },
    ));
    expect(filtered).toMatchObject({
      ok: true, finalCount: 0, outcomeKind: "filtered_empty", realtimeUpstreamHit: false,
    });

    const noRoom = collectSingleSourceRecord({
      ...base, sourceId: "web:mock", effectiveLimit: 0,
      result: resultOf(
        { ok: true, code: undefined, finalCount: 0 },
        { called: true, status: "success", skipReason: undefined, error: undefined, rawCount: 2, cleanedCount: 2 },
      ),
    });
    expect(noRoom).toMatchObject({ finalCount: 0, realtimeUpstreamHit: true, outcomeKind: "success" });
  });

  it("单源记录消费服务返回的真实语义状态，不伪造降级观测", () => {
    const metric = {
      called: true, status: "success", skipReason: undefined, error: undefined,
      rawCount: 2, cleanedCount: 2,
    } as const;
    const degraded = collectSingle("web:mock", resultOf(
      { ok: true, code: undefined, finalCount: 1, semanticStatus: "degraded", degraded: true },
      metric,
    ));
    expect(degraded).toMatchObject({
      semanticStatus: "degraded", semanticFailure: true, degraded: true, finalCount: 1,
    });

    const failed = collectSingle("web:mock", resultOf(
      { ok: true, code: undefined, finalCount: 2, semanticStatus: "failed", degraded: true },
      metric,
    ));
    expect(failed).toMatchObject({
      semanticStatus: "failed", semanticFailure: true, degraded: true, finalCount: 2,
    });

    const disabled = collectSingle("web:mock", resultOf(
      { ok: true, code: undefined, finalCount: 2, semanticStatus: "disabled", degraded: false },
      metric,
    ));
    expect(disabled).toMatchObject({
      semanticStatus: "disabled", semanticFailure: false, degraded: false,
    });

    // 未到达语义阶段（或服务未返回状态）时不猜测，记为 unknown。
    const unknown = collectSingle("web:mock", resultOf(
      { ok: true, code: undefined, finalCount: 2 },
      metric,
    ));
    expect(unknown).toMatchObject({
      semanticStatus: "unknown", semanticFailure: false, degraded: false,
    });
  });

  it("限流/耗竭只按结构化状态及字段判定，普通错误文本不参与猜测", () => {
    const textOnly = collectSingle("web:mock", resultOf(
      { ok: false, code: ErrorCodes.SEARCH_UPSTREAM },
      {
        called: true, status: "failed", skipReason: undefined,
        error: { kind: "api", message: "HTTP 429 rate limit 限流 额度已耗尽 quota exhausted 余额不足" },
      },
    ));
    expect(textOnly).toMatchObject({ rateLimited: false, quotaExhausted: false });
    const textRecord = collectRequestRecord({
      runId: "run", requestId: "req-message-only", queryId: "message-only", query: "no guess",
      params: { query: "no guess" }, submittedAt: new Date(0).toISOString(), finishedAt: new Date(1).toISOString(),
      wallMs: 1, outcome: { ok: false, code: ErrorCodes.SEARCH_UPSTREAM, text: "failed" },
      metrics: {
        query: "no guess", totalMs: 1, semantic: null, degraded: false, semanticStatus: "disabled",
        finalCount: 0, resultSources: [], outcome: "upstream_error",
        sourceMetrics: [{
          sourceId: "gateway.search:a", role: "explicit", planned: true, called: true, status: "failed",
          error: { kind: "api", message: "HTTP 429 rate limit 限流 额度已耗尽 quota exhausted" },
        }],
      } as unknown as SearchMetrics,
      round: 1, slot: 0, submitOrder: 0, requestedLimit: 5, effectiveLimit: 5, semanticEnabled: false,
    });
    expect(textRecord).toMatchObject({ rateLimited: false, quotaExhausted: false });
    const textStats = computeSourceStats("s", textRecord.sourceMetrics.map((source) => ({
      requestId: textRecord.requestId, source,
    })));
    expect(textStats).toMatchObject({ rateLimitedCount: 0, quotaExhaustedCount: 0 });

    const structured = collectSingle("gateway.search:a", resultOf(
      { ok: false, code: ErrorCodes.SEARCH_UPSTREAM },
      {
        sourceId: "gateway.search:a", role: "explicit", called: true, status: "failed",
        skipReason: undefined,
        error: {
          kind: "api", message: "upstream rejected", status: 429, retryAfterMs: 750,
          upstreamCode: "TOO_MANY_REQUESTS", retryable: true, quotaExhausted: true,
        },
      },
    ));
    expect(structured).toMatchObject({ rateLimited: true, quotaExhausted: true });
    expect(structured.sourceMetrics[0]?.error).toMatchObject({
      status: 429, retryAfterMs: 750, upstreamCode: "TOO_MANY_REQUESTS", retryable: true, quotaExhausted: true,
    });
    for (const [skipReason, rateLimited, quotaExhausted] of [
      ["rate_limited", true, false], ["quota_exhausted", false, true],
    ] as const) {
      const skipped = collectSingle("gateway.search:a", resultOf(
        { ok: false, code: ErrorCodes.SEARCH_UPSTREAM },
        {
          sourceId: "gateway.search:a", role: "explicit", called: false,
          status: "skipped", skipReason,
          error: { kind: skipReason, message: skipReason },
        },
      ));
      expect(skipped).toMatchObject({ rateLimited, quotaExhausted });
    }
  });

  it("单源异常信息与查询词按既有策略脱敏，缺失 metric 不伪造调用", () => {
    const secret = "single-secret-value";
    const record = collectSingleSourceRecord({
      ...base, sourceId: "gateway.search:a", query: "隐藏查询正文", secretValues: [secret],
      result: resultOf(
        { ok: false, code: ErrorCodes.SEARCH_UPSTREAM },
        {
          sourceId: "gateway.search:a", role: "explicit", called: true, status: "failed",
          skipReason: undefined, rawCount: 0, cleanedCount: 0,
          error: { kind: "network", message: `upstream failed ${secret}` },
        },
      ),
    });
    expect(JSON.stringify(record)).not.toContain(secret);
    expect(JSON.stringify(record)).not.toContain("隐藏查询正文");
    expect(record.sourceMetrics[0]?.error?.message).not.toContain(secret);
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
      totalMs: 20,
      queueMs: 5,
      semantic: null,
      degraded: false,
      requestId: "svc-req",
      category: "general",
      categories: ["general"],
      resultLimit: 5,
      totalBudgetMs: 1000,
      semanticStatus: "disabled",
      finalCount: 2,
      resultSources: ["gateway.upstream:fast", "gateway.upstream:slow"],
      outcome: "success",
      incomplete: false,
      ...overrides,
    } as SearchMetrics;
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

  function expectCategorySummary(summary: ReturnType<typeof computeSummary>): void {
    expect(summary.byCategory.general?.sampleCount).toBe(1);
    expect(summary.byCategory.news?.timeoutRate.rate).toBe(1);
  }

  function expectContributionSummary(summary: ReturnType<typeof computeSummary>): void {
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
  }

  function expectBatchSummary(summary: ReturnType<typeof computeSummary>): void {
    expect(summary.byBatch["batch-1"]?.calledCount).toBe(2);
    expect(summary.byBatch["batch-2"]?.calledCount).toBe(1);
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
            billing: {
              upstreamCalls: 1,
              usage: [{ unit: "requests", amount: 1 }],
              cost: { currency: "USD", amount: 0.001, estimated: true },
            },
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
      blockingSource: "web:mock",
      stages: { route: 0, global_queue: 0, upstream: 30, render: 1 },
      sourceIntervals: [{ sourceId: "web:mock", startMs: 0, endMs: 30 }],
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
            sourceId: "web:mock",
            role: "resident",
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
    expectCategorySummary(summary);
    expectContributionSummary(summary);
    expectBatchSummary(summary);

    const cp = summary.criticalPathSummary;
    expect(cp.metricsOriginCount).toBe(2);
    expect(cp.missingOriginCount).toBe(0);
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
    expect(report).not.toContain("缓存命中率");
    expect(report).not.toContain("仅本地召回数");
    expect(report).not.toContain("generalWaitMs");
    expect(report).not.toContain("legacy 回退");
    expect(summary.missingMetrics).toEqual([]);
  });

  it("分母为零时比率标记 N/A，空批次保持不适用", () => {
    const stats = computeRequestGroupStats("empty", [], 0);
    expect(stats.successRate).toEqual({ numerator: 0, denominator: 0, rate: null });
    expect(stats.realtimeUpstreamResultRate.rate).toBeNull();
    expect(stats.throughput.requestsPerSecond).toBeNull();
    expect(stats.latency.wallMs.avg).toBeNull();
  });

  it("缺少当前 sourceMetrics/criticalPath 时如实记录缺失，不推导旧指标", () => {
    const incompleteMetrics = {
      query: "旧打点查询",
      totalMs: 12,
      semantic: null,
      degraded: false,
    } as SearchMetrics;
    const record = makeRecord({
      requestId: "legacy-1",
      query: "旧打点查询",
      category: "general",
      wallMs: 12,
      ok: true,
      text: "# Search: x\n\n*1 个结果*\n\n## 结果\n\n1. [A](https://a.example) · 本地缓存",
      metrics: incompleteMetrics,
    });
    expect(record.sourceMetricsOrigin).toBe("none");
    expect(record.sourceMetrics).toEqual([]);
    expect(record.criticalPathOrigin).toBe("none");
    expect(record.criticalPath).toBeUndefined();
    expect(record.criticalPathMissing).toEqual(["criticalPath"]);
    expect(record.metricsMissing).toEqual([
      "sourceMetrics",
      "criticalPath",
      "semanticStatus",
      "finalCount",
      "resultSources",
    ]);
    expect(record.derivation).toEqual([]);
    expect(record.finalCount).toBeUndefined();
    expect(record.realtimeUpstreamHit).toBeNull();
    expect("cacheHit" in record).toBe(false);
    expect("localOnly" in record).toBe(false);
    expect("localRecallCount" in record).toBe(false);
    const manifest = makeManifest([record]);
    const summary = computeSummary(manifest, [record]);
    expect(summary.overall.missingMetrics).toEqual([
      "criticalPath",
      "finalCount",
      "resultSources",
      "semanticStatus",
      "sourceMetrics",
    ]);
    expect(summary.missingMetrics).toEqual([
      "criticalPath",
      "finalCount",
      "resultSources",
      "semanticStatus",
      "sourceMetrics",
    ]);
    expect(summary.criticalPathSummary.missingOriginCount).toBe(1);
    expect(summary.criticalPathSummary.metricsOriginCount).toBe(0);
    expect(summary.bySource).toEqual({});
    expect(renderReport(manifest, summary)).toContain("缺失指标");
  });
});
