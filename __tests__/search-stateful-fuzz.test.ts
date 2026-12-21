import fc, { type AsyncCommand } from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchMetrics, SearchOutcome } from "../src/search/service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";
import {
  TARGET_NAMED_SOURCE_ID,
  TARGET_REQUEST_TIMEOUT_MS,
  TARGET_SOURCE_ID,
  calledSourceMetrics,
  createTargetWorld,
  type FaultKind,
  type FaultScript,
  type TargetWorld,
} from "./helpers/stateless-search.js";

const PROPERTY_ID = "search.stateful";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);
const FUZZ = loadFuzzConfig(PROPERTY_ID, ACTIVE);
const fuzzOptions = FUZZ.options;

const BASE_TIME_MS = 1_000_000;
const FAST_SETTLE_MS = 10;
const LATE_DELAY_MS = 1100;
const LATE_DRAIN_MS = 100;
const MAX_LATE_SETTLE_MS = TARGET_REQUEST_TIMEOUT_MS + LATE_DELAY_MS;

type Selection = typeof TARGET_SOURCE_ID | typeof TARGET_NAMED_SOURCE_ID;
type Query = "alpha" | "beta";

const SELECTIONS: readonly Selection[] = [TARGET_SOURCE_ID, TARGET_NAMED_SOURCE_ID];
const QUERIES: readonly Query[] = ["alpha", "beta"];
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
  "late_return",
];

interface ExpectedSpec {
  ok: boolean;
  code?: string;
  hit: boolean;
  status: "success" | "empty" | "failed" | "timeout" | "skipped";
  retry30?: boolean;
  notQuota?: boolean;
}

const RATE_LIMIT_WAIT_MS = 30_000;

const SKIPPED_SPEC: ExpectedSpec = {
  ok: false,
  code: ErrorCodes.SEARCH_UPSTREAM,
  hit: false,
  status: "skipped",
};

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

function scriptForMode(mode: FaultKind): FaultScript {
  if (mode === "late_return") return { kind: mode, lateDelayMs: LATE_DELAY_MS };
  if (mode === "http_429") return { kind: mode, retryAfterSeconds: 30 };
  return { kind: mode };
}

function resetVirtualClock(): void {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME_MS);
}

interface SearchModel {
  now: number;
  mode: FaultKind;
  searches: number;
  outbound: number;
  cooldownUntil: number;
}

interface SearchWorld {
  target: TargetWorld;
  searches: number;
}

function advanceForMode(mode: FaultKind): number {
  if (mode === "late_return") return LATE_DELAY_MS;
  if (mode === "headers_hang" || mode === "body_hang") return TARGET_REQUEST_TIMEOUT_MS;
  return FAST_SETTLE_MS;
}

async function settleSearch(
  world: TargetWorld,
  query: string,
  selection: Selection,
  mode: FaultKind,
): Promise<SearchOutcome> {
  let settled = false;
  let outcome: SearchOutcome | undefined;
  const pending = world.svc
    .search({ query, engines: selection })
    .then((result) => {
      settled = true;
      outcome = result;
    });
  await vi.advanceTimersByTimeAsync(advanceForMode(mode));
  if (!settled) await vi.advanceTimersByTimeAsync(MAX_LATE_SETTLE_MS);
  await pending;
  if (mode === "late_return") await vi.advanceTimersByTimeAsync(LATE_DRAIN_MS);
  expect(settled, `搜索应结束 query=${query} mode=${mode}`).toBe(true);
  return outcome!;
}

function assertOutcome(outcome: SearchOutcome, expected: ExpectedSpec, query: string, mode: FaultKind): void {
  const tag = `query=${query} mode=${mode}`;
  expect(outcome.ok, tag).toBe(expected.ok);
  expect(outcome.code, tag).toBe(expected.code);
  if (!expected.ok) {
    expect(outcome.text, tag).toContain(`[${expected.code}]`);
  }
  if (expected.ok) {
    expect(outcome.text.includes(`WebHit:${query}`), tag).toBe(expected.hit);
    return;
  }
  if (expected.status === "skipped") expect(outcome.text, tag).toContain("已跳过");
  if (expected.retry30) expect(outcome.text, tag).toMatch(/30\s*(?:秒|s)/);
  if (expected.notQuota) expect(outcome.text, tag).not.toContain("额度");
}

function assertMetrics(
  before: number,
  world: TargetWorld,
  expected: ExpectedSpec,
  label: string,
): void {
  expect(world.metrics.length, `${label}: 每次请求只产生一条终态观测`).toBe(before + 1);
  const metrics = world.metrics.at(-1)!;
  const called = calledSourceMetrics(metrics);
  if (expected.status === "skipped") {
    expect(called, `${label}: 跳过不出站`).toHaveLength(0);
    expect(metrics.sourceMetrics?.find((item) => item.skipReason === "rate_limited"), label).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "rate_limited",
    });
    assertMetricsOutcome(metrics, expected, label);
    return;
  }
  expect(called, `${label}: 源终态唯一`).toHaveLength(1);
  expect(called[0]!.status, label).toBe(expected.status);
  expect(metrics.sourceMetrics?.filter((item) => item.called), label).toHaveLength(1);
  assertMetricsOutcome(metrics, expected, label);
}

function assertMetricsOutcome(metrics: SearchMetrics, expected: ExpectedSpec, label: string): void {
  if (expected.ok) {
    expect(metrics.errorCode, label).toBeUndefined();
    expect(metrics.incomplete, label).toBe(false);
    return;
  }
  expect(metrics.errorCode, label).toBe(expected.code);
  expect(metrics.incomplete, label).toBe(true);
}

function assertNoLeftovers(world: TargetWorld, label: string): void {
  expect(vi.getTimerCount(), `${label}: 无遗留计时器`).toBe(0);
  expect(world.upstream.inflight, `${label}: 无遗留 fetch`).toBe(0);
  expect(world.upstream.pendingGateCount(), `${label}: 无遗留门控`).toBe(0);
}

async function recoverAfterSequence(model: SearchModel, world: SearchWorld): Promise<void> {
  const target = world.target;
  target.upstream.setDefaultScript(scriptForMode("ok"));
  if (model.cooldownUntil > model.now) {
    const callsBefore = target.upstream.calls.length;
    const metricsBefore = target.metrics.length;
    const skipped = await settleSearch(target, "cooling", TARGET_SOURCE_ID, "ok");
    model.now = Date.now();
    world.searches += 1;
    model.searches += 1;
    expect(target.upstream.calls.length, "冷却期探测不得出站").toBe(callsBefore);
    assertOutcome(skipped, SKIPPED_SPEC, "cooling", "ok");
    assertMetrics(metricsBefore, target, SKIPPED_SPEC, "cooldown-probe");
    assertNoLeftovers(target, "cooldown-probe");
    const remaining = model.cooldownUntil - model.now;
    if (remaining > 0) {
      const callsBeforeWait = target.upstream.calls.length;
      const metricsBeforeWait = target.metrics.length;
      await vi.advanceTimersByTimeAsync(remaining);
      model.now = Date.now();
      expect(model.now, "冷却到期虚拟时钟同步").toBeGreaterThanOrEqual(model.cooldownUntil);
      expect(target.upstream.calls.length, "等待冷却到期不得出站").toBe(callsBeforeWait);
      expect(target.metrics.length, "等待冷却不得产生观测").toBe(metricsBeforeWait);
      assertNoLeftovers(target, "cooldown-expiry");
    }
  }
  const callsBefore = target.upstream.calls.length;
  const metricsBefore = target.metrics.length;
  const outcome = await settleSearch(target, "recover", TARGET_SOURCE_ID, "ok");
  model.now = Date.now();
  world.searches += 1;
  model.searches += 1;
  expect(target.upstream.calls.length, "恢复探测实际出站").toBe(callsBefore + 1);
  assertOutcome(outcome, EXPECTED_BY_MODE.ok, "recover", "ok");
  assertMetrics(metricsBefore, target, EXPECTED_BY_MODE.ok, "recovery");
  assertNoLeftovers(target, "recovery");
}

class SetModeCommand implements AsyncCommand<SearchModel, SearchWorld> {
  constructor(private readonly mode: FaultKind) {}
  check(): boolean {
    return true;
  }
  async run(model: SearchModel, world: SearchWorld): Promise<void> {
    model.mode = this.mode;
    world.target.upstream.setDefaultScript(scriptForMode(this.mode));
    expect(world.target.upstream.calls.length, "切换模式不触发出站").toBe(model.outbound);
  }
  toString(): string {
    return `setMode(${this.mode})`;
  }
}

class SearchCommand implements AsyncCommand<SearchModel, SearchWorld> {
  constructor(private readonly query: Query, private readonly selection: Selection) {}
  check(): boolean {
    return true;
  }
  async run(model: SearchModel, world: SearchWorld): Promise<void> {
    expect(Date.now(), "搜索前虚拟时钟同步").toBe(model.now);
    const blocked = model.now < model.cooldownUntil;
    const expected = blocked ? SKIPPED_SPEC : EXPECTED_BY_MODE[model.mode];
    const metricsBefore = world.target.metrics.length;
    const callsBefore = world.target.upstream.calls.length;
    const outcome = await settleSearch(
      world.target,
      this.query,
      this.selection,
      blocked ? "ok" : model.mode,
    );
    model.now = Date.now();
    world.searches += 1;
    model.searches += 1;
    if (blocked) {
      expect(world.target.upstream.calls.length, "冷却期跳过不得出站").toBe(callsBefore);
    } else {
      model.outbound += 1;
      expect(world.target.upstream.calls.length, "每次实际搜索出站一次").toBe(callsBefore + 1);
      const call = world.target.upstream.calls.at(-1)!;
      expect(call.query).toBe(this.query);
      if (this.selection === TARGET_NAMED_SOURCE_ID) expect(call.engines).toBe("google");
      if (model.mode === "http_429") model.cooldownUntil = model.now + RATE_LIMIT_WAIT_MS;
    }
    assertOutcome(outcome, expected, this.query, model.mode);
    assertMetrics(metricsBefore, world.target, expected, `search#${model.searches}`);
    assertNoLeftovers(world.target, `search#${model.searches}`);
  }
  toString(): string {
    return `search(${this.query},${this.selection})`;
  }
}

class AdvanceCommand implements AsyncCommand<SearchModel, SearchWorld> {
  constructor(private readonly ms: number) {}
  check(): boolean {
    return true;
  }
  async run(model: SearchModel, world: SearchWorld): Promise<void> {
    const callsBefore = world.target.upstream.calls.length;
    await vi.advanceTimersByTimeAsync(this.ms);
    model.now += this.ms;
    expect(Date.now(), "advance 后虚拟时钟同步").toBe(model.now);
    expect(world.target.upstream.calls.length, "advance 不应触发出站").toBe(callsBefore);
    expect(callsBefore, "advance 前出站数与模型一致").toBe(model.outbound);
    assertNoLeftovers(world.target, "advance");
  }
  toString(): string {
    return `advance(${this.ms}ms)`;
  }
}

class RestartCommand implements AsyncCommand<SearchModel, SearchWorld> {
  check(): boolean {
    return true;
  }
  async run(model: SearchModel, world: SearchWorld): Promise<void> {
    assertNoLeftovers(world.target, "restart 前");
    world.target.recreateService();
    model.cooldownUntil = 0;
    expect(world.target.metrics.length, "重启不产生观测").toBe(model.searches);
    expect(world.target.upstream.calls.length, "重启不触发出站").toBe(model.outbound);
  }
  toString(): string {
    return "restart()";
  }
}

const setModeArb = fc.constantFrom<FaultKind>(...MODES).map((mode) => new SetModeCommand(mode));
const searchArb = fc
  .tuple(fc.constantFrom<Query>(...QUERIES), fc.constantFrom<Selection>(...SELECTIONS))
  .map(([query, selection]) => new SearchCommand(query, selection));
const advanceArb = fc
  .oneof(
    fc.constantFrom(0, 1, 5, 10, 30, 60, 100),
    fc.integer({ min: 0, max: 120 }),
  )
  .map((ms) => new AdvanceCommand(ms));
const restartArb = fc.constant(null).map(() => new RestartCommand());

const commandsArb = fc.commands(
  [
    searchArb,
    searchArb,
    searchArb,
    searchArb,
    advanceArb,
    advanceArb,
    setModeArb,
    setModeArb,
    restartArb,
  ],
  {
    maxCommands: 20,
    size: "max",
    ...(FUZZ.replayPath ? { replayPath: FUZZ.replayPath } : {}),
  },
);

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("无状态搜索有状态 fuzz：历史无关、终态唯一、无重复计量与恢复", () => {
  it.skipIf(!ACTIVE)(
    "search.stateful",
    { timeout: 30_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          resetVirtualClock();
          const target = createTargetWorld();
          const world: SearchWorld = { target, searches: 0 };
          let modelRef: SearchModel | undefined;
          try {
            await fc.asyncModelRun(
              () => {
                const model: SearchModel = {
                  now: Date.now(),
                  mode: "ok",
                  searches: 0,
                  outbound: 0,
                  cooldownUntil: 0,
                };
                modelRef = model;
                target.upstream.setDefaultScript(scriptForMode(model.mode));
                return { model, real: world };
              },
              commands,
            );
            expect(Date.now(), "序列结束时虚拟时钟同步").toBe(modelRef!.now);
            assertNoLeftovers(target, "序列结束");
            expect(target.upstream.calls.length, "上游调用数等于实际出站搜索数").toBe(modelRef!.outbound);
            expect(target.metrics.length, "每次搜索一条终态观测").toBe(world.searches);
            const metricCalls = target.metrics.map((item) => calledSourceMetrics(item).length);
            expect(metricCalls.every((count) => count <= 1), "无重复终态").toBe(true);
            await recoverAfterSequence(modelRef!, world);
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
