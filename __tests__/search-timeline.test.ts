import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  EngineProvider,
  EngineRuntime,
  GatewaySearchResult,
} from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import { webSearchResult } from "../src/engines/web.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { createSilentLogger } from "./helpers/logger.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const silentLogger = createSilentLogger();

const domainFilter: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

const SOURCE_ID = "gateway.search:timeline";
const REQUEST_BUDGET_MS = 1000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function okResult(title: string): GatewaySearchResult {
  return webSearchResult(
    [
      {
        url: `https://timeline.example/${encodeURIComponent(title)}`,
        title,
        content: `${title} content`,
        engine: "timeline",
        score: 0.8,
      },
    ],
    0,
  );
}

function fakeProvider(
  onSearch: (query: string, callIndex: number) => Promise<GatewaySearchResult>,
  timeoutMs?: number,
): EngineProvider {
  let calls = 0;
  const runtime: EngineRuntime = {
    kind: "search",
    search(query) {
      calls += 1;
      return onSearch(query, calls);
    },
  };
  return {
    id: SOURCE_ID,
    group: "gateway.search",
    name: "timeline",
    kind: "gateway",
    displayName: "Timeline",
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    enabled: () => true,
    runtime,
    ...(timeoutMs !== undefined ? { timeoutMs: () => timeoutMs } : {}),
  };
}

function createSvc(metrics?: SearchMetrics[]) {
  const settings = makeSettings({
    searxng: { url: "http://searxng.test", timeout_ms: REQUEST_BUDGET_MS },
    rerank: { enabled: false, engine_boost: {} },
    search: {
      max_concurrent: 1,
      request_timeout_ms: REQUEST_BUDGET_MS,
      routing: {
        categories: {
          general: {
            mode: "explicit",
            rotating: [SOURCE_ID],
            exclude: ["searxng"],
            fanout: 1,
          },
        },
      },
    },
  });
  return createSearchService(
    searchServiceDeps(settings, makeSecrets()),
    domainFilter,
    silentLogger,
    metrics ? { metricsSink: (m) => metrics.push(m) } : {},
  );
}

afterEach(() => {
  resetExternalEngineProvidersForTests();
  try {
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

describe("源时间线以正式请求起点为单调时钟基准", () => {
  it("全局排队 115ms 后 search 的 startedAtMs 与 criticalPath 对齐，且源时长与预算口径保持不变", async () => {
    vi.useFakeTimers();
    const first = deferred<GatewaySearchResult>();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    setExternalEngineProviders([
      fakeProvider(async (_query, callIndex) => {
        if (callIndex === 1) {
          firstStarted.resolve();
          return first.promise;
        }
        secondStarted.resolve();
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        return okResult("Queued Hit");
      }),
    ]);
    const metrics: SearchMetrics[] = [];
    const svc = createSvc(metrics);

    const firstRequest = svc.search({ query: "hold slot", categories: "general" });
    await firstStarted.promise;
    await vi.advanceTimersByTimeAsync(10);

    // 第二个正式请求在全局并发槽外排队 115ms。
    const queuedRequest = svc.search({ query: "queued search", categories: "general" });
    await vi.advanceTimersByTimeAsync(115);
    expect(metrics).toHaveLength(0);

    first.resolve(okResult("First Hit"));
    const firstOutcome = await firstRequest;
    expect(firstOutcome.ok).toBe(true);
    await secondStarted.promise;

    // 第二个源调用自身耗时 25ms，与排队时间分开统计。
    await vi.advanceTimersByTimeAsync(25);
    const queuedOutcome = await queuedRequest;
    expect(queuedOutcome.ok).toBe(true);
    expect(metrics).toHaveLength(2);

    const m = metrics.find((item) => item.query === "queued search")!;
    const source = m.sourceMetrics?.find((item) => item.sourceId === SOURCE_ID)!;
    expect(source.called).toBe(true);
    // queueMs 仍是源级并发槽排队；全局请求排队体现在请求级 queueMs 与源时间线起点。
    expect(source.queueMs).toBeCloseTo(0, 5);
    expect(m.queueMs).toBeCloseTo(115, 5);
    expect(source.startedAtMs).toBeCloseTo(115, 5);
    expect(source.callMs).toBeCloseTo(25, 5);
    expect(source.endedAtMs).toBeCloseTo(140, 5);
    expect(source.endedAtMs! - source.startedAtMs!).toBeCloseTo(source.callMs!, 5);
    expect(m.preMs).toBeCloseTo(115, 5);
    expect(m.totalMs).toBeCloseTo(140, 5);
    expect(m.totalBudgetMs).toBe(REQUEST_BUDGET_MS);

    const criticalPath = m.criticalPath!;
    expect(criticalPath).toBeDefined();
    expect(criticalPath.wallMs).toBeCloseTo(m.totalMs, 5);
    expect(criticalPath.globalQueueMs).toBeCloseTo(115, 5);
    expect(criticalPath.upstreamWorkMs).toBeCloseTo(25, 5);
    expect(criticalPath.upstreamSpanMs).toBeCloseTo(25, 5);
    expect(criticalPath.blockingStage).toBe("global_queue");
    expect(criticalPath.stages.global_queue).toBeCloseTo(115, 5);
    expect(criticalPath.stages.upstream).toBeCloseTo(25, 5);
    expect(criticalPath.sourceIntervals).toHaveLength(1);
    expect(criticalPath.sourceIntervals[0]!.sourceId).toBe(SOURCE_ID);
    expect(criticalPath.sourceIntervals[0]!.startMs).toBeCloseTo(115, 5);
    expect(criticalPath.sourceIntervals[0]!.endMs).toBeCloseTo(140, 5);
  });

  it("全局排队 70ms 后 single 返回的源指标同样相对正式请求起点", async () => {
    vi.useFakeTimers();
    const first = deferred<GatewaySearchResult>();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    setExternalEngineProviders([
      fakeProvider(async (_query, callIndex) => {
        if (callIndex === 1) {
          firstStarted.resolve();
          return first.promise;
        }
        secondStarted.resolve();
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        return okResult("Single Hit");
      }),
    ]);
    const svc = createSvc();

    const firstRequest = svc.search({ query: "hold slot", categories: "general" });
    await firstStarted.promise;
    await vi.advanceTimersByTimeAsync(10);

    const singleRequest = svc.single({ sourceId: SOURCE_ID, query: "queued single" });
    await vi.advanceTimersByTimeAsync(70);

    first.resolve(okResult("First Hit"));
    await firstRequest;
    await secondStarted.promise;
    await vi.advanceTimersByTimeAsync(20);
    const single = await singleRequest;

    expect(single.ok).toBe(true);
    expect(single.metric.called).toBe(true);
    expect(single.metric.queueMs).toBeCloseTo(0, 5);
    expect(single.metric.startedAtMs).toBeCloseTo(70, 5);
    expect(single.metric.callMs).toBeCloseTo(20, 5);
    expect(single.metric.endedAtMs).toBeCloseTo(90, 5);
    expect(single.metric.endedAtMs! - single.metric.startedAtMs!).toBeCloseTo(
      single.metric.callMs!,
      5,
    );
  });
});

describe("同步长任务跨过期限：微任务先于 timer 也不得视为成功", () => {
  function fakeNow() {
    vi.useFakeTimers();
    return vi.spyOn(performance, "now").mockReturnValue(0);
  }

  function sourceMetricOf(metrics: SearchMetrics[]) {
    expect(metrics).toHaveLength(1);
    return metrics[0]!.sourceMetrics?.find((item) => item.sourceId === SOURCE_ID);
  }

  it("单源预算已过而总预算未过：迟到成功转为可重试超时且不计供应商计费", async () => {
    const now = fakeNow();
    setExternalEngineProviders([
      fakeProvider(() => {
        now.mockReturnValue(150);
        return Promise.resolve(okResult("Late Source Hit"));
      }, 100),
    ]);
    const metrics: SearchMetrics[] = [];
    const svc = createSvc(metrics);

    const res = await svc.search({ query: "late source", categories: "general" });

    expect(res.ok).toBe(false);
    expect(res.code).toBe(ErrorCodes.SEARCH_TIMEOUT);
    expect(res.text).not.toContain("Late Source Hit");
    expect(res.text).not.toContain("请求预算耗尽");
    expect(res.text).toContain(">100ms");
    const source = sourceMetricOf(metrics);
    expect(source).toMatchObject({
      called: true,
      status: "timeout",
      rawCount: 0,
      cleanedCount: 0,
    });
    expect(source?.error).toMatchObject({ kind: "timeout", retryable: true });
    expect(source?.error?.message).toContain(">100ms");
    expect(source?.billing).toMatchObject({ calls: 1, billingKnown: false });
    expect(source?.billing?.billedCalls).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("总预算已过：迟到成功按预算超时结束且源失败仍为可重试超时", async () => {
    const now = fakeNow();
    setExternalEngineProviders([
      fakeProvider(() => {
        now.mockReturnValue(1500);
        return Promise.resolve(okResult("Late Budget Hit"));
      }, 5000),
    ]);
    const metrics: SearchMetrics[] = [];
    const svc = createSvc(metrics);

    const res = await svc.search({ query: "late budget", categories: "general" });

    expect(res.ok).toBe(false);
    expect(res.code).toBe(ErrorCodes.SEARCH_TIMEOUT);
    expect(res.text).not.toContain("Late Budget Hit");
    expect(res.text).toContain(`请求预算耗尽（>${REQUEST_BUDGET_MS}ms）`);
    const source = sourceMetricOf(metrics);
    expect(source).toMatchObject({
      called: true,
      status: "timeout",
      rawCount: 0,
      cleanedCount: 0,
    });
    expect(source?.error).toMatchObject({ kind: "timeout", retryable: true });
    expect(source?.error?.message).toContain(`>${REQUEST_BUDGET_MS}ms`);
    expect(source?.billing).toMatchObject({ calls: 1, billingKnown: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("墙钟前跳不触发预算到期：正常结果仍完整交付", async () => {
    fakeNow();
    setExternalEngineProviders([
      fakeProvider(() => {
        vi.setSystemTime(new Date("2035-01-01T00:00:00Z"));
        return Promise.resolve(okResult("Monotonic Hit"));
      }),
    ]);
    const metrics: SearchMetrics[] = [];
    const svc = createSvc(metrics);

    const res = await svc.search({ query: "wall clock jump", categories: "general" });

    expect(res.ok).toBe(true);
    expect(res.text).toContain("Monotonic Hit");
    expect(res.text).not.toContain("请求预算已耗尽");
    expect(metrics[0]?.incomplete).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("请求级日志不回显原始查询", () => {
  it("search done 与 METRICS 日志仅记 requestId/计数或长度，metricsSink 仍保留查询与来源指标", async () => {
    vi.useFakeTimers();
    const debugSpy = vi.spyOn(silentLogger, "debug").mockImplementation(() => {});
    const sensitiveQuery = "token=query-credential-fixture";
    setExternalEngineProviders([fakeProvider(async () => okResult("Safe Hit"))]);
    const metrics: SearchMetrics[] = [];
    const svc = createSvc(metrics);

    const res = await svc.search({ query: sensitiveQuery, categories: "general" });

    expect(res.ok).toBe(true);
    const messages = debugSpy.mock.calls.map(([message]) => message);
    const doneLine = messages.find((message) => message.startsWith("search done (unified):"));
    const metricsLine = messages.find((message) => message.startsWith("METRICS "));
    expect(doneLine).toBeDefined();
    expect(metricsLine).toBeDefined();
    expect(doneLine).not.toContain(sensitiveQuery);
    expect(metricsLine).not.toContain(sensitiveQuery);

    expect(metrics).toHaveLength(1);
    const metric = metrics[0]!;
    expect(metric.query).toBe(sensitiveQuery);
    expect(metric.sourceMetrics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceId: SOURCE_ID, called: true, status: "success" }),
      ]),
    );
    expect(doneLine).toContain(metric.requestId!);
    const logged = JSON.parse(metricsLine!.slice("METRICS ".length)) as Record<string, unknown>;
    expect(logged.query).toBeUndefined();
    expect(logged.queryLength).toBe(sensitiveQuery.length);
    expect(logged.requestId).toBe(metric.requestId);
  });
});
