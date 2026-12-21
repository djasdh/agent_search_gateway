import fc, { type AsyncCommand } from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchMetrics, SearchOutcome } from "../src/search/service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";
import {
  TARGET_MAX_CONCURRENT,
  TARGET_NAMED_SOURCE_ID,
  TARGET_REQUEST_TIMEOUT_MS,
  TARGET_SOURCE_ID,
  calledSourceMetrics,
  createTargetWorld,
  type FaultKind,
  type FaultScript,
  type TargetWorld,
} from "./helpers/stateless-search.js";

const PROPERTY_ID = "search.connection";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);
const FUZZ = loadFuzzConfig(PROPERTY_ID, ACTIVE);
const fuzzOptions = FUZZ.options;

const BASE_TIME_MS = 3_000_000;
const DRAIN_MS = 12_000;
const RECOVERY_ADVANCE_MS = 10;
const RATE_LIMIT_WAIT_MS = 30_000;

type Selection = typeof TARGET_SOURCE_ID | typeof TARGET_NAMED_SOURCE_ID;

const MODES: readonly FaultKind[] = [
  "ok",
  "empty",
  "http_429",
  "http_401",
  "http_500",
  "connect_refused",
  "headers_hang",
  "body_hang",
  "body_chunks",
  "body_truncated",
  "body_corrupt",
  "stream_break",
  "gated_ok",
];

interface ExpectedSpec {
  ok: boolean;
  code?: string;
  hit: boolean;
  status: "success" | "empty" | "failed" | "timeout" | "cancelled" | "skipped";
  retry30?: boolean;
  notQuota?: boolean;
}

const EXPECTED_BY_MODE: Record<FaultKind, ExpectedSpec> = {
  ok: { ok: true, hit: true, status: "success" },
  empty: { ok: true, hit: false, status: "empty" },
  http_429: {
    ok: false,
    code: ErrorCodes.SEARCH_UPSTREAM,
    hit: false,
    status: "failed",
    retry30: true,
    notQuota: true,
  },
  http_401: {
    ok: false,
    code: ErrorCodes.SEARCH_AUTH_REQUIRED,
    hit: false,
    status: "failed",
  },
  http_500: { ok: false, code: ErrorCodes.SEARCH_UPSTREAM, hit: false, status: "failed" },
  connect_refused: { ok: false, code: ErrorCodes.SEARCH_UPSTREAM, hit: false, status: "failed" },
  headers_hang: { ok: false, code: ErrorCodes.SEARCH_TIMEOUT, hit: false, status: "timeout" },
  body_hang: { ok: false, code: ErrorCodes.SEARCH_TIMEOUT, hit: false, status: "timeout" },
  body_chunks: { ok: true, hit: true, status: "success" },
  body_truncated: { ok: false, code: ErrorCodes.SEARCH_UPSTREAM, hit: false, status: "failed" },
  body_corrupt: { ok: false, code: ErrorCodes.SEARCH_UPSTREAM, hit: false, status: "failed" },
  body_oversize: { ok: false, code: ErrorCodes.SEARCH_UPSTREAM, hit: false, status: "failed" },
  stream_break: { ok: false, code: ErrorCodes.SEARCH_UPSTREAM, hit: false, status: "failed" },
  late_return: { ok: false, code: ErrorCodes.SEARCH_TIMEOUT, hit: false, status: "timeout" },
  gated_ok: { ok: true, hit: true, status: "success" },
};

const DURATION_BY_MODE: Record<FaultKind, number> = {
  ok: 0,
  empty: 0,
  http_429: 0,
  http_401: 0,
  http_500: 0,
  connect_refused: 0,
  headers_hang: TARGET_REQUEST_TIMEOUT_MS,
  body_hang: TARGET_REQUEST_TIMEOUT_MS,
  body_chunks: 0,
  body_truncated: 0,
  body_corrupt: 0,
  body_oversize: 0,
  stream_break: 1,
  late_return: TARGET_REQUEST_TIMEOUT_MS,
  gated_ok: TARGET_REQUEST_TIMEOUT_MS,
};

const TIMEOUT_SPEC: ExpectedSpec = EXPECTED_BY_MODE.headers_hang;
const CANCELLED_SPEC: ExpectedSpec = { ok: false, hit: false, status: "cancelled" };
const SKIPPED_SPEC: ExpectedSpec = {
  ok: false,
  code: ErrorCodes.SEARCH_UPSTREAM,
  hit: false,
  status: "skipped",
};

interface ModelRequest {
  id: number;
  query: string;
  selection: Selection;
  status: "queued" | "active" | "done";
  started: boolean;
  startTime?: number;
  deadlineAt: number;
  modeAtStart?: FaultKind;
  expectedDoneAt?: number;
  expected?: ExpectedSpec;
  canceled?: boolean;
}

interface ConnectionModel {
  now: number;
  mode: FaultKind;
  nextId: number;
  cooldownUntil: number;
  requests: ModelRequest[];
}

interface RealRequestRecord {
  id: number;
  query: string;
  selection: Selection;
  controller: AbortController;
  settled: boolean;
  outcome?: SearchOutcome;
  error?: unknown;
  promise?: Promise<void>;
}

interface ConnectionWorld {
  target: TargetWorld;
  requests: Map<number, RealRequestRecord>;
}

function resetClock(): void {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME_MS);
}

function scriptForMode(mode: FaultKind): FaultScript {
  if (mode === "http_429") return { kind: mode, retryAfterSeconds: 30 };
  return { kind: mode };
}

function activeRequests(model: ConnectionModel): ModelRequest[] {
  return model.requests.filter((request) => request.status === "active");
}

function queuedRequests(model: ConnectionModel): ModelRequest[] {
  return model.requests.filter((request) => request.status === "queued");
}

function expectedForMode(mode: FaultKind): ExpectedSpec {
  return mode === "gated_ok" ? EXPECTED_BY_MODE.ok : EXPECTED_BY_MODE[mode];
}

function beginModelRequest(request: ModelRequest, model: ConnectionModel, at: number): void {
  // 冷却期内的请求在真正出站前被跳过：不占上游、不消耗并发槽位，立即终态。
  if (at < model.cooldownUntil) {
    request.status = "done";
    request.expected = SKIPPED_SPEC;
    return;
  }
  request.status = "active";
  request.started = true;
  request.startTime = at;
  request.modeAtStart = model.mode;
  const duration = DURATION_BY_MODE[model.mode];
  request.expectedDoneAt = Math.min(at + duration, request.deadlineAt);
}

function finishQueuedTimeout(request: ModelRequest): void {
  request.status = "done";
  request.expected = TIMEOUT_SPEC;
}

function startQueued(model: ConnectionModel, at: number): void {
  for (;;) {
    if (activeRequests(model).length >= TARGET_MAX_CONCURRENT) return;
    const next = model.requests.find((request) => request.status === "queued");
    if (!next) return;
    if (next.deadlineAt <= at) {
      finishQueuedTimeout(next);
      continue;
    }
    beginModelRequest(next, model, at);
  }
}

function dueRequest(model: ConnectionModel, target: number): ModelRequest | undefined {
  return activeRequests(model)
    .filter((request) => (request.expectedDoneAt ?? Infinity) <= target)
    .sort((a, b) => (a.expectedDoneAt ?? 0) - (b.expectedDoneAt ?? 0) || a.id - b.id)[0];
}

function expectedForCompletion(request: ModelRequest): ExpectedSpec {
  if ((request.expectedDoneAt ?? Infinity) >= request.deadlineAt) return TIMEOUT_SPEC;
  return EXPECTED_BY_MODE[request.modeAtStart!];
}

function finishDue(model: ConnectionModel, request: ModelRequest, at: number): void {
  request.status = "done";
  if (!request.canceled) {
    const expected = expectedForCompletion(request);
    request.expected = expected;
    if (expected === EXPECTED_BY_MODE.http_429) {
      model.cooldownUntil = Math.max(model.cooldownUntil, at + RATE_LIMIT_WAIT_MS);
    }
  }
  startQueued(model, at);
}

function simulateUntil(model: ConnectionModel, target: number): void {
  for (;;) {
    const due = dueRequest(model, target);
    if (!due) break;
    finishDue(model, due, due.expectedDoneAt!);
  }
  model.now = target;
}

function parseQueryId(query: string): number {
  const match = /^q(\d+)$/.exec(query);
  if (!match) throw new Error(`无法识别请求 query：${query}`);
  return Number(match[1]);
}

function recordFor(world: ConnectionWorld, query: string): RealRequestRecord {
  const id = parseQueryId(query);
  const rec = world.requests.get(id);
  if (!rec || rec.query !== query) throw new Error(`未知或错配请求：${query}`);
  return rec;
}

async function issueRequest(
  model: ConnectionModel,
  world: ConnectionWorld,
  selection: Selection = model.nextId % 2 ? TARGET_SOURCE_ID : TARGET_NAMED_SOURCE_ID,
): Promise<ModelRequest> {
  const id = model.nextId++;
  const query = `q${id}`;
  const request: ModelRequest = {
    id,
    query,
    selection,
    status: "queued",
    started: false,
    deadlineAt: model.now + TARGET_REQUEST_TIMEOUT_MS,
  };
  model.requests.push(request);
  if (activeRequests(model).length < TARGET_MAX_CONCURRENT) {
    beginModelRequest(request, model, model.now);
  }
  const controller = new AbortController();
  const record: RealRequestRecord = {
    id,
    query,
    selection,
    controller,
    settled: false,
  };
  world.requests.set(id, record);
  record.promise = world.target.svc
    .search({ query, engines: selection, signal: controller.signal })
    .then(
      (outcome) => {
        record.settled = true;
        record.outcome = outcome;
      },
      (error: unknown) => {
        record.error = error;
        record.settled = true;
      },
    );
  await vi.advanceTimersByTimeAsync(0);
  simulateUntil(model, model.now);
  assertWorldMatchesModel(model, world);
  return request;
}

async function advanceWorld(model: ConnectionModel, world: ConnectionWorld, ms: number): Promise<void> {
  simulateUntil(model, model.now + ms);
  await vi.advanceTimersByTimeAsync(ms);
  assertWorldMatchesModel(model, world);
}

function assertOutcomeMatches(outcome: SearchOutcome, request: ModelRequest): void {
  const expected = request.expected!;
  const tag = `query=${request.query} mode=${request.modeAtStart}`;
  expect(outcome.ok, tag).toBe(expected.ok);
  if (request.canceled) {
    expect(outcome.text.includes(`WebHit:${request.query}`), tag).toBe(false);
    return;
  }
  expect(outcome.code, tag).toBe(expected.code);
  if (expected.ok) {
    expect(outcome.text.includes(`WebHit:${request.query}`), tag).toBe(expected.hit);
    return;
  }
  expect(outcome.text, tag).toContain(`[${expected.code}]`);
  if (expected.status === "skipped") expect(outcome.text, tag).toContain("已跳过");
  if (expected.retry30) expect(outcome.text, tag).toMatch(/30\s*(?:秒|s)/);
  if (expected.notQuota) expect(outcome.text, tag).not.toContain("额度");
}

function metricsForRequest(world: ConnectionWorld, query: string): SearchMetrics[] {
  return world.target.metrics.filter((metrics) => metrics.query === query);
}

function assertRequestMetrics(request: ModelRequest, world: ConnectionWorld): void {
  const entries = metricsForRequest(world, request.query);
  if (request.status !== "done") {
    expect(entries, `未终态请求不得提前计量 #${request.id}`).toHaveLength(0);
    return;
  }
  expect(entries, `终态唯一 #${request.id}`).toHaveLength(1);
  const called = calledSourceMetrics(entries[0]!);
  if (!request.started) {
    expect(called.length, `未出站请求不计源调用 #${request.id}`).toBe(0);
    if (request.expected?.status === "skipped") {
      expect(
        entries[0]!.sourceMetrics?.find((item) => item.skipReason === "rate_limited"),
        `限流跳过计量 #${request.id}`,
      ).toMatchObject({ called: false, status: "skipped", skipReason: "rate_limited" });
      expect(entries[0]!.errorCode, `限流跳过公开码 #${request.id}`).toBe(
        ErrorCodes.SEARCH_UPSTREAM,
      );
      expect(entries[0]!.incomplete, `限流跳过标记不完整 #${request.id}`).toBe(true);
    }
    return;
  }
  expect(called, `源终态唯一 #${request.id}`).toHaveLength(1);
  expect(called[0]!.status, `源终态 #${request.id}`).toBe(request.expected!.status);
}

function assertUpstreamCall(request: ModelRequest, world: ConnectionWorld): void {
  const calls = world.target.upstream.callsFor(request.query);
  if (!request.started) {
    expect(calls, `未启动请求不得出站 #${request.id}`).toHaveLength(0);
    return;
  }
  expect(calls, `每源每次只出站一次 #${request.id}`).toHaveLength(1);
  const call = calls[0]!;
  expect(call.url.startsWith("http://searx.web.test/search")).toBe(true);
  expect(call.engines).toBe(request.selection === TARGET_NAMED_SOURCE_ID ? "google" : null);
  expect(call.startedAt, `出站时刻 #${request.id}`).toBe(request.startTime);
}

function assertRequestCompleted(request: ModelRequest, world: ConnectionWorld): void {
  const record = world.requests.get(request.id)!;
  expect(record.error, `不得抛出裸异常 #${request.id}`).toBeUndefined();
  expect(record.settled, `终态已落定 #${request.id}`).toBe(true);
  assertOutcomeMatches(record.outcome!, request);
  expect(world.target.upstream.callsFor(request.query), `终态后不得重发 #${request.id}`).toHaveLength(
    request.started ? 1 : 0,
  );
}

function assertRequestState(request: ModelRequest, model: ConnectionModel, world: ConnectionWorld): void {
  const record = world.requests.get(request.id)!;
  assertUpstreamCall(request, world);
  assertRequestMetrics(request, world);
  if (request.status === "done") {
    assertRequestCompleted(request, world);
    return;
  }
  expect(record.settled, `未终态请求不应已落定 #${request.id}`).toBe(false);
}

function assertConcurrencyCounters(model: ConnectionModel, world: ConnectionWorld): void {
  const active = activeRequests(model);
  const queued = queuedRequests(model);
  expect(active.length, "活跃请求不得超过并发上限").toBeLessThanOrEqual(TARGET_MAX_CONCURRENT);
  expect(queued.length === 0 || active.length === TARGET_MAX_CONCURRENT, "有空槽不应排队").toBe(
    true,
  );
  expect(world.requests.size, "真实请求数应等于模型").toBe(model.requests.length);
  const started = model.requests.filter((request) => request.started);
  expect(world.target.upstream.calls.length, "上游调用数应等于已启动请求数").toBe(started.length);
  expect(vi.getTimerCount() === 0, "空闲时不得遗留计时器").toBe(
    active.length === 0 && queued.length === 0,
  );
}

function assertWorldMatchesModel(model: ConnectionModel, world: ConnectionWorld): void {
  expect(Date.now(), "虚拟时钟同步").toBe(model.now);
  assertConcurrencyCounters(model, world);
  for (const request of model.requests) assertRequestState(request, model, world);
}

function chooseActive(model: ConnectionModel): ModelRequest | undefined {
  return activeRequests(model).sort((a, b) => a.id - b.id)[0];
}

async function cancelRequest(request: ModelRequest, model: ConnectionModel, world: ConnectionWorld): Promise<void> {
  const record = world.requests.get(request.id)!;
  request.expected = CANCELLED_SPEC;
  request.canceled = true;
  record.controller.abort();
  await vi.advanceTimersByTimeAsync(0);
  request.status = "done";
  startQueued(model, model.now);
  await vi.advanceTimersByTimeAsync(0);
  simulateUntil(model, model.now);
  assertWorldMatchesModel(model, world);
}

class SetModeCommand implements AsyncCommand<ConnectionModel, ConnectionWorld> {
  constructor(private readonly mode: FaultKind) {}
  check(): boolean {
    return true;
  }
  async run(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
    model.mode = this.mode;
    world.target.upstream.setDefaultScript(scriptForMode(this.mode));
    assertWorldMatchesModel(model, world);
  }
  toString(): string {
    return `setMode(${this.mode})`;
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
    return "start()";
  }
}

class StartPairCommand implements AsyncCommand<ConnectionModel, ConnectionWorld> {
  check(): boolean {
    return true;
  }
  async run(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
    await issueRequest(model, world);
    await issueRequest(model, world);
  }
  toString(): string {
    return "startConcurrent()";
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

class CancelCommand implements AsyncCommand<ConnectionModel, ConnectionWorld> {
  check(): boolean {
    return true;
  }
  async run(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
    const target = chooseActive(model);
    if (!target) {
      assertWorldMatchesModel(model, world);
      return;
    }
    await cancelRequest(target, model, world);
  }
  toString(): string {
    return "cancel()";
  }
}

class ReleaseCommand implements AsyncCommand<ConnectionModel, ConnectionWorld> {
  check(): boolean {
    return true;
  }
  async run(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
    const waiting = activeRequests(model)
      .filter((request) => request.modeAtStart === "gated_ok")
      .sort((a, b) => a.id - b.id)[0];
    if (!waiting) {
      expect(world.target.upstream.releaseNext(), "模型无等待放行请求时不应有门控").toBe(false);
      assertWorldMatchesModel(model, world);
      return;
    }
    expect(world.target.upstream.releaseNext(), "应释放对应门控").toBe(true);
    waiting.status = "done";
    waiting.expected = EXPECTED_BY_MODE.ok;
    startQueued(model, model.now);
    await vi.advanceTimersByTimeAsync(0);
    simulateUntil(model, model.now);
    assertWorldMatchesModel(model, world);
  }
  toString(): string {
    return "release()";
  }
}

class CloseCommand implements AsyncCommand<ConnectionModel, ConnectionWorld> {
  check(): boolean {
    return true;
  }
  async run(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
    const pending = model.requests.filter((request) => request.status !== "done");
    for (const request of pending) {
      const record = world.requests.get(request.id)!;
      record.controller.abort();
    }
    await vi.advanceTimersByTimeAsync(0);
    for (const request of pending) {
      request.status = "done";
      request.canceled = true;
      request.expected = CANCELLED_SPEC;
    }
    simulateUntil(model, model.now);
    await vi.advanceTimersByTimeAsync(0);
    assertWorldMatchesModel(model, world);
  }
  toString(): string {
    return "close()";
  }
}

const setModeArb = fc.constantFrom<FaultKind>(...MODES).map((mode) => new SetModeCommand(mode));
const issueArb = fc.constant(null).map(() => new IssueCommand());
const startPairArb = fc.constant(null).map(() => new StartPairCommand());
const advanceArb = fc
  .oneof(
    fc.constantFrom(0, 1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 50, 100, 999, 1000, 1001),
    fc.integer({ min: 0, max: 1200 }),
  )
  .map((ms) => new AdvanceCommand(ms));
const cancelArb = fc.constant(null).map(() => new CancelCommand());
const releaseArb = fc.constant(null).map(() => new ReleaseCommand());
const closeArb = fc.constant(null).map(() => new CloseCommand());

const commandsArb = fc.commands(
  [
    issueArb,
    issueArb,
    issueArb,
    startPairArb,
    advanceArb,
    advanceArb,
    advanceArb,
    cancelArb,
    releaseArb,
    setModeArb,
    setModeArb,
    closeArb,
  ],
  {
    maxCommands: 20,
    size: "max",
    ...(FUZZ.replayPath ? { replayPath: FUZZ.replayPath } : {}),
  },
);

async function drainAndRecover(model: ConnectionModel, world: ConnectionWorld): Promise<void> {
  model.mode = "ok";
  world.target.upstream.setDefaultScript(scriptForMode("ok"));
  if (model.requests.some((request) => request.status !== "done")) {
    await advanceWorld(model, world, DRAIN_MS);
  }
  expect(model.requests.every((request) => request.status === "done"), "收尾后无未终态请求").toBe(
    true,
  );
  if (model.cooldownUntil > model.now) {
    const callsBefore = world.target.upstream.calls.length;
    const cooling = await issueRequest(model, world, TARGET_SOURCE_ID);
    expect(cooling.started, "冷却期探测不得出站").toBe(false);
    expect(cooling.expected?.status, "冷却期探测应被限流跳过").toBe("skipped");
    expect(world.target.upstream.calls.length, "冷却期探测不产生上游调用").toBe(callsBefore);
    await advanceWorld(model, world, model.cooldownUntil - model.now);
    expect(world.target.upstream.calls.length, "等待冷却到期不得出站").toBe(callsBefore);
  }
  const callsBeforeRecovery = world.target.upstream.calls.length;
  await issueRequest(model, world, TARGET_SOURCE_ID);
  await issueRequest(model, world, TARGET_NAMED_SOURCE_ID);
  expect(world.target.upstream.calls.length, "冷却到期后恢复探测均实际出站").toBe(
    callsBeforeRecovery + 2,
  );
  await advanceWorld(model, world, RECOVERY_ADVANCE_MS);
  const probes = model.requests.slice(-TARGET_MAX_CONCURRENT);
  expect(probes.every((request) => request.expected?.ok === true), "恢复探测应全部成功").toBe(true);
  assertWorldMatchesModel(model, world);
  expect(vi.getTimerCount(), "序列结束时不得遗留计时器").toBe(0);
  expect(world.target.upstream.inflight, "序列结束时不得遗留 fetch").toBe(0);
  expect(world.target.upstream.pendingGateCount(), "序列结束时不得遗留门控").toBe(0);
  await Promise.all([...world.requests.values()].map((record) => record.promise));
}

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("无状态搜索连接 fuzz：并发槽、混沌注入、取消/放行、终态唯一与恢复", () => {
  it.skipIf(!ACTIVE)(
    "search.connection",
    { timeout: 30_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          resetClock();
          const target = createTargetWorld();
          const world: ConnectionWorld = { target, requests: new Map() };
          let modelRef: ConnectionModel | undefined;
          try {
            await fc.asyncModelRun(
              () => {
                const model: ConnectionModel = {
                  now: Date.now(),
                  mode: "ok",
                  nextId: 1,
                  cooldownUntil: 0,
                  requests: [],
                };
                modelRef = model;
                target.upstream.setDefaultScript(scriptForMode(model.mode));
                return { model, real: world };
              },
              commands,
            );
            const model = modelRef!;
            await drainAndRecover(model, world);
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
