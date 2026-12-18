import fc, { type AsyncCommand } from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import {
  createSearchService,
  type SearchMetrics,
  type SearchOutcome,
  type SearchService,
} from "../src/search/service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";
import {
  buildDeepseekFaultResponse,
  buildSearxngFaultResponse,
  makeFetchStub,
} from "./helpers/network.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const PROPERTY_ID = "search.stateful";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);

const FUZZ = loadFuzzConfig(PROPERTY_ID, ACTIVE);
const fuzzOptions = FUZZ.options;

const SEARXNG_URL = "http://searx.test";
const DEEPSEEK_URL = "http://deepseek.test/v1/tools";
const SEARXNG_TIMEOUT_MS = 20;
const DEEPSEEK_TIMEOUT_MS = 15;
const CONFIG_TTL_MS = 60_000;
const BASE_TIME_MS = 1_000_000;
const MAX_SETTLE_MS = 120;
const JSON_HEADERS = { "Content-Type": "application/json" };

const silentLogger = new Logger("error");
silentLogger.error = () => {};

const domainFilter: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

type SearxngMode = "ok" | "empty" | "http500" | "timeout" | "body_hang" | "network" | "invalid_json";
type DeepseekMode = "ok" | "empty" | "api" | "auth" | "timeout" | "body_hang" | "network" | "invalid";
type Query = "alpha" | "beta";

const SEARXNG_MODES: readonly SearxngMode[] = [
  "ok",
  "empty",
  "http500",
  "timeout",
  "body_hang",
  "network",
  "invalid_json",
];
const DEEPSEEK_MODES: readonly DeepseekMode[] = [
  "ok",
  "empty",
  "api",
  "auth",
  "timeout",
  "body_hang",
  "network",
  "invalid",
];
const QUERIES: readonly Query[] = ["alpha", "beta"];

interface SearxngEval {
  ok: boolean;
  hasResults?: boolean;
  kind?: "http" | "timeout" | "network" | "invalid_json";
}

const SEARXNG_EVAL_BY_MODE: Record<SearxngMode, () => SearxngEval> = {
  ok: () => ({ ok: true, hasResults: true }),
  empty: () => ({ ok: true, hasResults: false }),
  http500: () => ({ ok: false, kind: "http" }),
  timeout: () => ({ ok: false, kind: "timeout" }),
  body_hang: () => ({ ok: false, kind: "timeout" }),
  network: () => ({ ok: false, kind: "network" }),
  invalid_json: () => ({ ok: false, kind: "invalid_json" }),
};

function evalSearxng(mode: SearxngMode): SearxngEval {
  return SEARXNG_EVAL_BY_MODE[mode]();
}

interface DeepseekEval {
  ok: boolean;
  hasResults?: boolean;
  kind?: "api" | "auth" | "timeout" | "network" | "invalid";
}

const DEEPSEEK_EVAL_BY_MODE: Record<DeepseekMode, () => DeepseekEval> = {
  ok: () => ({ ok: true, hasResults: true }),
  empty: () => ({ ok: true, hasResults: false }),
  api: () => ({ ok: false, kind: "api" }),
  auth: () => ({ ok: false, kind: "auth" }),
  timeout: () => ({ ok: false, kind: "timeout" }),
  body_hang: () => ({ ok: false, kind: "timeout" }),
  network: () => ({ ok: false, kind: "network" }),
  invalid: () => ({ ok: false, kind: "invalid" }),
};

function evalDeepseek(mode: DeepseekMode): DeepseekEval {
  return DEEPSEEK_EVAL_BY_MODE[mode]();
}

function searxngMetricStatus(mode: SearxngMode): "success" | "empty" | "timeout" | "failed" {
  switch (mode) {
    case "ok":
      return "success";
    case "empty":
      return "empty";
    case "timeout":
    case "body_hang":
      return "timeout";
    default:
      return "failed";
  }
}

function deepseekMetricStatus(mode: DeepseekMode): "success" | "empty" | "timeout" | "failed" {
  switch (mode) {
    case "ok":
      return "success";
    case "empty":
      return "empty";
    case "timeout":
    case "body_hang":
      return "timeout";
    default:
      return "failed";
  }
}

interface ExpectedOutcome {
  ok: boolean;
  code?: string;
  searxngResult: boolean;
  deepseekResult: boolean;
  deepseekFailureKind?: string;
  searxngFallbackNote: boolean;
  incomplete: boolean;
}

function expectedErrorCode(searxngKind: SearxngEval["kind"], deepseekKind: DeepseekEval["kind"]): string {
  if (deepseekKind === "auth") return ErrorCodes.SEARCH_AUTH_REQUIRED;
  switch (searxngKind) {
    case "timeout":
      return ErrorCodes.SEARCH_TIMEOUT;
    case "invalid_json":
      return ErrorCodes.SEARCH_INVALID;
    default:
      return ErrorCodes.SEARCH_UPSTREAM;
  }
}

function evaluationHasResults(evaluation: SearxngEval | DeepseekEval): boolean {
  return Boolean(evaluation.ok && evaluation.hasResults);
}

function freshFailureOutcome(searxng: SearxngEval, deepseek: DeepseekEval): ExpectedOutcome {
  return {
    ok: false,
    code: expectedErrorCode(searxng.kind, deepseek.ok ? undefined : deepseek.kind),
    searxngResult: false,
    deepseekResult: false,
    searxngFallbackNote: false,
    incomplete: true,
  };
}

function freshSuccessOutcome(
  searxng: SearxngEval,
  deepseek: DeepseekEval,
  upstreamProvided: boolean,
): ExpectedOutcome {
  const degraded = !searxng.ok || !deepseek.ok;
  return {
    ok: true,
    searxngResult: evaluationHasResults(searxng),
    deepseekResult: evaluationHasResults(deepseek),
    deepseekFailureKind: deepseek.ok ? undefined : deepseek.kind,
    searxngFallbackNote: !searxng.ok && upstreamProvided,
    incomplete: degraded,
  };
}

function evaluateFresh(searxngMode: SearxngMode, deepseekMode: DeepseekMode): ExpectedOutcome {
  const searxng = evalSearxng(searxngMode);
  const deepseek = evalDeepseek(deepseekMode);
  const upstreamProvided = evaluationHasResults(deepseek);

  if (!searxng.ok && !upstreamProvided) {
    return freshFailureOutcome(searxng, deepseek);
  }

  return freshSuccessOutcome(searxng, deepseek, upstreamProvided);
}

interface SearchModel {
  now: number;
  searxngMode: SearxngMode;
  deepseekMode: DeepseekMode;
  searches: number;
  configAt?: number;
  expectedCalls: { config: number; searxng: number; deepseek: number };
}

interface SearchWorldState {
  searxngMode: SearxngMode;
  deepseekMode: DeepseekMode;
}

interface SearchWorld {
  svc: SearchService;
  state: SearchWorldState;
  calls: { config: number; searxng: number; deepseek: number };
  metrics: SearchMetrics[];
  inflight: number;
}

function noteConfigFetch(model: SearchModel): void {
  if (model.configAt !== undefined && model.now - model.configAt < CONFIG_TTL_MS) return;
  model.expectedCalls.config += 1;
  model.configAt = model.now;
}

function configSearchResponse(world: SearchWorld): Response {
  world.calls.config += 1;
  return new Response(
    JSON.stringify({ engines: [{ name: "mock", enabled: true }], categories: ["general"] }),
    { status: 200, headers: JSON_HEADERS },
  );
}

function searxngSearchResponse(
  world: SearchWorld,
  url: string,
  signal: AbortSignal | null,
): Response | Promise<Response> {
  world.calls.searxng += 1;
  const query = new URL(url).searchParams.get("q") ?? "";
  return buildSearxngFaultResponse(world.state.searxngMode, query, signal);
}

function deepseekSearchResponse(
  world: SearchWorld,
  init: RequestInit,
  signal: AbortSignal | null,
): Response | Promise<Response> {
  world.calls.deepseek += 1;
  const body = JSON.parse(String(init.body ?? "{}")) as { query?: string };
  return buildDeepseekFaultResponse(world.state.deepseekMode, String(body.query ?? ""), signal);
}

function routeSearchFetch(
  world: SearchWorld,
  url: string,
  init: RequestInit,
  signal: AbortSignal | null,
): Response | Promise<Response> {
  if (url.startsWith(`${SEARXNG_URL}/config`)) return configSearchResponse(world);
  if (url.startsWith(`${SEARXNG_URL}/search`)) return searxngSearchResponse(world, url, signal);
  if (url.startsWith(`${DEEPSEEK_URL}/search`)) return deepseekSearchResponse(world, init, signal);
  throw new Error(`意外网络请求：${url}`);
}

function finishSearchFetch<T>(world: SearchWorld, promise: Promise<T>): Promise<T> {
  return promise.finally(() => {
    world.inflight -= 1;
  });
}

function createWorld(): SearchWorld {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME_MS);

  const world: SearchWorld = {
    svc: undefined as unknown as SearchService,
    state: { searxngMode: "ok", deepseekMode: "ok" },
    calls: { config: 0, searxng: 0, deepseek: 0 },
    metrics: [],
    inflight: 0,
  };

  const stub = makeFetchStub((url, init) => {
    const signal = init.signal ?? null;
    world.inflight += 1;
    try {
      return finishSearchFetch(world, Promise.resolve(routeSearchFetch(world, url, init, signal)));
    } catch (err) {
      world.inflight -= 1;
      return Promise.reject(err);
    }
  });
  vi.stubGlobal("fetch", stub.fetch);

  const settings = makeSettings({
    searxng: { url: SEARXNG_URL, timeout_ms: SEARXNG_TIMEOUT_MS },
    search: {
      max_concurrent: 2,
      max_results: 10,
      max_results_cap: 50,
      routing: { categories: { general: { resident: ["searxng", "gateway.upstream:deepseek"], order: ["searxng", "gateway.upstream:deepseek"] } } },
      deepseek: {
        enabled: true,
        mode: "raw",
        limit: 10,
        api: { base_url: DEEPSEEK_URL, timeout_ms: DEEPSEEK_TIMEOUT_MS },
      },
    },
    rerank: { enabled: false, engine_boost: {} },
  });
  const deps = searchServiceDeps(
    settings,
    makeSecrets({ search: { deepseek: { api_key: "test-key" } } }),
  );
  world.svc = createSearchService(deps, domainFilter, silentLogger, {
    metricsSink: (metrics) => {
      world.metrics.push(metrics);
    },
  });
  return world;
}

async function settleVirtual<T>(promise: Promise<T>, label: string): Promise<T> {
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
    if (elapsed >= MAX_SETTLE_MS) {
      throw new Error(`${label} 在虚拟时钟 ${MAX_SETTLE_MS}ms 内未结束`);
    }
    await vi.advanceTimersByTimeAsync(1);
    elapsed += 1;
  }
  if (failure !== undefined) throw failure;
  return value as T;
}

function assertOutcome(result: SearchOutcome, expected: ExpectedOutcome, query: Query): void {
  expect(result.ok, `ok query=${query}`).toBe(expected.ok);
  expect(result.code, `code query=${query}`).toBe(expected.code);
  if (!expected.ok) {
    expect(result.text).toContain("搜索失败");
    return;
  }
  expect(result.text).toContain(`# Search: ${query}`);
  expect(result.text.includes(`SearxngHit:${query}`)).toBe(expected.searxngResult);
  expect(result.text.includes(`DeepHit:${query}`)).toBe(expected.deepseekResult);
  if (expected.deepseekFailureKind) {
    expect(result.text).toContain(`DeepSeek 上游不可用（${expected.deepseekFailureKind}）`);
  } else {
    expect(result.text).not.toContain("DeepSeek 上游不可用（");
  }
  expect(result.text.includes("searxng 未返回结果，以下结果来自通用上游。")).toBe(
    expected.searxngFallbackNote,
  );
}

class SetSearxngCommand implements AsyncCommand<SearchModel, SearchWorld> {
  constructor(private readonly mode: SearxngMode) {}
  check(): boolean {
    return true;
  }
  async run(model: SearchModel, world: SearchWorld): Promise<void> {
    model.searxngMode = this.mode;
    world.state.searxngMode = this.mode;
  }
  toString(): string {
    return `setSearxng(${this.mode})`;
  }
}

class SetDeepseekCommand implements AsyncCommand<SearchModel, SearchWorld> {
  constructor(private readonly mode: DeepseekMode) {}
  check(): boolean {
    return true;
  }
  async run(model: SearchModel, world: SearchWorld): Promise<void> {
    model.deepseekMode = this.mode;
    world.state.deepseekMode = this.mode;
  }
  toString(): string {
    return `setDeepseek(${this.mode})`;
  }
}

class AdvanceCommand implements AsyncCommand<SearchModel, SearchWorld> {
  constructor(private readonly ms: number) {}
  check(): boolean {
    return true;
  }
  async run(model: SearchModel, world: SearchWorld): Promise<void> {
    expect(vi.getTimerCount(), "advance 前应无遗留计时器").toBe(0);
    await vi.advanceTimersByTimeAsync(this.ms);
    model.now += this.ms;
    expect(Date.now(), "虚拟时钟同步").toBe(model.now);
    expect(vi.getTimerCount(), "advance 后应无遗留计时器").toBe(0);
    expect(world.calls).toEqual(model.expectedCalls);
  }
  toString(): string {
    return `advance(${this.ms}ms)`;
  }
}

class SearchCommand implements AsyncCommand<SearchModel, SearchWorld> {
  constructor(private readonly query: Query) {}
  check(): boolean {
    return true;
  }
  async run(model: SearchModel, world: SearchWorld): Promise<void> {
    expect(Date.now(), "搜索开始前虚拟时钟同步").toBe(model.now);
    noteConfigFetch(model);

    const expected = evaluateFresh(model.searxngMode, model.deepseekMode);
    model.expectedCalls.searxng += 1;
    model.expectedCalls.deepseek += 1;

    const metricsBefore = world.metrics.length;
    const result = await settleVirtual(world.svc.search({ query: this.query }), `search(${this.query})`);
    const endNow = Date.now();
    model.now = endNow;

    expect(vi.getTimerCount(), `搜索结束后计时器未清理 query=${this.query}`).toBe(0);
    expect(world.inflight, `搜索结束后仍有挂起请求 query=${this.query}`).toBe(0);
    expect(world.calls).toEqual(model.expectedCalls);

    // 每次请求都产生一条可关联的终态观测与当次 sourceMetrics（无缓存命中）。
    expect(world.metrics.length).toBe(metricsBefore + 1);
    const metrics = world.metrics.at(-1)!;
    expect(metrics.upstreamBatches).toBe(1);
    const sourceMetrics = metrics.sourceMetrics ?? [];
    expect(sourceMetrics.find((s) => s.sourceId === "searxng")).toMatchObject({
      called: true,
      status: searxngMetricStatus(model.searxngMode),
    });
    const deepseek = sourceMetrics.find((s) => s.sourceId === "gateway.upstream:deepseek");
    expect(deepseek).toMatchObject({
      called: true,
      status: deepseekMetricStatus(model.deepseekMode),
    });
    expect(deepseek?.billing?.calls).toBe(1);

    if (expected.ok) {
      expect(metrics.errorCode).toBeUndefined();
      expect(metrics.incomplete).toBe(expected.incomplete);
      expect(metrics.finalCount).toBeDefined();
      expect(metrics.resultSources).toBeDefined();
    } else {
      // T-01：失败/错误请求同样产生一条可关联的终态观测记录。
      expect(metrics.errorCode).toBe(expected.code);
      expect(metrics.outcome).toBeDefined();
      expect(metrics.incomplete).toBe(true);
    }

    assertOutcome(result, expected, this.query);
    model.searches += 1;
  }
  toString(): string {
    return `search(${this.query})`;
  }
}

const setSearxngArb = fc.constantFrom<SearxngMode>(...SEARXNG_MODES).map((mode) => new SetSearxngCommand(mode));
const setDeepseekArb = fc.constantFrom<DeepseekMode>(...DEEPSEEK_MODES).map((mode) => new SetDeepseekCommand(mode));
const searchArb = fc.constantFrom<Query>(...QUERIES).map((query) => new SearchCommand(query));
const advanceArb = fc
  .oneof(
    fc.constantFrom(0, 1, 2, 3, 5, 10, 15, 20, 29, 30, 31, 40, 60),
    fc.integer({ min: 0, max: 80 }),
  )
  .map((ms) => new AdvanceCommand(ms));

const commandsArb = fc.commands(
  [
    searchArb,
    searchArb,
    searchArb,
    advanceArb,
    advanceArb,
    setSearxngArb,
    setDeepseekArb,
  ],
  {
    maxCommands: 16,
    size: "max",
    ...(FUZZ.replayPath ? { replayPath: FUZZ.replayPath } : {}),
  },
);

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SearchService 有状态 fuzz：多上游故障/恢复、重复查询不缓存与降级不污染", () => {
  it.skipIf(!ACTIVE)(
    "search.stateful",
    { timeout: 30_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          const world = createWorld();
          let modelRef: SearchModel | undefined;
          try {
            await fc.asyncModelRun(
              () => {
                const model: SearchModel = {
                  now: Date.now(),
                  searxngMode: "ok",
                  deepseekMode: "ok",
                  searches: 0,
                  expectedCalls: { config: 0, searxng: 0, deepseek: 0 },
                };
                modelRef = model;
                return { model, real: world };
              },
              commands,
            );

            expect(modelRef).toBeDefined();
            const model = modelRef!;
            expect(Date.now()).toBe(model.now);
            expect(vi.getTimerCount(), "序列结束时不得遗留计时器").toBe(0);
            expect(world.inflight, "序列结束时不得遗留挂起请求").toBe(0);
            expect(world.calls, "序列结束时请求计数应与模型一致").toEqual(model.expectedCalls);
          } finally {
            vi.clearAllTimers();
            vi.unstubAllGlobals();
            vi.useRealTimers();
          }
        }),
        fuzzOptions,
      );
    },
  );
});
