/**
 * T5 真实端口集成：正式搜索服务 + 注册源 + metricsSink。
 * 不依赖 search.sources 配置源，只使用外部注册的 EngineProvider 与显式路由。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineProvider, EngineRuntime, GatewaySearchResult } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import type { SearchMetrics, SearchOutcome, SearchService } from "../src/search/service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { createSilentLogger } from "./helpers/logger.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";

const GOOD_ID = "gateway.search:billing-good";
const FAIL_ID = "gateway.search:billing-fail";
const UNKNOWN_ID = "gateway.search:billing-unknown";
const BAD_ID = "gateway.search:billing-bad";
const LATE_ID = "gateway.search:billing-late";
const TRIO_IDS = [GOOD_ID, FAIL_ID, UNKNOWN_ID] as const;

const disabledDomainFilter: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

const GOOD_BILLING = {
  upstreamCalls: 1,
  usage: [{ unit: "requests", amount: 1 }],
  cost: { currency: "USD", amount: 0.01, estimated: false },
};

const FAIL_BILLING = {
  usage: [{ unit: "credits", amount: 2 }],
  cost: { currency: "USD", amount: 0.02, estimated: true },
};

const INVALID_BILLING = {
  upstreamCalls: -1,
  usage: [
    { unit: "credits", amount: -2 },
    { unit: "", amount: 1 },
  ],
  cost: { currency: "USD", amount: Number.NaN, estimated: "unknown" },
};

type SinkMode = "collect" | "none" | "throw";

interface Harness {
  svc: SearchService;
  metrics: SearchMetrics[];
  sinkCalls(): number;
}

interface HarnessOptions {
  sink?: SinkMode;
  requestTimeoutMs?: number;
}

interface Barrier {
  started: string[];
  arrive(name: string): Promise<void>;
}

interface NormalizedOutcome {
  ok: boolean;
  code: SearchOutcome["code"];
  text: string;
  results: SearchOutcome["results"];
}

function makeBarrier(expected: number): Barrier {
  const started: string[] = [];
  let release!: () => void;
  const allStarted = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    started,
    arrive(name: string): Promise<void> {
      started.push(name);
      if (started.length === expected) release();
      return allStarted;
    },
  };
}

const NO_BARRIER: Barrier = {
  started: [],
  arrive: async () => {},
};

function providerOf(
  name: string,
  search: EngineRuntime["search"],
  timeoutMs?: number,
): EngineProvider {
  return {
    id: `gateway.search:${name}`,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName: `Billing ${name}`,
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    enabled: () => true,
    ...(timeoutMs === undefined ? {} : { timeoutMs: () => timeoutMs }),
    runtime: { kind: "search", search },
  };
}

function hitResult(text: string, billing?: unknown): GatewaySearchResult {
  const result = {
    ok: true,
    latencyMs: 1,
    results: [{
      ref: `web@https://example.test/${encodeURIComponent(text)}`,
      text,
      score: 0.9,
    }],
  };
  return (billing === undefined ? result : { ...result, billing }) as GatewaySearchResult;
}

function failResult(billing?: unknown): GatewaySearchResult {
  const result = {
    ok: false,
    latencyMs: 1,
    error: { kind: "api", message: "upstream failed", status: 500 },
  };
  return (billing === undefined ? result : { ...result, billing }) as GatewaySearchResult;
}

function trioProviders(barrier: Barrier = NO_BARRIER): EngineProvider[] {
  const good = providerOf("billing-good", async () => {
    await barrier.arrive("good");
    return hitResult("Good Billing Hit", GOOD_BILLING);
  });
  const fail = providerOf("billing-fail", async () => {
    await barrier.arrive("fail");
    return failResult(FAIL_BILLING);
  });
  const unknown = providerOf("billing-unknown", async () => {
    await barrier.arrive("unknown");
    return hitResult("Unknown Billing Hit");
  });
  return [good, fail, unknown];
}

function sinkFor(
  mode: SinkMode,
  metrics: SearchMetrics[],
  onCall: () => void,
): ((metric: SearchMetrics) => void) | undefined {
  if (mode === "none") return undefined;
  return (metric) => {
    onCall();
    if (mode === "throw") throw new Error("metrics sink failed");
    metrics.push(metric);
  };
}

function createHarness(
  providers: readonly EngineProvider[],
  ids: readonly string[],
  options: HarnessOptions = {},
): Harness {
  setExternalEngineProviders(providers);
  const metrics: SearchMetrics[] = [];
  let calls = 0;
  const metricsSink = sinkFor(options.sink ?? "collect", metrics, () => {
    calls += 1;
  });
  const settings = makeSettings({
    ad_filter: { enabled: false },
    rerank: { enabled: false, engine_boost: {} },
    embedding: { enabled: false },
    search: {
      max_concurrent: 4,
      source_max_concurrent: 8,
      request_timeout_ms: options.requestTimeoutMs ?? 1000,
      sources: {},
      routing: {
        categories: {
          general: { mode: "explicit", resident: [...ids] },
        },
      },
    },
  });
  const svc = createRuntimeSearchService(settings, makeSecrets(), createSilentLogger(), {
    domainFilter: disabledDomainFilter,
    ...(metricsSink ? { metricsSink } : {}),
  });
  return { svc, metrics, sinkCalls: () => calls };
}

function normalizedOutcome(outcome: SearchOutcome): NormalizedOutcome {
  return {
    ok: outcome.ok,
    code: outcome.code,
    text: outcome.text.replace(/\d+(?:\.\d+)?\s*ms/g, "<ms>"),
    results: outcome.results,
  };
}

function sourceMetricOf(metric: SearchMetrics, sourceId: string) {
  const source = metric.sourceMetrics?.find((item) => item.sourceId === sourceId);
  expect(source, `缺少源级指标 ${sourceId}`).toBeDefined();
  return source!;
}

function expectTrioSourceMetrics(metric: SearchMetrics): void {
  const good = sourceMetricOf(metric, GOOD_ID);
  const fail = sourceMetricOf(metric, FAIL_ID);
  const unknown = sourceMetricOf(metric, UNKNOWN_ID);
  expect(good).toMatchObject({ called: true, status: "success", billing: GOOD_BILLING });
  expect(fail).toMatchObject({ called: true, status: "failed", billing: FAIL_BILLING });
  expect(unknown).toMatchObject({ called: true, status: "success" });
  expect(unknown.billing).toBeUndefined();
  expect(good.billingDiagnostics).toEqual([]);
  expect(fail.billingDiagnostics).toEqual([]);
  expect(unknown.billingDiagnostics).toEqual([]);
}

const TRIO_SUMMARY = {
  sourceCalls: 3,
  upstreamCalls: { total: 1, coveredSources: 1, totalSources: 3, complete: false },
  usage: [
    { unit: "credits", amount: 2, coveredSources: 1, totalSources: 3, complete: false },
    { unit: "requests", amount: 1, coveredSources: 1, totalSources: 3, complete: false },
  ],
  costs: [
    { currency: "USD", estimated: false, amount: 0.01, coveredSources: 1, totalSources: 3, complete: false },
    { currency: "USD", estimated: true, amount: 0.02, coveredSources: 1, totalSources: 3, complete: false },
  ],
  coverage: {
    totalSources: 3,
    knownSources: 2,
    complete: false,
    missingSources: [UNKNOWN_ID],
    invalidSources: [],
  },
  diagnostics: [],
};

const INVALID_DIAGNOSTICS = [
  { sourceId: BAD_ID, field: "billing.upstreamCalls", code: "negative" },
  { sourceId: BAD_ID, field: "billing.usage[0].amount", code: "negative" },
  { sourceId: BAD_ID, field: "billing.usage[1].unit", code: "empty" },
  { sourceId: BAD_ID, field: "billing.cost.amount", code: "non_finite" },
  { sourceId: BAD_ID, field: "billing.cost.estimated", code: "invalid_type" },
];

afterEach(() => {
  resetExternalEngineProvidersForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("T5 用量的真实搜索端口集成", () => {
  it("单次三源并行返回合法、失败带量、未知，汇总 metrics.billing 且不跨请求累计", async () => {
    const barrier = makeBarrier(TRIO_IDS.length);
    const harness = createHarness(trioProviders(barrier), TRIO_IDS);

    const first = await harness.svc.search({ query: "billing trio", categories: "general" });
    expect(first.ok, first.text).toBe(true);
    expect(first.text).toContain("Good Billing Hit");
    expect(first.text).toContain("Unknown Billing Hit");
    expect([...barrier.started].sort()).toEqual(["fail", "good", "unknown"]);
    expect(harness.metrics).toHaveLength(1);
    expect(harness.sinkCalls()).toBe(1);

    const firstMetrics = harness.metrics[0]!;
    expect(firstMetrics.billing).toEqual(TRIO_SUMMARY);
    expectTrioSourceMetrics(firstMetrics);

    const firstBillingSnapshot = JSON.stringify(firstMetrics.billing);
    const second = await harness.svc.search({ query: "billing trio second", categories: "general" });
    expect(second.ok, second.text).toBe(true);
    expect(harness.metrics).toHaveLength(2);
    expect(harness.sinkCalls()).toBe(2);
    expect(harness.metrics[1]!.billing).toEqual(TRIO_SUMMARY);
    expect(JSON.stringify(harness.metrics[0]!.billing)).toBe(firstBillingSnapshot);
  });

  it("同一源变体多次调用分别计量：失败后成功仍累加 sourceCalls、upstreamCalls、usage 与 cost", async () => {
    const sourceId = "gateway.search:billing-variant";
    const seen: string[] = [];
    const failureBilling = {
      upstreamCalls: 1,
      usage: [{ unit: "credits", amount: 2 }],
      cost: { currency: "USD", amount: 0.5, estimated: false },
    };
    const successBilling = {
      upstreamCalls: 2,
      usage: [{ unit: "credits", amount: 3 }],
      cost: { currency: "USD", amount: 0.25, estimated: false },
    };
    const variantProvider = providerOf("billing-variant", async (query) => {
      seen.push(query);
      return query === "variant-fail"
        ? failResult(failureBilling)
        : hitResult("Variant Success Hit", successBilling);
    });
    const harness = createHarness([variantProvider], [sourceId]);

    const outcome = await harness.svc.search({
      query: "variant-fail",
      variants: ["variant-good"],
      categories: "general",
    });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain("Variant Success Hit");
    expect(seen).toEqual(["variant-fail", "variant-good"]);
    expect(harness.metrics).toHaveLength(1);

    const metric = harness.metrics[0]!;
    const variantStatuses = metric.sourceMetrics
      ?.filter((item) => item.sourceId === sourceId)
      .map((item) => item.status);
    expect(variantStatuses).toEqual(["failed", "success"]);
    expect(metric.billing).toEqual({
      sourceCalls: 2,
      upstreamCalls: { total: 3, coveredSources: 2, totalSources: 2, complete: true },
      usage: [
        { unit: "credits", amount: 5, coveredSources: 2, totalSources: 2, complete: true },
      ],
      costs: [
        {
          currency: "USD",
          estimated: false,
          amount: 0.75,
          coveredSources: 2,
          totalSources: 2,
          complete: true,
        },
      ],
      coverage: {
        totalSources: 2,
        knownSources: 2,
        complete: true,
        missingSources: [],
        invalidSources: [],
      },
      diagnostics: [],
    });
  });

  it("非法计费只记录源级诊断且不入账，合法候选仍正常交付", async () => {
    const bad = providerOf("billing-bad", async () =>
      hitResult("Valid Candidate With Bad Billing", INVALID_BILLING));
    const harness = createHarness([bad], [BAD_ID]);

    const outcome = await harness.svc.search({ query: "invalid billing", categories: "general" });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain("Valid Candidate With Bad Billing");
    expect(harness.metrics).toHaveLength(1);

    const metric = harness.metrics[0]!;
    expect(metric.billing).toEqual({
      sourceCalls: 1,
      upstreamCalls: { total: 0, coveredSources: 0, totalSources: 1, complete: false },
      usage: [],
      costs: [],
      coverage: {
        totalSources: 1,
        knownSources: 0,
        complete: false,
        missingSources: [],
        invalidSources: [BAD_ID],
      },
      diagnostics: INVALID_DIAGNOSTICS,
    });
    const source = sourceMetricOf(metric, BAD_ID);
    expect(source).toMatchObject({
      called: true,
      status: "success",
      rawCount: 1,
      cleanedCount: 1,
    });
    expect(source.billing).toBeUndefined();
    expect(source.billingDiagnostics).toHaveLength(5);
    expect(source.billingDiagnostics).toEqual(expect.arrayContaining(
      INVALID_DIAGNOSTICS.map((item) => expect.objectContaining(item)),
    ));
  });

  it("关闭或失效 metricsSink 不改变搜索结果，sink 只被调用一次", async () => {
    const providers = trioProviders();
    const closed = createHarness(providers, TRIO_IDS, { sink: "none" });
    const closedOutcome = await closed.svc.search({ query: "sink comparison", categories: "general" });
    expect(closed.metrics).toEqual([]);
    expect(closed.sinkCalls()).toBe(0);

    const normal = createHarness(providers, TRIO_IDS, { sink: "collect" });
    const normalOutcome = await normal.svc.search({ query: "sink comparison", categories: "general" });
    expect(normal.metrics).toHaveLength(1);
    expect(normalizedOutcome(normalOutcome)).toEqual(normalizedOutcome(closedOutcome));

    const failing = createHarness(providers, TRIO_IDS, { sink: "throw" });
    const failingOutcome = await failing.svc.search({ query: "sink comparison", categories: "general" });
    expect(normalizedOutcome(failingOutcome)).toEqual(normalizedOutcome(closedOutcome));
    expect(failing.sinkCalls()).toBe(1);
    expect(failing.metrics).toEqual([]);
  });

  it("失败源超时后的迟到回包不重复记录，迟到计费不入账", async () => {
    vi.useFakeTimers();
    let releaseLate: (value: GatewaySearchResult) => void = () => {};
    const late = providerOf("billing-late", () => new Promise<GatewaySearchResult>((resolve) => {
      releaseLate = resolve;
    }), 25);
    const harness = createHarness([late], [LATE_ID], { requestTimeoutMs: 1000 });

    const pending = harness.svc.search({ query: "late billing", categories: "general" });
    await vi.advanceTimersByTimeAsync(30);
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(ErrorCodes.SEARCH_TIMEOUT);
    expect(harness.metrics).toHaveLength(1);
    expect(harness.sinkCalls()).toBe(1);

    const metric = harness.metrics[0]!;
    expect(sourceMetricOf(metric, LATE_ID)).toMatchObject({
      called: true,
      status: "timeout",
    });
    expect(metric.billing).toEqual({
      sourceCalls: 1,
      upstreamCalls: { total: 0, coveredSources: 0, totalSources: 1, complete: false },
      usage: [],
      costs: [],
      coverage: {
        totalSources: 1,
        knownSources: 0,
        complete: false,
        missingSources: [LATE_ID],
        invalidSources: [],
      },
      diagnostics: [],
    });
    const billingSnapshot = JSON.stringify(metric.billing);

    releaseLate({
      ok: true,
      latencyMs: 1,
      results: [{ ref: "web@https://example.test/late", text: "迟到结果" }],
      billing: {
        upstreamCalls: 1,
        usage: [{ unit: "credits", amount: 99 }],
        cost: { currency: "USD", amount: 9, estimated: false },
      },
    });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.metrics).toHaveLength(1);
    expect(harness.sinkCalls()).toBe(1);
    expect(JSON.stringify(harness.metrics[0]!.billing)).toBe(billingSnapshot);
    expect(JSON.stringify(harness.metrics[0]!.billing)).not.toContain("99");
    expect(sourceMetricOf(harness.metrics[0]!, LATE_ID).billing).toBeUndefined();
  });
});
