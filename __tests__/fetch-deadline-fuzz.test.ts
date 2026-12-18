import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchOutcome, FetchService } from "../src/fetch/service.js";
import { createFetchService } from "../src/fetch/service.js";
import { createSilentLogger } from "./helpers/logger.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";
import { delayWithSignal, hangUntilAbort, makeFetchStub, responseWithStream } from "./helpers/network.js";
import { fetchServiceDeps, makeSettings } from "./helpers/settings.js";

const ACTIVE = isFuzzPropertyEnabled("fetch.deadline");
const FUZZ = loadFuzzConfig("fetch.deadline", ACTIVE);
const ORIGIN = "http://deadline.test";
const START_URL = `${ORIGIN}/hop-0`;
const HTML_HEADERS = { "Content-Type": "text/html; charset=utf-8" };
const OK_PARTS = ["<html><body><p>deadline-", "ok</p></body></html>"] as const;
const FRESH_HTML = "<html><body><p>fresh-ok</p></body></html>";
const logger = createSilentLogger();

type HopMode = "redirect" | "success" | "hang_headers" | "hang_body";
type FinalMode = Exclude<HopMode, "redirect">;
type Expected = "ok" | "timeout" | "canceled";
type Cause = "timeout" | "cancel";
interface Hop { mode: HopMode; headerDelay: number; bodyDelay: number }
interface Chain { timeoutMs: number; hops: Hop[]; cancelAt?: number }
interface RawChain { redirectDelays: number[]; finalMode: FinalMode; finalHeaderDelay: number; finalBodyDelay: number; cancelAt?: number }
interface Late { timeoutMs: number; cause: Cause; lateMode: "respond" | "reject"; cancelAt: number }
interface Plan { kind: "ok" | "timeout"; calls: number[]; finishedAt?: number }
interface Call { url: string; at: number; signal?: AbortSignal }
interface Tracked<T> { promise: Promise<T>; settled: () => boolean }
interface ChainRun { outcome: FetchOutcome; calls: Call[]; timers: number; callerAborted: boolean }
interface LateRun { first: FetchOutcome; second: FetchOutcome; calls: Call[]; lateCanceled: boolean; timers: number; callerAborted: boolean }

function makeService(timeoutMs: number): FetchService {
  const settings = makeSettings({
    fetch: { timeout_ms: timeoutMs, max_bytes: 65536, max_download_bytes: 65536, block_private_ips: false },
    flaresolverr: { enabled: false },
  });
  return createFetchService(fetchServiceDeps(settings), logger);
}
function delayArb(timeoutMs: number, min: number): fc.Arbitrary<number> {
  return fc.oneof(fc.integer({ min, max: timeoutMs + 8 }), fc.constantFrom(min, timeoutMs - 1, timeoutMs, timeoutMs + 1));
}
function buildChain(timeoutMs: number, raw: RawChain): Chain {
  const hops: Hop[] = raw.redirectDelays.map((headerDelay) => ({ mode: "redirect", headerDelay, bodyDelay: 0 }));
  hops.push({ mode: raw.finalMode, headerDelay: raw.finalHeaderDelay, bodyDelay: raw.finalBodyDelay });
  return { timeoutMs, hops, ...(raw.cancelAt !== undefined ? { cancelAt: raw.cancelAt } : {}) };
}
const chainArb: fc.Arbitrary<Chain> = fc.integer({ min: 12, max: 64 }).chain((timeoutMs) =>
  fc.record({
    redirectDelays: fc.array(delayArb(timeoutMs, 1), { minLength: 0, maxLength: 3 }),
    finalMode: fc.constantFrom<FinalMode>("success", "hang_headers", "hang_body"),
    finalHeaderDelay: delayArb(timeoutMs, 1),
    finalBodyDelay: delayArb(timeoutMs, 0),
    cancelAt: fc.oneof(fc.constant<number | undefined>(undefined), fc.constantFrom(timeoutMs - 1, timeoutMs, timeoutMs + 1), fc.integer({ min: 1, max: timeoutMs - 1 })),
  }).map((raw) => buildChain(timeoutMs, raw)),
);
const lateArb: fc.Arbitrary<Late> = fc.record({
  timeoutMs: fc.integer({ min: 10, max: 40 }),
  cause: fc.constantFrom<Cause>("timeout", "cancel"),
  lateMode: fc.constantFrom<"respond" | "reject">("respond", "reject"),
  cancelAt: fc.integer({ min: 1, max: 9 }),
});
const scenarioArb = fc.record({ chain: chainArb, late: lateArb });

function planChain(spec: Chain): Plan {
  const calls = [0];
  let startedAt = 0;
  for (const hop of spec.hops) {
    const headersAt = startedAt + hop.headerDelay;
    if (headersAt >= spec.timeoutMs || hop.mode === "hang_headers" || hop.mode === "hang_body") {
      return { kind: "timeout", calls };
    }
    if (hop.mode === "redirect") {
      startedAt = headersAt;
      calls.push(startedAt);
      continue;
    }
    const finishedAt = headersAt + hop.bodyDelay;
    return finishedAt < spec.timeoutMs ? { kind: "ok", calls, finishedAt } : { kind: "timeout", calls };
  }
  return { kind: "timeout", calls };
}
function cancelsEarly(spec: Chain): boolean {
  return spec.cancelAt !== undefined && spec.cancelAt < spec.timeoutMs;
}
function expectedKind(spec: Chain, plan: Plan): Expected {
  if (!cancelsEarly(spec)) return plan.kind;
  return plan.kind === "ok" && (plan.finishedAt ?? Infinity) <= spec.cancelAt! ? "ok" : "canceled";
}
function hopResponse(hop: Hop, index: number, signal?: AbortSignal | null): Response | Promise<Response> {
  if (hop.mode === "hang_headers") return hangUntilAbort(signal);
  return delayWithSignal(hop.headerDelay, () => {
    if (hop.mode === "redirect") return new Response(null, { status: 302, headers: { Location: `${ORIGIN}/hop-${index + 1}` } });
    if (hop.mode === "hang_body") return responseWithStream(signal, { headers: HTML_HEADERS, chunks: [{ text: OK_PARTS[0] }], hang: true });
    const chunks = [{ text: OK_PARTS[0] }, { text: OK_PARTS[1] }];
    return responseWithStream(signal, { headers: HTML_HEADERS, chunks, closeDelayMs: hop.bodyDelay });
  }, signal);
}
function track<T>(promise: Promise<T>): Tracked<T> {
  let done = false;
  const tracked = promise.finally(() => { done = true; });
  void tracked.catch(() => {});
  return { promise: tracked, settled: () => done };
}
async function withVirtualFetch<T>(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  body: (controller: AbortController) => Promise<T>,
): Promise<T> {
  vi.useFakeTimers();
  const controller = new AbortController();
  vi.stubGlobal("fetch", makeFetchStub(handler).fetch);
  try {
    return await body(controller);
  } finally {
    vi.clearAllTimers(); vi.unstubAllGlobals(); vi.useRealTimers();
  }
}
async function advanceChain(spec: Chain, controller: AbortController, probe: Tracked<FetchOutcome>): Promise<void> {
  if (!cancelsEarly(spec)) {
    await vi.advanceTimersByTimeAsync(spec.timeoutMs);
    return;
  }
  await vi.advanceTimersByTimeAsync(spec.cancelAt!);
  if (probe.settled()) return;
  controller.abort();
  await vi.advanceTimersByTimeAsync(0);
}
async function executeChain(spec: Chain): Promise<ChainRun> {
  const calls: Call[] = [];
  let startedAt = 0;
  return withVirtualFetch((url, init) => {
    const index = calls.length;
    calls.push({ url, at: Date.now() - startedAt, signal: init.signal ?? undefined });
    const hop = spec.hops[index];
    if (!hop) throw new Error(`意外请求 #${index + 1}：${url}`);
    return hopResponse(hop, index, init.signal);
  }, async (controller) => {
    startedAt = Date.now();
    const probe = track(makeService(spec.timeoutMs).fetch({ url: START_URL, signal: controller.signal }));
    await advanceChain(spec, controller, probe);
    expect(probe.settled(), `应在共享预算内结束: ${JSON.stringify(spec)}`).toBe(true);
    const outcome = await probe.promise;
    return { outcome, calls, timers: vi.getTimerCount(), callerAborted: controller.signal.aborted };
  });
}
function expectChainOutcome(expected: Expected, run: ChainRun, tag: string): void {
  const last = run.calls[run.calls.length - 1]!;
  expect(run.outcome.ok, tag).toBe(expected === "ok");
  if (expected === "ok") {
    expect(run.outcome.text, tag).toContain("deadline-ok");
    expect(run.callerAborted, tag).toBe(false);
    expect(last.signal?.aborted, tag).toBe(false);
    return;
  }
  const canceled = expected === "canceled";
  expect(run.outcome.code, tag).toBe(ErrorCodes.FETCH_TIMEOUT);
  expect(run.outcome.text, tag).toContain(canceled ? "取消" : "超时");
  expect(run.outcome.text, tag).not.toContain(canceled ? "超时" : "取消");
  expect(run.callerAborted, tag).toBe(canceled);
  expect(last.signal?.aborted, tag).toBe(true);
}
function expectChainCalls(spec: Chain, plan: Plan, expected: Expected, run: ChainRun, tag: string): void {
  expect(run.calls.length, tag).toBeGreaterThan(0);
  expect(run.calls[0]!.at, tag).toBe(0);
  expect(run.calls.every((call) => call.at < spec.timeoutMs), `超期仍发下一跳: ${tag}`).toBe(true);
  if (expected === "canceled") {
    expect(run.calls.every((call) => call.at <= spec.cancelAt!), tag).toBe(true);
    return;
  }
  expect(run.calls.map((call) => call.at), tag).toEqual(plan.calls);
}
function verifyChain(spec: Chain, run: ChainRun): void {
  const tag = JSON.stringify(spec);
  const plan = planChain(spec);
  const expected = expectedKind(spec, plan);
  expectChainOutcome(expected, run, tag);
  expectChainCalls(spec, plan, expected, run, tag);
  expect(run.timers, `定时器未清理: ${tag}`).toBe(0);
}
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
async function finishLateFirst(spec: Late, controller: AbortController): Promise<void> {
  await vi.advanceTimersByTimeAsync(spec.cause === "timeout" ? spec.timeoutMs : spec.cancelAt);
  if (spec.cause === "timeout") return;
  controller.abort();
  await vi.advanceTimersByTimeAsync(0);
}
function lateResponse(state: { canceled: boolean }): Response {
  return responseWithStream(undefined, {
    headers: HTML_HEADERS,
    chunks: [{ text: "<html><body><p>stale-late</p></body></html>" }],
    closeDelayMs: 1,
    onCancel: () => { state.canceled = true; },
  });
}
async function executeLate(spec: Late): Promise<LateRun> {
  const calls: Call[] = [];
  const late = deferred<Response>();
  const bodyState = { canceled: false };
  return withVirtualFetch((url, init) => {
    calls.push({ url, at: Date.now(), signal: init.signal ?? undefined });
    if (calls.length === 1) return late.promise;
    return new Response(FRESH_HTML, { status: 200, headers: HTML_HEADERS });
  }, async (controller) => {
    const svc = makeService(spec.timeoutMs);
    const probe = track(svc.fetch({ url: START_URL, signal: controller.signal }));
    await finishLateFirst(spec, controller);
    expect(probe.settled(), `首个请求应结束: ${JSON.stringify(spec)}`).toBe(true);
    const first = await probe.promise;
    if (spec.lateMode === "reject") late.reject(new Error("late network failure"));
    else late.resolve(lateResponse(bodyState));
    await vi.advanceTimersByTimeAsync(2);
    const second = await svc.fetch({ url: START_URL });
    return { first, second, calls, lateCanceled: bodyState.canceled, timers: vi.getTimerCount(), callerAborted: controller.signal.aborted };
  });
}
function verifyLate(spec: Late, run: LateRun): void {
  const tag = JSON.stringify(spec);
  const canceled = spec.cause === "cancel";
  expect(run.first).toMatchObject({ ok: false, code: ErrorCodes.FETCH_TIMEOUT });
  expect(run.first.text, tag).toContain(canceled ? "取消" : "超时");
  expect(run.first.text, tag).not.toContain(canceled ? "超时" : "取消");
  expect(run.callerAborted, tag).toBe(canceled);
  expect(run.calls.length, tag).toBe(2);
  expect(run.calls[0]!.signal?.aborted, tag).toBe(true);
  if (spec.lateMode === "respond") expect(run.lateCanceled, tag).toBe(true);
  expect(run.second).toMatchObject({ ok: true });
  expect(run.second.text, tag).toContain("fresh-ok");
  expect(run.second.text, tag).not.toContain("stale-late");
  expect(run.timers, `定时器未清理: ${tag}`).toBe(0);
}
afterEach(() => { vi.clearAllTimers(); vi.unstubAllGlobals(); vi.useRealTimers(); });
describe("抓取总期限 fuzz", () => {
  it.skipIf(!ACTIVE)("共享预算、取消区分、迟到不回放与资源清理", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ chain, late }) => {
        verifyChain(chain, await executeChain(chain));
        verifyLate(late, await executeLate(late));
      }),
      FUZZ.options,
    );
  });
});
