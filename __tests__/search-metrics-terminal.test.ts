import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import type { EngineProvider } from "../src/engines/provider.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import { webSearchResult } from "../src/engines/web.js";
import { Logger } from "../src/logger.js";
import { computeCriticalPath, type SourceExecutionMetric } from "../src/search/metrics.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { makeFetchStub } from "./helpers/network.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };
const JSON_HEADERS = { "Content-Type": "application/json" };
const CRITICAL_STAGES = {
  route: 0,
  global_queue: 0,
  upstream: 0,
  filter: 0,
  fusion: 0,
  semantic: 0,
  render: 0,
};

afterEach(() => {
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
  vi.clearAllTimers();
  vi.useRealTimers();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function expectExaSuccessMetrics(metrics: SearchMetrics[]): void {
  expect(metrics[1]).toMatchObject({
    outcome: "success",
    resultLimit: 3,
    finalCount: 1,
    resultSources: ["gateway.search:exa"],
    semanticStatus: "disabled",
    incomplete: false,
    category: "general",
  });
  expect(metrics[1]?.requestId).toBeTruthy();
}

function expectExaSourceCalled(metrics: SearchMetrics[], index: number): void {
  expect(metrics[index]?.sourceMetrics?.find((s) => s.sourceId === "gateway.search:exa")?.called).toBe(true);
}

function expectInvalidScheduledMetrics(metrics: SearchMetrics[], totalBudgetMs: number): void {
  expect(metrics[2]).toMatchObject({
    outcome: "invalid",
    errorCode: ErrorCodes.SEARCH_INVALID,
    resultLimit: 3,
    totalBudgetMs,
    finalCount: 0,
    resultSources: [],
  });
  expect(metrics[2]?.requestId).toBeTruthy();
}

function timedSource(
  sourceId: string,
  startedAtMs: number,
  endedAtMs: number,
  called = true,
): SourceExecutionMetric {
  return {
    sourceId,
    role: "explicit",
    planned: called,
    called,
    status: called ? "success" : "skipped",
    startedAtMs,
    endedAtMs,
    callMs: Math.max(0, endedAtMs - startedAtMs),
  };
}

function syncProvider(): EngineProvider {
  return {
    id: "gateway.search:sync",
    group: "gateway.search",
    name: "sync",
    kind: "gateway",
    displayName: "Sync",
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    enabled: () => true,
    runtime: {
      kind: "search",
      search: async () =>
        webSearchResult(
          [{ url: "https://sync.example/a", title: "Sync Hit", content: "ok", engine: "sync" }],
          0,
        ),
    },
  };
}

describe("请求终态观测指标（T-02）", () => {
  it("SearXNG 重复调用真实访问上游并保留真实最终条数、来源与有效上限", async () => {
    const stub = makeFetchStub((url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/config") {
        return json({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
      }
      return json({
        results: [
          { url: "https://repeat.example/a", title: "A", content: "a", engine: "mock", score: 0.9 },
          { url: "https://repeat.example/b", title: "B", content: "b", engine: "mock", score: 0.8 },
          { url: "https://repeat.example/c", title: "C", content: "c", engine: "mock", score: 0.7 },
        ],
      });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const metrics: SearchMetrics[] = [];
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        max_results: 5,
        max_results_cap: 2,
        routing: {
          categories: {
            general: { mode: "explicit", rotating: ["searxng"], fanout: 1 },
          },
        },
      },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      silentLogger,
      { metricsSink: (m) => metrics.push(m) },
    );
    const first = await svc.search({ query: "repeat metrics", numResults: 10 });
    expect(first.ok).toBe(true);
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({
      resultLimit: 2,
      finalCount: 2,
      resultSources: ["searxng"],
      outcome: "success",
      semanticStatus: "disabled",
      incomplete: false,
    });
    expect(metrics[0]?.requestId).toBeTruthy();
    expect(metrics[0]?.sourceMetrics?.find((s) => s.sourceId === "searxng")).toMatchObject({
      called: true,
      status: "success",
    });

    const second = await svc.search({ query: "repeat metrics", numResults: 10 });
    expect(second.ok).toBe(true);
    expect(metrics).toHaveLength(2);
    expect(metrics[1]).toMatchObject({
      resultLimit: 2,
      finalCount: 2,
      resultSources: ["searxng"],
      outcome: "success",
      semanticStatus: "disabled",
      incomplete: false,
    });
    expect(metrics[1]?.requestId).toBeTruthy();
    expect(metrics[1]?.sourceMetrics?.find((s) => s.sourceId === "searxng")).toMatchObject({
      called: true,
      status: "success",
    });
    expect(stub.calls.filter((call) => call.url.includes("/search"))).toHaveLength(2);
  });

  it("新调度器重复调用真实请求上游，参数错误产生完整终态记录", async () => {
    const stub = makeFetchStub((url) => {
      if (url.startsWith("https://api.exa.ai/search")) {
        return json({
          results: [{ url: "https://exa.example/a", title: "Exa A", highlights: ["hit"] }],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const metrics: SearchMetrics[] = [];
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        max_results: 5,
        max_results_cap: 3,
        exa: { enabled: true },
      },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets({ search: { exa: { api_key: "exa-key" } } })),
      domainFilter,
      silentLogger,
      { metricsSink: (m) => metrics.push(m) },
    );
    const first = await svc.search({ query: "scheduled repeat", categories: "general", numResults: 9 });
    expect(first.ok).toBe(true);
    const second = await svc.search({ query: "scheduled repeat", categories: "general", numResults: 9 });
    expect(second.ok).toBe(true);
    expect(metrics).toHaveLength(2);
    expectExaSuccessMetrics(metrics);
    expectExaSourceCalled(metrics, 0);
    expectExaSourceCalled(metrics, 1);
    const exaCalls = () => stub.calls.filter((call) => call.url.startsWith("https://api.exa.ai/search"));
    expect(exaCalls()).toHaveLength(2);

    const invalid = await svc.search({ query: "   ", categories: "general", numResults: 9 });
    expect(invalid.ok).toBe(false);
    expect(invalid.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(metrics).toHaveLength(3);
    expectInvalidScheduledMetrics(metrics, settings.search.request_timeout_ms);
    expect(exaCalls()).toHaveLength(2);
  });
});

describe("关键路径零时长与区间边界", () => {
  it("零时长已调用源保留真实区间但不增加 span，峰值至少为 1", () => {
    const cp = computeCriticalPath(5, 0, [timedSource("zero", 5, 5)], CRITICAL_STAGES, 0);
    expect(cp.sourceIntervals).toEqual([{ sourceId: "zero", startMs: 5, endMs: 5 }]);
    expect(cp.upstreamSpanMs).toBe(0);
    expect(cp.concurrencyPeak).toBe(1);
  });

  it("多个零时长同刻不假设并发", () => {
    const cp = computeCriticalPath(
      5,
      0,
      [timedSource("a", 5, 5), timedSource("b", 5, 5)],
      CRITICAL_STAGES,
      0,
    );
    expect(cp.sourceIntervals).toHaveLength(2);
    expect(cp.upstreamSpanMs).toBe(0);
    expect(cp.concurrencyPeak).toBe(1);
  });

  it("非零区间首尾相接不算重叠且跨度连续", () => {
    const cp = computeCriticalPath(
      20,
      0,
      [timedSource("a", 0, 10), timedSource("b", 10, 20)],
      CRITICAL_STAGES,
      0,
    );
    expect(cp.upstreamSpanMs).toBe(20);
    expect(cp.concurrencyPeak).toBe(1);
  });

  it("非零重叠正常、未调用源无区间且全未调用峰值为 0", () => {
    const overlapping = computeCriticalPath(
      15,
      0,
      [
        timedSource("a", 0, 10),
        timedSource("b", 5, 15),
        timedSource("uncalled", 0, 15, false),
      ],
      CRITICAL_STAGES,
      0,
    );
    expect(overlapping.sourceIntervals.map((item) => item.sourceId)).toEqual(["a", "b"]);
    expect(overlapping.upstreamSpanMs).toBe(15);
    expect(overlapping.concurrencyPeak).toBe(2);

    const empty = computeCriticalPath(
      5,
      0,
      [timedSource("uncalled", 0, 5, false)],
      CRITICAL_STAGES,
      0,
    );
    expect(empty.sourceIntervals).toEqual([]);
    expect(empty.upstreamSpanMs).toBe(0);
    expect(empty.concurrencyPeak).toBe(0);
  });

  it("虚拟时钟下同步完成的已调用源保留 [t,t] 且峰值 1", async () => {
    vi.useFakeTimers();
    setExternalEngineProviders([syncProvider()]);
    const metrics: SearchMetrics[] = [];
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        max_concurrent: 1,
        request_timeout_ms: 1000,
        routing: {
          categories: {
            general: {
              mode: "explicit",
              rotating: ["gateway.search:sync"],
              exclude: ["searxng"],
              fanout: 1,
            },
          },
        },
      },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      silentLogger,
      { metricsSink: (metric) => metrics.push(metric) },
    );
    const result = await svc.search({ query: "sync", categories: "general" });
    expect(result.ok).toBe(true);
    const metric = metrics.at(-1)!;
    const source = metric.sourceMetrics!.find((item) => item.sourceId === "gateway.search:sync")!;
    expect(source.called).toBe(true);
    expect(source.startedAtMs).toBe(source.endedAtMs);
    expect(metric.criticalPath).toMatchObject({ upstreamSpanMs: 0, concurrencyPeak: 1 });
    expect(metric.criticalPath!.sourceIntervals).toEqual([
      {
        sourceId: "gateway.search:sync",
        startMs: source.startedAtMs,
        endMs: source.endedAtMs,
      },
    ]);
  });
});
