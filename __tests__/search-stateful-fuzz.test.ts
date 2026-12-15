import fc, { type AsyncCommand } from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import type { Logger } from "../src/logger.js";
import {
  createSearchService,
  type SearchMetrics,
  type SearchOutcome,
  type SearchService,
} from "../src/search/service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { isFuzzPropertyEnabled } from "./helpers/fuzz.js";
import { delayWithSignal, hangUntilAbort, makeFetchStub, responseWithStream } from "./helpers/network.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const PROPERTY_ID = "search.stateful";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);

function parseEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} 必须是非负整数，收到：${raw}`);
  }
  return value;
}

const FUZZ_SEED = parseEnvInt("FUZZ_SEED", Math.floor(Math.random() * 0xffffffff));
const FUZZ_RUNS = parseEnvInt("FUZZ_RUNS", 50);
const FUZZ_PATH = process.env.FUZZ_PATH;
const FUZZ_REPLAY_PATH = process.env.FUZZ_REPLAY_PATH;
if (ACTIVE && FUZZ_PATH && !process.env.FUZZ_SEED) {
  throw new Error("设置 FUZZ_PATH 重放时必须同时设置 FUZZ_SEED");
}
if (ACTIVE && FUZZ_REPLAY_PATH && !FUZZ_PATH) {
  throw new Error("设置 FUZZ_REPLAY_PATH 重放时必须同时设置 FUZZ_PATH 与 FUZZ_SEED");
}
if (ACTIVE && FUZZ_RUNS <= 0) {
  throw new Error("FUZZ_RUNS 必须大于 0");
}

const fuzzOptions = {
  seed: FUZZ_SEED,
  numRuns: FUZZ_RUNS,
  ...(FUZZ_PATH ? { path: FUZZ_PATH } : {}),
};

if (ACTIVE) {
  console.log(
    `[fuzz] property=${PROPERTY_ID} seed=${FUZZ_SEED} numRuns=${FUZZ_RUNS}${FUZZ_PATH ? ` path=${FUZZ_PATH}` : ""}${FUZZ_REPLAY_PATH ? ` replayPath=${FUZZ_REPLAY_PATH}` : ""}`,
  );
}

const SEARXNG_URL = "http://searx.test";
const DEEPSEEK_URL = "http://deepseek.test/v1/tools";
const SEARXNG_TIMEOUT_MS = 20;
const DEEPSEEK_TIMEOUT_MS = 15;
const CACHE_TTL_MS = 30;
const CONFIG_TTL_MS = 60_000;
const BASE_TIME_MS = 1_000_000;
const MAX_SETTLE_MS = 120;
const JSON_HEADERS = { "Content-Type": "application/json" };

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  close: () => {},
} as Logger;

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

function evalSearxng(mode: SearxngMode): SearxngEval {
  switch (mode) {
    case "ok":
      return { ok: true, hasResults: true };
    case "empty":
      return { ok: true, hasResults: false };
    case "http500":
      return { ok: false, kind: "http" };
    case "timeout":
    case "body_hang":
      return { ok: false, kind: "timeout" };
    case "network":
      return { ok: false, kind: "network" };
    case "invalid_json":
      return { ok: false, kind: "invalid_json" };
  }
}

interface DeepseekEval {
  ok: boolean;
  hasResults?: boolean;
  kind?: "api" | "auth" | "timeout" | "network" | "invalid";
}

function evalDeepseek(mode: DeepseekMode): DeepseekEval {
  switch (mode) {
    case "ok":
      return { ok: true, hasResults: true };
    case "empty":
      return { ok: true, hasResults: false };
    case "api":
      return { ok: false, kind: "api" };
    case "auth":
      return { ok: false, kind: "auth" };
    case "timeout":
    case "body_hang":
      return { ok: false, kind: "timeout" };
    case "network":
      return { ok: false, kind: "network" };
    case "invalid":
      return { ok: false, kind: "invalid" };
  }
}

interface ExpectedOutcome {
  ok: boolean;
  code?: string;
  cacheHit: boolean;
  searxngResult: boolean;
  deepseekResult: boolean;
  deepseekFailureKind?: string;
  searxngFallbackNote: boolean;
  cacheWrite: boolean;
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

function evaluateFresh(searxngMode: SearxngMode, deepseekMode: DeepseekMode): ExpectedOutcome {
  const searxng = evalSearxng(searxngMode);
  const deepseek = evalDeepseek(deepseekMode);
  const upstreamProvided = Boolean(deepseek.ok && deepseek.hasResults);
  const lastData = searxng.ok;

  if (!lastData && !upstreamProvided) {
    return {
      ok: false,
      code: expectedErrorCode(searxng.kind, deepseek.ok ? undefined : deepseek.kind),
      cacheHit: false,
      searxngResult: false,
      deepseekResult: false,
      searxngFallbackNote: false,
      cacheWrite: false,
    };
  }

  const degraded = !searxng.ok || !deepseek.ok;
  return {
    ok: true,
    cacheHit: false,
    searxngResult: Boolean(searxng.ok && searxng.hasResults),
    deepseekResult: Boolean(deepseek.ok && deepseek.hasResults),
    deepseekFailureKind: deepseek.ok ? undefined : deepseek.kind,
    searxngFallbackNote: !searxng.ok && upstreamProvided,
    cacheWrite: !degraded,
  };
}

interface CachedEntry {
  searxngResult: boolean;
  deepseekResult: boolean;
  expiresAt: number;
}

interface SearchModel {
  now: number;
  searxngMode: SearxngMode;
  deepseekMode: DeepseekMode;
  cache: Map<Query, CachedEntry>;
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

function buildResponses(mode: SearxngMode | DeepseekMode, target: "searxng" | "deepseek", query: string, signal: AbortSignal | null): Response | Promise<Response> {
  const jsonHeaders = JSON_HEADERS;
  if (target === "searxng") {
    const m = mode as SearxngMode;
    switch (m) {
      case "ok":
        return delayWithSignal(
          5,
          () =>
            new Response(
              JSON.stringify({
                results: [
                  {
                    url: `https://searx.example/${query}`,
                    title: `SearxngHit:${query}`,
                    content: "searx content",
                    engine: "mock",
                    score: 0.9,
                  },
                ],
              }),
              { status: 200, headers: jsonHeaders },
            ),
          signal,
        );
      case "empty":
        return delayWithSignal(4, () => new Response(JSON.stringify({ results: [] }), { status: 200, headers: jsonHeaders }), signal);
      case "http500":
        return delayWithSignal(3, () => new Response("searxng failure", { status: 500, headers: jsonHeaders }), signal);
      case "timeout":
        return hangUntilAbort(signal);
      case "body_hang":
        return Promise.resolve(
          responseWithStream(signal, {
            headers: jsonHeaders,
            chunks: [{ text: '{"results":[' }],
            hang: true,
          }),
        );
      case "network":
        return delayWithSignal(
          3,
          () => {
            throw new Error("searxng network down");
          },
          signal,
        );
      case "invalid_json":
        return delayWithSignal(3, () => new Response("<not-json>", { status: 200, headers: jsonHeaders }), signal);
    }
  }

  const m = mode as DeepseekMode;
  switch (m) {
    case "ok": {
      const title = `DeepHit:${query}`;
      return delayWithSignal(
        5,
        () =>
          new Response(
            JSON.stringify({
              results: [
                {
                  url: `https://deep.example/${query}`,
                  title,
                  summary: "deep content",
                  rerank_score: 2.4,
                },
              ],
            }),
            { status: 200, headers: jsonHeaders },
          ),
        signal,
      );
    }
    case "empty":
      return delayWithSignal(4, () => new Response(JSON.stringify({ results: [] }), { status: 200, headers: jsonHeaders }), signal);
    case "api":
      return delayWithSignal(
        3,
        () => new Response(JSON.stringify({ error: { message: "deep api fail" } }), { status: 500, headers: jsonHeaders }),
        signal,
      );
    case "auth":
      return delayWithSignal(
        3,
        () => new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401, headers: jsonHeaders }),
        signal,
      );
    case "timeout":
      return hangUntilAbort(signal);
    case "body_hang":
      return Promise.resolve(
        responseWithStream(signal, {
          headers: jsonHeaders,
          chunks: [{ text: '{"results":[' }],
          hang: true,
        }),
      );
    case "network":
      return delayWithSignal(
        3,
        () => {
          throw new Error("deepseek network down");
        },
        signal,
      );
    case "invalid":
      return delayWithSignal(3, () => new Response("<not-json>", { status: 200, headers: jsonHeaders }), signal);
  }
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
    const done = <T>(p: Promise<T>): Promise<T> =>
      p.finally(() => {
        world.inflight -= 1;
      });
    try {
      if (url.startsWith(`${SEARXNG_URL}/config`)) {
        world.calls.config += 1;
        return done(
          Promise.resolve(
            new Response(
              JSON.stringify({ engines: [{ name: "mock", enabled: true }], categories: ["general"] }),
              { status: 200, headers: JSON_HEADERS },
            ),
          ),
        );
      }
      if (url.startsWith(`${SEARXNG_URL}/search`)) {
        world.calls.searxng += 1;
        const query = new URL(url).searchParams.get("q") ?? "";
        return done(Promise.resolve(buildResponses(world.state.searxngMode, "searxng", query, signal)));
      }
      if (url.startsWith(`${DEEPSEEK_URL}/search`)) {
        world.calls.deepseek += 1;
        const body = JSON.parse(String(init.body ?? "{}")) as { query?: string };
        return done(Promise.resolve(buildResponses(world.state.deepseekMode, "deepseek", String(body.query ?? ""), signal)));
      }
      throw new Error(`意外网络请求：${url}`);
    } catch (err) {
      world.inflight -= 1;
      return Promise.reject(err);
    }
  });
  vi.stubGlobal("fetch", stub.fetch);

  const settings = makeSettings({
    searxng: { url: SEARXNG_URL, timeout_ms: SEARXNG_TIMEOUT_MS },
    search: {
      quota_enabled: false,
      cache_ttl_ms: CACHE_TTL_MS,
      cache_max_entries: 32,
      max_concurrent: 2,
      max_results: 10,
      max_results_cap: 50,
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
    expect(result.cacheHit).toBeUndefined();
    return;
  }
  expect(result.text).toContain(`# Search: ${query}`);
  expect(result.cacheHit).toBe(expected.cacheHit);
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

    const cached = model.cache.get(this.query);
    const hit = cached !== undefined && model.now <= cached.expiresAt;
    const expected: ExpectedOutcome = hit
      ? {
          ok: true,
          cacheHit: true,
          searxngResult: cached.searxngResult,
          deepseekResult: cached.deepseekResult,
          searxngFallbackNote: false,
          cacheWrite: false,
        }
      : evaluateFresh(model.searxngMode, model.deepseekMode);

    if (!hit) {
      model.expectedCalls.searxng += 1;
      model.expectedCalls.deepseek += 1;
    }

    const metricsBefore = world.metrics.length;
    const result = await settleVirtual(world.svc.search({ query: this.query }), `search(${this.query})`);
    const endNow = Date.now();
    model.now = endNow;

    expect(vi.getTimerCount(), `搜索结束后计时器未清理 query=${this.query}`).toBe(0);
    expect(world.inflight, `搜索结束后仍有挂起请求 query=${this.query}`).toBe(0);
    expect(world.calls).toEqual(model.expectedCalls);

    if (expected.ok) {
      expect(world.metrics.length).toBe(metricsBefore + 1);
      const metrics = world.metrics.at(-1)!;
      expect(metrics.cacheHit, "metrics.cacheHit").toBe(hit);
      if (hit) {
        expect(metrics.upstreamBatches).toBe(0);
        expect(metrics.generalUpstreams).toBeUndefined();
      } else {
        expect(metrics.upstreamBatches).toBe(1);
        const general = metrics.generalUpstreams;
        expect(general).toHaveLength(1);
        expect(general?.[0]?.id).toBe("gateway.upstream:deepseek");
        expect(general?.[0]?.ok).toBe(evalDeepseek(model.deepseekMode).ok);
      }
    } else {
      expect(world.metrics.length).toBe(metricsBefore);
    }

    assertOutcome(result, expected, this.query);

    if (!hit && expected.cacheWrite) {
      model.cache.set(this.query, {
        searxngResult: expected.searxngResult,
        deepseekResult: expected.deepseekResult,
        expiresAt: endNow + CACHE_TTL_MS,
      });
    }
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
    ...(FUZZ_REPLAY_PATH ? { replayPath: FUZZ_REPLAY_PATH } : {}),
  },
);

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SearchService 有状态 fuzz：多上游故障/恢复、缓存 TTL 与降级污染", () => {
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
                  cache: new Map(),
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
