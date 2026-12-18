import fc, { type AsyncCommand } from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import {
  createSearchService,
  type SearchOutcome,
  type SearchService,
} from "../src/search/service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";
import {
  buildDeepseekFaultResponse,
  buildSearxngFaultResponse,
  DEEPSEEK_FAULT_DELAY as DEEPSEEK_DELAY,
  SEARXNG_FAULT_DELAY as SEARXNG_DELAY,
  makeFetchStub,
  type DeepseekFaultMode as DeepseekMode,
  type SearxngFaultMode as SearxngMode,
} from "./helpers/network.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const PROPERTY_ID = "search.connection";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);

const FUZZ = loadFuzzConfig(PROPERTY_ID, ACTIVE);
const fuzzOptions = FUZZ.options;

const SEARXNG_URL = "http://searx.test";
const DEEPSEEK_URL = "http://deepseek.test/v1/tools";
const SEARXNG_TIMEOUT_MS = 20;
const DEEPSEEK_TIMEOUT_MS = 15;
const MAX_CONCURRENT = 2;
const BASE_TIME_MS = 3_000_000;
const JSON_HEADERS = { "Content-Type": "application/json" };

const silentLogger = new Logger("error");
silentLogger.error = () => {};

const domainFilter: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

const SEARXNG_MODES: readonly SearxngMode[] = [
  "ok",
  "empty",
  "http500",
  "timeout",
  "body_hang",
  "network",
  "invalid_json",
  "cancelled",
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
  "cancelled",
];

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
  cancelled: () => ({ ok: false, kind: "timeout" }),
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
  cancelled: () => ({ ok: false, kind: "timeout" }),
  network: () => ({ ok: false, kind: "network" }),
  invalid: () => ({ ok: false, kind: "invalid" }),
};

function evalDeepseek(mode: DeepseekMode): DeepseekEval {
  return DEEPSEEK_EVAL_BY_MODE[mode]();
}

interface ExpectedOutcome {
  ok: boolean;
  code?: string;
  searxngResult: boolean;
  deepseekResult: boolean;
  deepseekFailureKind?: string;
  searxngFallbackNote: boolean;
}

function expectedErrorCode(
  searxngKind: SearxngEval["kind"],
  deepseekKind: DeepseekEval["kind"],
): string {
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

function failedExpectedOutcome(searxng: SearxngEval, deepseek: DeepseekEval): ExpectedOutcome {
  return {
    ok: false,
    code: expectedErrorCode(searxng.kind, deepseek.ok ? undefined : deepseek.kind),
    searxngResult: false,
    deepseekResult: false,
    searxngFallbackNote: false,
  };
}

function successfulExpectedOutcome(
  searxng: SearxngEval,
  deepseek: DeepseekEval,
  upstreamProvided: boolean,
): ExpectedOutcome {
  return {
    ok: true,
    searxngResult: Boolean(searxng.ok && searxng.hasResults),
    deepseekResult: Boolean(deepseek.ok && deepseek.hasResults),
    deepseekFailureKind: deepseek.ok ? undefined : deepseek.kind,
    searxngFallbackNote: !searxng.ok && upstreamProvided,
  };
}

function expectedOutcome(searxngMode: SearxngMode, deepseekMode: DeepseekMode): ExpectedOutcome {
  const searxng = evalSearxng(searxngMode);
  const deepseek = evalDeepseek(deepseekMode);
  const upstreamProvided = Boolean(deepseek.ok && deepseek.hasResults);

  if (!searxng.ok && !upstreamProvided) {
    return failedExpectedOutcome(searxng, deepseek);
  }
  return successfulExpectedOutcome(searxng, deepseek, upstreamProvided);
}

interface ModelRequest {
  id: number;
  query: string;
  status: "queued" | "active" | "done";
  startTime?: number;
  searxngModeAtStart?: SearxngMode;
  deepseekModeAtStart?: DeepseekMode;
  expectedDoneAt?: number;
  expected?: ExpectedOutcome;
}

interface ConnectionModel {
  now: number;
  mode: { searxng: SearxngMode; deepseek: DeepseekMode };
  nextId: number;
  requests: ModelRequest[];
}

interface RealRequestRecord {
  id: number;
  query: string;
  searxngStarted: boolean;
  deepseekStarted: boolean;
  deepseekCount?: number;
  searxngModeAtStart?: SearxngMode;
  deepseekModeAtStart?: DeepseekMode;
  searxngStartedAt?: number;
  deepseekStartedAt?: number;
  searxngSignal?: AbortSignal | null;
  deepseekSignal?: AbortSignal | null;
  searxngBodyCancelled: boolean;
  settled: boolean;
  outcome?: SearchOutcome;
  error?: unknown;
  promise?: Promise<void>;
}

interface ConnectionWorld {
  svc: SearchService;
  state: { searxng: SearxngMode; deepseek: DeepseekMode };
  records: Map<number, RealRequestRecord>;
  calls: { config: number; searxng: number; deepseek: number };
  inflight: number;
}

function activeRequests(model: ConnectionModel): ModelRequest[] {
  return model.requests.filter((request) => request.status === "active");
}

function queuedRequests(model: ConnectionModel): ModelRequest[] {
  return model.requests.filter((request) => request.status === "queued");
}

function startQueued(model: ConnectionModel, time: number): void {
  for (;;) {
    if (activeRequests(model).length >= MAX_CONCURRENT) return;
    const next = model.requests.find((request) => request.status === "queued");
    if (!next) return;
    next.status = "active";
    next.startTime = time;
    next.searxngModeAtStart = model.mode.searxng;
    next.deepseekModeAtStart = model.mode.deepseek;
    const duration = Math.max(
      SEARXNG_DELAY[next.searxngModeAtStart],
      DEEPSEEK_DELAY[next.deepseekModeAtStart],
    );
    next.expectedDoneAt = time + duration;
    next.expected = expectedOutcome(next.searxngModeAtStart, next.deepseekModeAtStart);
  }
}

function simulateUntil(model: ConnectionModel, targetTime: number): void {
  for (;;) {
    const due = activeRequests(model)
      .filter((request) => (request.expectedDoneAt ?? Infinity) <= targetTime)
      .sort(
        (a, b) => (a.expectedDoneAt ?? 0) - (b.expectedDoneAt ?? 0) || a.id - b.id,
      )[0];
    if (!due) break;
    const at = due.expectedDoneAt!;
    due.status = "done";
    startQueued(model, at);
  }
  model.now = targetTime;
}

function assertOutcome(result: SearchOutcome, expected: ExpectedOutcome, query: string): void {
  expect(result.ok, `ok query=${query}`).toBe(expected.ok);
  expect(result.code, `code query=${query}`).toBe(expected.code);
  if (!expected.ok) {
    expect(result.text, `错误文本 query=${query}`).toContain("搜索失败");
    return;
  }
  expect(result.text, `标题 query=${query}`).toContain(`# Search: ${query}`);
  expect(result.text.includes(`SearxngHit:${query}`), `Searxng 结果 query=${query}`).toBe(
    expected.searxngResult,
  );
  expect(result.text.includes(`DeepHit:${query}`), `DeepSeek 结果 query=${query}`).toBe(
    expected.deepseekResult,
  );
  if (!expected.searxngResult && !expected.deepseekResult) {
    expect(result.text, `空结果文案 query=${query}`).toContain("没有找到结果");
  }
  if (expected.deepseekFailureKind) {
    expect(result.text, `DeepSeek 失败说明 query=${query}`).toContain(
      `DeepSeek 上游不可用（${expected.deepseekFailureKind}）`,
    );
  } else {
    expect(result.text).not.toContain("DeepSeek 上游不可用（");
  }
  expect(
    result.text.includes("searxng 未返回结果，以下结果来自通用上游。"),
    `通用上游回落说明 query=${query}`,
  ).toBe(expected.searxngFallbackNote);
}

function assertWorldCounters(model: ConnectionModel, world: ConnectionWorld): ModelRequest[] {
  const active = activeRequests(model);
  const queued = queuedRequests(model);
  expect(active.length, "模型活跃请求数不得超过并发上限").toBeLessThanOrEqual(MAX_CONCURRENT);
  expect(queued.length === 0 || active.length === MAX_CONCURRENT, "有空槽时不应有排队请求").toBe(
    true,
  );
  expect(world.records.size, "真实请求数应与模型一致").toBe(model.requests.length);
  expect(world.calls.config, "配置只应成功加载一次并复用").toBeLessThanOrEqual(1);
  const startedRequests = model.requests.filter((request) => request.status !== "queued");
  expect(world.calls.searxng, "SearXNG 调用数应等于已启动请求数").toBe(startedRequests.length);
  expect(world.calls.deepseek, "DeepSeek 调用数应等于已启动请求数").toBe(startedRequests.length);
  return active;
}

function assertRequestBasics(mreq: ModelRequest, rec: RealRequestRecord): void {
  expect(rec.query).toBe(mreq.query);
  expect(rec.searxngStarted, `SearXNG 启动状态 #${mreq.id}`).toBe(mreq.status !== "queued");
  expect(rec.deepseekStarted, `DeepSeek 启动状态 #${mreq.id}`).toBe(mreq.status !== "queued");
  expect(rec.settled, `请求结束状态 #${mreq.id}`).toBe(mreq.status === "done");
}

function assertStartedRequest(mreq: ModelRequest, rec: RealRequestRecord): void {
  expect(rec.searxngModeAtStart, `SearXNG 启动模式 #${mreq.id}`).toBe(mreq.searxngModeAtStart);
  expect(rec.deepseekModeAtStart, `DeepSeek 启动模式 #${mreq.id}`).toBe(
    mreq.deepseekModeAtStart,
  );
  expect(rec.searxngStartedAt, `SearXNG 启动时刻 #${mreq.id}`).toBe(mreq.startTime);
  expect(rec.deepseekStartedAt, `DeepSeek 启动时刻 #${mreq.id}`).toBe(mreq.startTime);
  expect(rec.deepseekCount, `排队后仍保留请求自己的召回量 #${mreq.id}`).toBe(mreq.id % 2 ? 7 : 10);
}

function assertDoneRequest(mreq: ModelRequest, rec: RealRequestRecord): void {
  expect(rec.error, `请求 #${mreq.id} 不应抛出裸异常`).toBeUndefined();
  expect(rec.outcome, `请求 #${mreq.id} 应有结果`).toBeDefined();
  assertOutcome(rec.outcome!, mreq.expected!, mreq.query);

  const searxngMode = mreq.searxngModeAtStart!;
  const deepseekMode = mreq.deepseekModeAtStart!;
  const searxngShouldAbort = searxngMode === "timeout" || searxngMode === "body_hang";
  const deepseekShouldAbort = deepseekMode === "timeout" || deepseekMode === "body_hang";
  expect(Boolean(rec.searxngSignal?.aborted), `SearXNG 超时信号中止状态 #${mreq.id}`).toBe(
    searxngShouldAbort,
  );
  expect(Boolean(rec.deepseekSignal?.aborted), `DeepSeek 超时信号中止状态 #${mreq.id}`).toBe(
    deepseekShouldAbort,
  );
  expect(
    rec.searxngBodyCancelled,
    `SearXNG HTTP 错误响应体取消状态 #${mreq.id} mode=${searxngMode}`,
  ).toBe(searxngMode === "http500");
}

function assertNotDoneRequest(mreq: ModelRequest, rec: RealRequestRecord): void {
  if (mreq.status === "queued" || mreq.searxngModeAtStart !== "http500") {
    expect(rec.searxngBodyCancelled).toBe(false);
  }
}

function assertIdleTimers(active: ModelRequest[]): void {
  if (active.length === 0) {
    expect(vi.getTimerCount(), "空闲时不得遗留计时器").toBe(0);
  } else {
    expect(vi.getTimerCount(), "活跃请求应持有虚拟超时/延迟计时器").toBeGreaterThan(0);
  }
}

function assertWorldMatchesModel(model: ConnectionModel, world: ConnectionWorld): void {
  const now = Date.now();
  expect(now, "虚拟时钟同步").toBe(model.now);
  const active = assertWorldCounters(model, world);

  for (const mreq of model.requests) {
    const rec = world.records.get(mreq.id);
    expect(rec, `缺少请求记录 #${mreq.id}`).toBeDefined();
    assertRequestBasics(mreq, rec!);
    if (mreq.status !== "queued") {
      assertStartedRequest(mreq, rec!);
    }
    if (mreq.status === "done") {
      assertDoneRequest(mreq, rec!);
    } else {
      assertNotDoneRequest(mreq, rec!);
    }
  }

  assertIdleTimers(active);
}

function parseQueryId(query: string): number {
  const match = /^q(\d+)$/.exec(query);
  if (!match) throw new Error(`无法识别请求 query：${query}`);
  return Number(match[1]);
}

function recordFor(world: ConnectionWorld, query: string): RealRequestRecord {
  const id = parseQueryId(query);
  const rec = world.records.get(id);
  if (!rec || rec.query !== query) {
    throw new Error(`未知或错配的请求：${query}`);
  }
  return rec;
}

function configWorldResponse(world: ConnectionWorld): Response {
  world.calls.config += 1;
  return new Response(
    JSON.stringify({ engines: [{ name: "mock", enabled: true }], categories: ["general"] }),
    { status: 200, headers: JSON_HEADERS },
  );
}

function searxngWorldResponse(
  world: ConnectionWorld,
  url: string,
  signal: AbortSignal | null,
): Response | Promise<Response> {
  world.calls.searxng += 1;
  const query = new URL(url).searchParams.get("q") ?? "";
  const rec = recordFor(world, query);
  if (rec.searxngStarted) throw new Error(`SearXNG 请求重复发起：${query}`);
  const mode = world.state.searxng;
  rec.searxngStarted = true;
  rec.searxngStartedAt = Date.now();
  rec.searxngModeAtStart = mode;
  rec.searxngSignal = signal;
  return buildSearxngFaultResponse(mode, query, signal, {
    onBodyCancel: () => {
      rec.searxngBodyCancelled = true;
    },
  });
}

function deepseekWorldResponse(
  world: ConnectionWorld,
  init: RequestInit,
  signal: AbortSignal | null,
): Response | Promise<Response> {
  world.calls.deepseek += 1;
  const body = JSON.parse(String(init.body ?? "{}")) as { query?: string; count?: number };
  const query = String(body.query ?? "");
  const rec = recordFor(world, query);
  if (rec.deepseekStarted) throw new Error(`DeepSeek 请求重复发起：${query}`);
  const mode = world.state.deepseek;
  rec.deepseekStarted = true;
  rec.deepseekCount = body.count;
  rec.deepseekStartedAt = Date.now();
  rec.deepseekModeAtStart = mode;
  rec.deepseekSignal = signal;
  return buildDeepseekFaultResponse(mode, query, signal);
}

function routeWorldFetch(
  world: ConnectionWorld,
  url: string,
  init: RequestInit,
  signal: AbortSignal | null,
): Response | Promise<Response> {
  if (url.startsWith(`${SEARXNG_URL}/config`)) return configWorldResponse(world);
  if (url.startsWith(`${SEARXNG_URL}/search`)) return searxngWorldResponse(world, url, signal);
  if (url.startsWith(`${DEEPSEEK_URL}/search`)) return deepseekWorldResponse(world, init, signal);
  throw new Error(`意外网络请求：${url}`);
}

function finishWorldFetch<T>(world: ConnectionWorld, promise: Promise<T>): Promise<T> {
  return promise.finally(() => {
    world.inflight -= 1;
  });
}

function createWorld(): ConnectionWorld {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME_MS);

  const world: ConnectionWorld = {
    svc: undefined as unknown as SearchService,
    state: { searxng: "ok", deepseek: "ok" },
    records: new Map(),
    calls: { config: 0, searxng: 0, deepseek: 0 },
    inflight: 0,
  };

  const stub = makeFetchStub((url, init) => {
    const signal = init.signal ?? null;
    world.inflight += 1;
    try {
      return finishWorldFetch(world, Promise.resolve(routeWorldFetch(world, url, init, signal)));
    } catch (err) {
      world.inflight -= 1;
      return Promise.reject(err);
    }
  });
  vi.stubGlobal("fetch", stub.fetch);

  const settings = makeSettings({
    searxng: { url: SEARXNG_URL, timeout_ms: SEARXNG_TIMEOUT_MS },
    search: {
      max_concurrent: MAX_CONCURRENT,
      max_results: 10,
      max_results_cap: 50,
      reverse_image: { enabled: false },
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
  world.svc = createSearchService(deps, domainFilter, silentLogger);
  return world;
}

async function issueRequest(
  model: ConnectionModel,
  world: ConnectionWorld,
): Promise<ModelRequest> {
  const id = model.nextId++;
  const query = `q${id}`;
  const mreq: ModelRequest = { id, query, status: "queued" };
  model.requests.push(mreq);
  startQueued(model, model.now);

  const rec: RealRequestRecord = {
    id,
    query,
    searxngStarted: false,
    deepseekStarted: false,
    searxngBodyCancelled: false,
    settled: false,
  };
  world.records.set(id, rec);
  rec.promise = world.svc.search({ query, numResults: 3, recallLimit: id % 2 ? 7 : undefined }).then(
    (outcome) => {
      rec.settled = true;
      rec.outcome = outcome;
    },
    (error: unknown) => {
      rec.settled = true;
      rec.error = error;
    },
  );

  await vi.advanceTimersByTimeAsync(0);
  assertWorldMatchesModel(model, world);
  return mreq;
}

async function advanceWorld(
  model: ConnectionModel,
  world: ConnectionWorld,
  ms: number,
): Promise<void> {
  simulateUntil(model, model.now + ms);
  await vi.advanceTimersByTimeAsync(ms);
  assertWorldMatchesModel(model, world);
}

class SetSearxngCommand implements AsyncCommand<ConnectionModel, ConnectionWorld> {
  constructor(private readonly mode: SearxngMode) {}
  check(): boolean {
    return true;
  }
  async run(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
    model.mode.searxng = this.mode;
    world.state.searxng = this.mode;
    assertWorldMatchesModel(model, world);
  }
  toString(): string {
    return `setSearxng(${this.mode})`;
  }
}

class SetDeepseekCommand implements AsyncCommand<ConnectionModel, ConnectionWorld> {
  constructor(private readonly mode: DeepseekMode) {}
  check(): boolean {
    return true;
  }
  async run(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
    model.mode.deepseek = this.mode;
    world.state.deepseek = this.mode;
    assertWorldMatchesModel(model, world);
  }
  toString(): string {
    return `setDeepseek(${this.mode})`;
  }
}

class IssueCommand implements AsyncCommand<ConnectionModel, ConnectionWorld> {
  check(): boolean {
    return true;
  }
  async run(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
    await issueRequest(model, world);
  }
  toString(): string {
    return "issue()";
  }
}

class AdvanceCommand implements AsyncCommand<ConnectionModel, ConnectionWorld> {
  constructor(private readonly ms: number) {}
  check(): boolean {
    return true;
  }
  async run(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
    await advanceWorld(model, world, this.ms);
  }
  toString(): string {
    return `advance(${this.ms}ms)`;
  }
}

const setSearxngArb = fc
  .constantFrom<SearxngMode>(...SEARXNG_MODES)
  .map((mode) => new SetSearxngCommand(mode));
const setDeepseekArb = fc
  .constantFrom<DeepseekMode>(...DEEPSEEK_MODES)
  .map((mode) => new SetDeepseekCommand(mode));
const issueArb = fc.constant(null).map(() => new IssueCommand());
const advanceArb = fc
  .oneof(
    fc.constantFrom(0, 1, 2, 3, 4, 5, 6, 8, 10, 14, 15, 19, 20, 21, 25, 35, 40),
    fc.integer({ min: 0, max: 40 }),
  )
  .map((ms) => new AdvanceCommand(ms));

const commandsArb = fc.commands(
  [
    issueArb,
    issueArb,
    issueArb,
    issueArb,
    issueArb,
    advanceArb,
    advanceArb,
    advanceArb,
    setSearxngArb,
    setDeepseekArb,
  ],
  {
    maxCommands: 18,
    size: "max",
    ...(FUZZ.replayPath ? { replayPath: FUZZ.replayPath } : {}),
  },
);

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SearchService 连接稳定性 fuzz：并发槽、故障序列、取消/超时、恢复与定时器清理", () => {
  it.skipIf(!ACTIVE)(
    "search.connection",
    { timeout: 30_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          const world = createWorld();
          let modelRef: ConnectionModel | undefined;
          try {
            await fc.asyncModelRun(
              () => {
                const model: ConnectionModel = {
                  now: Date.now(),
                  mode: { searxng: "ok", deepseek: "ok" },
                  nextId: 1,
                  requests: [],
                };
                modelRef = model;
                return { model, real: world };
              },
              commands,
            );

            const model = modelRef!;
            // 随机序列可能停在活跃/排队状态：在虚拟时钟内把遗留请求排空。
            if (model.requests.some((request) => request.status !== "done")) {
              await advanceWorld(model, world, 5_000);
            }
            assertWorldMatchesModel(model, world);
            expect(
              model.requests.every((request) => request.status === "done"),
              "结束时不应遗留请求",
            ).toBe(true);

            // 恢复探测：所有挂起、断流、超时、取消与排队序列结束后，两个并发槽都应重新可用。
            model.mode.searxng = "ok";
            model.mode.deepseek = "ok";
            world.state.searxng = "ok";
            world.state.deepseek = "ok";
            assertWorldMatchesModel(model, world);
            for (let i = 0; i < MAX_CONCURRENT; i += 1) {
              await issueRequest(model, world);
            }
            const probes = model.requests.slice(-MAX_CONCURRENT);
            expect(
              probes.every((request) => request.status === "active"),
              "恢复探测应占满全部并发槽位",
            ).toBe(true);
            await advanceWorld(
              model,
              world,
              Math.max(SEARXNG_DELAY.ok, DEEPSEEK_DELAY.ok) + 1,
            );
            expect(
              probes.every((request) => request.status === "done" && request.expected?.ok === true),
              "恢复探测应全部成功",
            ).toBe(true);
            assertWorldMatchesModel(model, world);
            expect(vi.getTimerCount(), "序列结束时不得遗留计时器").toBe(0);
            expect(world.calls.searxng, "序列结束时不得有额外 SearXNG 调用").toBe(
              model.requests.length,
            );
            expect(world.calls.deepseek, "序列结束时不得有额外 DeepSeek 调用").toBe(
              model.requests.length,
            );
            expect(world.inflight, "序列结束时不得遗留网络句柄").toBe(0);
            await Promise.all([...world.records.values()].map((record) => record.promise));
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
