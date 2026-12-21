import { afterEach, describe, expect, it, vi } from "vitest";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import { ErrorCodes } from "../src/utils/errors.js";
import type { SearchOutcome } from "../src/search/service.js";
import {
  G5_PLUGIN_SOURCE_ID,
  installControlledPlugin,
  type ControlledPluginFixture,
  type PluginScript,
} from "./helpers/stateless-g5.js";
import {
  TARGET_NAMED_SOURCE_ID,
  TARGET_REQUEST_TIMEOUT_MS,
  TARGET_SOURCE_ID,
  calledSourceMetrics,
  createStatelessUpstream,
  createTargetWorld,
  type FaultKind,
  type FaultScript,
  type StatelessUpstream,
  type TargetWorld,
} from "./helpers/stateless-search.js";

const BASE_TIME_MS = 5_000_000;

afterEach(() => {
  cleanupVirtual();
  resetExternalEngineProvidersForTests();
});

function resetClock(): void {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME_MS);
}

interface Tracked<T> {
  promise: Promise<T>;
  settled: () => boolean;
}

function track<T>(promise: Promise<T>): Tracked<T> {
  let done = false;
  const wrapped = promise.finally(() => {
    done = true;
  });
  void wrapped.catch(() => {});
  return { promise: wrapped, settled: () => done };
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

async function settleWithin<T>(tracked: Tracked<T>, limitMs: number, label: string): Promise<T> {
  await advance(0);
  let elapsed = 0;
  while (!tracked.settled()) {
    if (elapsed >= limitMs) throw new Error(`${label} 在 ${limitMs}ms 内未结束`);
    await advance(1);
    elapsed += 1;
  }
  return tracked.promise;
}

function assertFailure(outcome: SearchOutcome, code: string, label: string): void {
  expect(outcome.ok, label).toBe(false);
  expect(outcome.code, label).toBe(code);
  expect(outcome.text, label).toContain(`[${code}]`);
}

function assertHit(outcome: SearchOutcome, query: string): void {
  expect(outcome.ok, `query=${query}`).toBe(true);
  expect(outcome.text, `query=${query}`).toContain(`WebHit:${query}`);
}

function statusOf(metrics: TargetWorld["metrics"][number]): string | undefined {
  return calledSourceMetrics(metrics)[0]?.status;
}

function assertSingleTerminalMetric(world: TargetWorld, expectedStatus: string, label: string): void {
  const metrics = world.metrics.at(-1)!;
  const called = calledSourceMetrics(metrics);
  expect(called, label).toHaveLength(1);
  expect(called[0]!.status, label).toBe(expectedStatus);
  expect(metrics.sourceMetrics?.filter((item) => item.called).length, label).toBe(1);
}

interface BSignature {
  ok: boolean;
  code: string | null;
  text: string;
  metricStatus: string | undefined;
}

function normalizeText(text: string): string {
  return text
    .replace(/\d+(?:\.\d+)?\s*ms/g, "<ms>")
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<id>");
}

function bSignature(world: TargetWorld, outcome: SearchOutcome): BSignature {
  assertHit(outcome, "after");
  expect(world.upstream.callsFor("after"), "B 必须实际出站一次").toHaveLength(1);
  assertSingleTerminalMetric(world, "success", "B 终态");
  return {
    ok: outcome.ok,
    code: outcome.code ?? null,
    text: normalizeText(outcome.text),
    metricStatus: statusOf(world.metrics.at(-1)!),
  };
}

interface AExpectation {
  script: FaultScript;
  assertA: (outcome: SearchOutcome, world: TargetWorld) => void;
  cooldownMs?: number;
  skipReason?: string;
}

function assertRateLimited(outcome: SearchOutcome, world: TargetWorld): void {
  assertFailure(outcome, ErrorCodes.SEARCH_UPSTREAM, "429");
  expect(outcome.text, "429 应显示 Retry-After 30 秒").toMatch(/30\s*(?:秒|s)/);
  expect(outcome.text, "429 不应推断为额度耗尽").not.toContain("额度");
  assertSingleTerminalMetric(world, "failed", "429 终态");
}

function assertAuthRequired(outcome: SearchOutcome, world: TargetWorld): void {
  assertFailure(outcome, ErrorCodes.SEARCH_AUTH_REQUIRED, "401");
  assertSingleTerminalMetric(world, "failed", "401 终态");
}

function assertTimedOut(outcome: SearchOutcome, world: TargetWorld): void {
  assertFailure(outcome, ErrorCodes.SEARCH_TIMEOUT, "超时");
  assertSingleTerminalMetric(world, "timeout", "超时终态");
}

const A_VARIANTS: readonly AExpectation[] = [
  {
    script: { kind: "http_429", retryAfterSeconds: 30 },
    assertA: assertRateLimited,
    cooldownMs: 30_000,
    skipReason: "rate_limited",
  },
  { script: { kind: "http_401" }, assertA: assertAuthRequired },
  { script: { kind: "headers_hang" }, assertA: assertTimedOut },
];

async function runBInFreshWorld(upstream: StatelessUpstream): Promise<BSignature> {
  resetClock();
  upstream.setScript("after", { kind: "ok" });
  const world = createTargetWorld({ upstream });
  const outcome = await settleWithin(
    track(world.svc.search({ query: "after", engines: TARGET_SOURCE_ID })),
    1_100,
    "B",
  );
  return bSignature(world, outcome);
}

async function runT1Variant(variant: AExpectation): Promise<void> {
  resetClock();
  const upstreamAfterA = createStatelessUpstream();
  upstreamAfterA.setScript("first", variant.script);
  upstreamAfterA.setScript("after", { kind: "ok" });
  const worldAfterA = createTargetWorld({ upstream: upstreamAfterA });
  const aOutcome = await settleWithin(
    track(worldAfterA.svc.search({ query: "first", engines: TARGET_SOURCE_ID })),
    1_100,
    "A",
  );
  variant.assertA(aOutcome, worldAfterA);
  const afterATime = Date.now();
  expect(worldAfterA.upstream.callsFor("after"), "B 出站前不提前调用").toHaveLength(0);
  let afterA: BSignature;
  if (variant.cooldownMs !== undefined) {
    const blockedOutcome = await settleWithin(
      track(worldAfterA.svc.search({ query: "after", engines: TARGET_SOURCE_ID })),
      1_100,
      "B-blocked",
    );
    expect(blockedOutcome.ok, "冷却期内 B 应被跳过").toBe(false);
    expect(blockedOutcome.text, "跳过原因可见").toContain("已跳过");
    expect(worldAfterA.upstream.callsFor("after"), "冷却期内不得出站").toHaveLength(0);
    const skipped = worldAfterA.metrics.at(-1)?.sourceMetrics?.[0];
    expect(skipped).toMatchObject({ called: false, status: "skipped", skipReason: variant.skipReason });
    await advance(variant.cooldownMs);
    const resumedAt = Date.now();
    const afterAOutcome = await settleWithin(
      track(worldAfterA.svc.search({ query: "after", engines: TARGET_SOURCE_ID })),
      1_100,
      "B-after-cooldown",
    );
    afterA = bSignature(worldAfterA, afterAOutcome);
    expect(worldAfterA.upstream.callsFor("after")[0]!.startedAt, "冷却到期后 B 才出站").toBe(resumedAt);
    expect(worldAfterA.upstream.callsFor("first"), "A 只出站一次").toHaveLength(1);
    expect(resumedAt).toBe(afterATime + variant.cooldownMs!);
  } else {
    const afterAOutcome = await settleWithin(
      track(worldAfterA.svc.search({ query: "after", engines: TARGET_SOURCE_ID })),
      1_100,
      "B-after-A",
    );
    afterA = bSignature(worldAfterA, afterAOutcome);
    expect(worldAfterA.upstream.callsFor("after")[0]!.startedAt, "A 终态后同一时刻 B 出站").toBe(
      afterATime,
    );
    expect(worldAfterA.upstream.callsFor("first"), "A 只出站一次").toHaveLength(1);
  }

  const baseline = await runBInFreshWorld(createStatelessUpstream());

  resetClock();
  const restartUpstream = createStatelessUpstream();
  restartUpstream.setScript("first", variant.script);
  restartUpstream.setScript("after", { kind: "ok" });
  const restartWorld = createTargetWorld({ upstream: restartUpstream });
  await settleWithin(
    track(restartWorld.svc.search({ query: "first", engines: TARGET_SOURCE_ID })),
    1_100,
    "A-before-restart",
  );
  restartWorld.recreateService();
  const restartedOutcome = await settleWithin(
    track(restartWorld.svc.search({ query: "after", engines: TARGET_SOURCE_ID })),
    1_100,
    "B-after-restart",
  );
  const restarted = bSignature(restartWorld, restartedOutcome);

  expect(afterA).toEqual(baseline);
  expect(restarted).toEqual(baseline);
  expect(restartUpstream.callsFor("after"), "重启后 B 仍实际出站一次").toHaveLength(1);
}

async function runBoundaryRelease(releaseAtMs: number): Promise<void> {
  resetClock();
  const world = createTargetWorld();
  world.upstream.setScript("boundary", { kind: "ok", bodyDelayMs: releaseAtMs });
  const tracked = track(
    world.svc.search({ query: "boundary", engines: TARGET_SOURCE_ID }),
  );
  await advance(releaseAtMs);
  const outcome = await tracked.promise;
  expect(world.upstream.callsFor("boundary"), "只出站一次").toHaveLength(1);
  if (releaseAtMs < TARGET_REQUEST_TIMEOUT_MS) {
    assertHit(outcome, "boundary");
    assertSingleTerminalMetric(world, "success", `释放于 ${releaseAtMs}ms`);
    return;
  }
  assertFailure(outcome, ErrorCodes.SEARCH_TIMEOUT, `释放于 ${releaseAtMs}ms`);
  assertSingleTerminalMetric(world, "timeout", `释放于 ${releaseAtMs}ms`);
}

async function runCancelAfterHeadersIsolation(): Promise<void> {
  resetClock();
  const world = createTargetWorld();
  world.upstream.setScript("a", { kind: "gated_ok", ignoreAbort: true });
  world.upstream.setScript("b", { kind: "ok", bodyDelayMs: 5 });
  world.upstream.setScript("c", { kind: "ok" });
  const controller = new AbortController();
  const a = track(
    world.svc.search({ query: "a", engines: TARGET_SOURCE_ID, signal: controller.signal }),
  );
  const b = track(world.svc.search({ query: "b", engines: TARGET_NAMED_SOURCE_ID }));
  await advance(0);
  expect(world.upstream.callsFor("a"), "A 已出站").toHaveLength(1);
  expect(world.upstream.callsFor("b"), "B 已出站").toHaveLength(1);
  expect(world.upstream.callsFor("b")[0]!.engines, "具名源 web:google 应传 engines=google").toBe("google");
  controller.abort();
  await advance(0);
  const aOutcome = await a.promise;
  expect(aOutcome.ok, "A 取消后不得成功").toBe(false);
  expect(aOutcome.text, "A 只有取消终态").not.toContain("WebHit:a");
  const aMetrics = world.metrics.find((item) => item.query === "a")!;
  expect(calledSourceMetrics(aMetrics).map((item) => item.status), "A 只有取消终态").toEqual([
    "cancelled",
  ]);
  expect(b.settled(), "B 不受 A 取消影响").toBe(false);
  expect(world.upstream.callsFor("a"), "A 取消后不再调度").toHaveLength(1);
  expect(world.upstream.releaseNext(), "取消后仍可放行迟到正文").toBe(true);
  await advance(0);
  expect(aMetrics, "迟到正文不得产生第二个终态").toBe(world.metrics.find((item) => item.query === "a"));
  expect(world.metrics.filter((item) => item.query === "a"), "A 仅一条观测").toHaveLength(1);
  const bOutcome = await settleWithin(b, 50, "B");
  assertHit(bOutcome, "b");
  const bMetrics = world.metrics.find((item) => item.query === "b")!;
  expect(calledSourceMetrics(bMetrics).map((item) => item.status), "B 成功终态").toEqual(["success"]);
  expect(calledSourceMetrics(aMetrics).length, "A 无重复计量").toBe(1);

  const cOutcome = await settleWithin(
    track(world.svc.search({ query: "c", engines: TARGET_SOURCE_ID })),
    100,
    "C",
  );
  assertHit(cOutcome, "c");
  expect(vi.getTimerCount(), "结束后无遗留计时器").toBe(0);
  expect(world.upstream.inflight, "结束后无遗留 fetch").toBe(0);
  expect(world.upstream.pendingGateCount(), "结束后无遗留门控").toBe(0);
}


type G5Protocol = "searxng" | "plugin";
type G5Response = "ok" | "empty" | "rate_limited" | "auth" | "timeout" | "malformed";
type G5Role = "resident" | "rotating" | "fallback";
type G5Cancel = "none" | "inflight" | "after_terminal";

interface G5Expectation {
  ok: boolean;
  code?: string;
  hit: boolean;
  status: "success" | "empty" | "failed" | "timeout";
  category?: string;
  retry30?: boolean;
}

const G5_EXPECTATION: Record<G5Response, G5Expectation> = {
  ok: { ok: true, hit: true, status: "success" },
  empty: { ok: true, hit: false, status: "empty" },
  rate_limited: {
    ok: false,
    code: ErrorCodes.SEARCH_UPSTREAM,
    hit: false,
    status: "failed",
    category: "rate_limited",
    retry30: true,
  },
  auth: {
    ok: false,
    code: ErrorCodes.SEARCH_AUTH_REQUIRED,
    hit: false,
    status: "failed",
    category: "authentication",
  },
  timeout: {
    ok: false,
    code: ErrorCodes.SEARCH_TIMEOUT,
    hit: false,
    status: "timeout",
    category: "timeout",
  },
  malformed: {
    ok: false,
    code: ErrorCodes.SEARCH_UPSTREAM,
    hit: false,
    status: "failed",
    category: "protocol_error",
  },
};

interface G5Row {
  protocol: G5Protocol;
  response: G5Response;
  role: G5Role;
  cancel: G5Cancel;
}

const G5_PROTOCOLS: readonly G5Protocol[] = ["searxng", "plugin"];
const G5_RESPONSES = Object.keys(G5_EXPECTATION) as G5Response[];
const G5_ROLES: readonly G5Role[] = ["resident", "rotating", "fallback"];
const G5_CANCELS: readonly G5Cancel[] = ["none", "inflight", "after_terminal"];
const G5_INFLIGHT_CANCELABLE: ReadonlySet<G5Response> = new Set([
  "ok",
  "empty",
  "timeout",
  "malformed",
]);

function g5SourceIds(protocol: G5Protocol): { targetId: string; otherId: string } {
  if (protocol === "plugin") {
    return { targetId: G5_PLUGIN_SOURCE_ID, otherId: TARGET_SOURCE_ID };
  }
  return { targetId: TARGET_SOURCE_ID, otherId: G5_PLUGIN_SOURCE_ID };
}

/** 状态码/外层错误已直接终态，不伪造可挂起窗口；其余响应类允许 inflight 取消。 */
function isLegalG5Row(row: G5Row): boolean {
  if (row.cancel !== "inflight") return true;
  return G5_INFLIGHT_CANCELABLE.has(row.response);
}

function allLegalG5Rows(): G5Row[] {
  const rows: G5Row[] = [];
  for (const protocol of G5_PROTOCOLS) {
    for (const response of G5_RESPONSES) {
      for (const role of G5_ROLES) {
        for (const cancel of G5_CANCELS) {
          const row: G5Row = { protocol, response, role, cancel };
          if (isLegalG5Row(row)) rows.push(row);
        }
      }
    }
  }
  return rows;
}

function g5PairKeys(row: G5Row): string[] {
  return [
    `protocol=${row.protocol}|response=${row.response}`,
    `protocol=${row.protocol}|role=${row.role}`,
    `protocol=${row.protocol}|cancel=${row.cancel}`,
    `response=${row.response}|role=${row.role}`,
    `response=${row.response}|cancel=${row.cancel}`,
    `role=${row.role}|cancel=${row.cancel}`,
  ];
}

function allG5PairKeys(rows: readonly G5Row[]): Set<string> {
  return new Set(rows.flatMap((row) => g5PairKeys(row)));
}

function pickBestG5Row(rows: readonly G5Row[], uncovered: ReadonlySet<string>): G5Row {
  let best = rows[0]!;
  let bestScore = -1;
  for (const row of rows) {
    const score = g5PairKeys(row).filter((key) => uncovered.has(key)).length;
    if (score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  return best;
}

function generateG5CoveringRows(rows: readonly G5Row[]): G5Row[] {
  const uncovered = allG5PairKeys(rows);
  const chosen: G5Row[] = [];
  while (uncovered.size > 0) {
    const row = pickBestG5Row(rows, uncovered);
    for (const key of g5PairKeys(row)) uncovered.delete(key);
    chosen.push(row);
  }
  return chosen;
}

function g5Routing(row: G5Row): Record<string, unknown> {
  const { targetId } = g5SourceIds(row.protocol);
  return {
    categories: {
      general: {
        mode: "explicit",
        [row.role]: [targetId],
        order: [targetId],
      },
    },
  };
}

function g5SearxngScript(row: G5Row): FaultScript {
  const scripts: Record<G5Response, FaultScript> = {
    ok: { kind: "ok" },
    empty: { kind: "empty" },
    rate_limited: { kind: "http_429", retryAfterSeconds: 30 },
    auth: { kind: "http_401" },
    timeout: { kind: "body_hang" },
    malformed: { kind: "body_corrupt" },
  };
  const script = scripts[row.response];
  if (row.cancel !== "inflight" || row.response === "timeout") return script;
  return { ...script, bodyDelayMs: 500 };
}

function g5PluginScript(row: G5Row): PluginScript {
  const delay = row.cancel === "inflight" ? 500 : 0;
  return delay > 0
    ? { kind: row.response, delayMs: delay }
    : { kind: row.response };
}

interface G5WorldRun {
  world: TargetWorld;
  query: string;
  controller: AbortController;
  tracked: Tracked<SearchOutcome>;
}

function g5QueryFor(row: G5Row): string {
  return `g5-${row.protocol}-${row.response}-${row.role}-${row.cancel}`;
}

function g5HitMarker(protocol: G5Protocol, query: string): string {
  return protocol === "plugin" ? `PluginHit:${query}` : `WebHit:${query}`;
}

function prepareG5Run(
  row: G5Row,
  plugin: ControlledPluginFixture,
): G5WorldRun {
  cleanupVirtual();
  resetClock();
  setExternalEngineProviders(plugin.engines);
  const query = g5QueryFor(row);
  const world = createTargetWorld({ routing: g5Routing(row) });
  world.upstream.setScript(query, g5SearxngScript(row));
  plugin.setScript(query, g5PluginScript(row));
  const controller = new AbortController();
  const tracked = track(
    world.svc.search({ query, categories: "general", signal: controller.signal }),
  );
  return { world, query, controller, tracked };
}

function assertG5Expectation(
  outcome: SearchOutcome,
  world: TargetWorld,
  row: G5Row,
  query: string,
  label: string,
): void {
  const spec = G5_EXPECTATION[row.response];
  expect(outcome.ok, label).toBe(spec.ok);
  expect(outcome.text.includes(g5HitMarker(row.protocol, query)), label).toBe(spec.hit);
  if (!spec.ok) {
    expect(outcome.code, label).toBe(spec.code);
    expect(outcome.text, label).toContain(`[${spec.code}]`);
    expect(outcome.text, label).toContain(spec.category ?? "");
    if (spec.retry30) expect(outcome.text, label).toMatch(/30\s*(?:秒|s)/);
  }
  const called = calledSourceMetrics(world.metrics.at(-1)!);
  expect(called, label).toHaveLength(1);
  expect(called[0]!.status, label).toBe(spec.status);
}

function assertG5PlanMetric(world: TargetWorld, row: G5Row): void {
  const { targetId } = g5SourceIds(row.protocol);
  const metrics = world.metrics.at(-1)!;
  const plan = metrics.routePlan!;
  const expectedByRole: Record<G5Role, { resident: string[]; rotating: string[]; fallback: string[] }> = {
    resident: { resident: [targetId], rotating: [], fallback: [] },
    rotating: { resident: [], rotating: [targetId], fallback: [] },
    fallback: { resident: [], rotating: [], fallback: [targetId] },
  };
  const expected = expectedByRole[row.role];
  expect(plan.resident).toEqual(expected.resident);
  expect(plan.rotatingBatches.flatMap((batch) => batch.sources)).toEqual(expected.rotating);
  expect(plan.fallback).toEqual(expected.fallback);
  const called = calledSourceMetrics(metrics);
  expect(called.find((source) => source.sourceId === targetId)?.role).toBe(row.role);
}

function assertG5Call(
  row: G5Row,
  world: TargetWorld,
  plugin: ControlledPluginFixture,
  query: string,
): void {
  if (row.protocol === "searxng") {
    const calls = world.upstream.callsFor(query);
    expect(calls, "SearXNG 真实适配器只出站一次").toHaveLength(1);
    expect(calls[0]!.url.startsWith("http://searx.web.test/search")).toBe(true);
    return;
  }
  const calls = plugin.callsFor(query);
  expect(calls, "V2 插件真实入口只调用一次").toHaveLength(1);
  expect(calls[0]!.categories).toContain("general");
}

function assertCleanup(world: TargetWorld, label: string): void {
  expect(vi.getTimerCount(), `${label}: 无遗留计时器`).toBe(0);
  expect(world.upstream.inflight, `${label}: 无遗留 fetch`).toBe(0);
  expect(world.upstream.pendingGateCount(), `${label}: 无遗留门控`).toBe(0);
}

function cleanupVirtual(): void {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
}

interface G5Coverage {
  pairs: Set<string>;
  protocol: Map<G5Protocol, number>;
  response: Map<G5Response, number>;
  role: Map<G5Role, number>;
  cancel: Map<G5Cancel, number>;
}

function createG5Coverage(): G5Coverage {
  return {
    pairs: new Set<string>(),
    protocol: new Map<G5Protocol, number>(),
    response: new Map<G5Response, number>(),
    role: new Map<G5Role, number>(),
    cancel: new Map<G5Cancel, number>(),
  };
}

function bumpG5Count<K>(map: Map<K, number>, key: K): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function recordG5Hit(row: G5Row, coverage: G5Coverage): void {
  for (const key of g5PairKeys(row)) coverage.pairs.add(key);
  bumpG5Count(coverage.protocol, row.protocol);
  bumpG5Count(coverage.response, row.response);
  bumpG5Count(coverage.role, row.role);
  bumpG5Count(coverage.cancel, row.cancel);
}

function assertAxisG5Hit<K>(values: readonly K[], counts: Map<K, number>, axis: string): void {
  for (const value of values) {
    expect(counts.get(value) ?? 0, `${axis}=${String(value)} 未命中合法场景`).toBeGreaterThan(0);
  }
}

async function runG5Inflight(row: G5Row, run: G5WorldRun, plugin: ControlledPluginFixture): Promise<void> {
  await advance(0);
  assertG5Call(row, run.world, plugin, run.query);
  run.controller.abort();
  await advance(0);
  const outcome = await run.tracked.promise;
  expect(outcome.ok, "inflight 取消不得成功").toBe(false);
  expect(outcome.text).not.toContain(g5HitMarker(row.protocol, run.query));
  const called = calledSourceMetrics(run.world.metrics.at(-1)!);
  expect(called, "inflight 取消只产生一个取消终态").toHaveLength(1);
  expect(called[0]!.status).toBe("cancelled");
}

function countG5Calls(row: G5Row, world: TargetWorld, plugin: ControlledPluginFixture, query: string): number {
  return row.protocol === "searxng"
    ? world.upstream.callsFor(query).length
    : plugin.callsFor(query).length;
}

async function runG5Terminal(row: G5Row, run: G5WorldRun, plugin: ControlledPluginFixture): Promise<void> {
  const outcome = await settleWithin(run.tracked, 1_200, g5QueryFor(row));
  assertG5Expectation(outcome, run.world, row, run.query, g5QueryFor(row));
  if (row.cancel !== "after_terminal") return;
  const callsBefore = countG5Calls(row, run.world, plugin, run.query);
  const metricsBefore = run.world.metrics.length;
  const snapshot = { ok: outcome.ok, code: outcome.code, text: outcome.text };
  run.controller.abort();
  await advance(0);
  expect(run.tracked.settled(), "终态后取消不得改变结果").toBe(true);
  expect({ ok: outcome.ok, code: outcome.code, text: outcome.text }).toEqual(snapshot);
  expect(run.world.metrics.length, "终态后取消不追加计量").toBe(metricsBefore);
  expect(countG5Calls(row, run.world, plugin, run.query), "终态后取消不重发出站").toBe(callsBefore);
}

async function runG5Row(
  row: G5Row,
  plugin: ControlledPluginFixture,
  coverage: G5Coverage,
): Promise<void> {
  const run = prepareG5Run(row, plugin);
  try {
    if (row.cancel === "inflight") await runG5Inflight(row, run, plugin);
    else await runG5Terminal(row, run, plugin);
    assertG5PlanMetric(run.world, row);
    assertG5Call(row, run.world, plugin, run.query);
    recordG5Hit(row, coverage);
    assertCleanup(run.world, g5QueryFor(row));
  } finally {
    cleanupVirtual();
  }
}

interface OversizeCase {
  label: string;
  oversizeBytes: number;
  fetchMaxBytes?: number;
  limitText: string;
}

async function runOversizeBody(spec: OversizeCase): Promise<void> {
  resetClock();
  const world = spec.fetchMaxBytes === undefined
    ? createTargetWorld()
    : createTargetWorld({ fetchMaxBytes: spec.fetchMaxBytes });
  world.upstream.setScript(spec.label, {
    kind: "body_oversize",
    oversizeBytes: spec.oversizeBytes,
  });
  const outcome = await settleWithin(
    track(world.svc.search({ query: spec.label, engines: TARGET_SOURCE_ID })),
    1_200,
    spec.label,
  );
  assertFailure(outcome, ErrorCodes.SEARCH_UPSTREAM, spec.label);
  expect(outcome.text, spec.label).toContain("invalid_response");
  expect(outcome.text, spec.label).toContain("读取上限");
  expect(outcome.text, spec.label).toContain(spec.limitText);
  assertSingleTerminalMetric(world, "failed", spec.label);
  expect(world.upstream.callsFor(spec.label), "超限仅出站一次").toHaveLength(1);
  assertCleanup(world, spec.label);
}

describe("无状态搜索混沌回归：T1 历史无关、T4 截止与隔离、G5 有界混沌", () => {
  it.each(A_VARIANTS.map((variant, index) => [variant.script.kind, variant] as const))(
    "T1 历史无关：A=%s 后同实例/新实例/重启运行 B 均等价且 B 出站一次",
    async (_name, variant) => {
      await runT1Variant(variant);
    },
  );

  it.each([999, 1000, 1001])("T4 截止边界：%ims 放行仅 999ms 成功", async (releaseAtMs) => {
    await runBoundaryRelease(releaseAtMs);
  });

  it("T4 并发隔离：头后取消 A 不影响 B，迟到放行不覆盖取消，随后新请求恢复", async () => {
    await runCancelAfterHeadersIsolation();
  });

  it("G5 合法两两组合：协议×响应类×角色×取消阶段（SearXNG + V2 插件，正式计划）", async () => {
    const plugin = await installControlledPlugin();
    try {
      const legalRows = allLegalG5Rows();
      const coveringRows = generateG5CoveringRows(legalRows);
      const coverage = createG5Coverage();
      for (const row of coveringRows) {
        expect(isLegalG5Row(row), "只运行合法场景").toBe(true);
        await runG5Row(row, plugin, coverage);
      }
      const missing = [...allG5PairKeys(legalRows)].filter((key) => !coverage.pairs.has(key));
      expect(missing, "合法两两组合不得缺项").toEqual([]);
      assertAxisG5Hit(G5_PROTOCOLS, coverage.protocol, "protocol");
      assertAxisG5Hit(G5_RESPONSES, coverage.response, "response");
      assertAxisG5Hit(G5_ROLES, coverage.role, "role");
      assertAxisG5Hit(G5_CANCELS, coverage.cancel, "cancel");
      expect(coveringRows.length, "两两组合应少于合法全排列").toBeLessThan(legalRows.length);
    } finally {
      plugin.cleanup();
      resetExternalEngineProvidersForTests();
      cleanupVirtual();
    }
  });

  it("G5 正文超限：默认 5MiB 上限与 fetch.max_bytes 目标字段", async () => {
    const cases: OversizeCase[] = [
      {
        label: "oversize-default",
        oversizeBytes: 6 * 1024 * 1024,
        limitText: "5242880",
      },
      {
        label: "oversize-configured",
        oversizeBytes: 128 * 1024,
        fetchMaxBytes: 65_536,
        limitText: "65536",
      },
    ];
    for (const spec of cases) {
      try {
        await runOversizeBody(spec);
      } finally {
        cleanupVirtual();
      }
    }
  });
});
