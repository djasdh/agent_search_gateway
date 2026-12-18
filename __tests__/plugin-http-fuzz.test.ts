/** 插件公共 HTTP 属性测试：多跳故障、整次期限、取消、大小上限与迟到响应释放。 */
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindHttp } from "../src/extensions/http.js";
import type { FetchSettings } from "../src/settings/index.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";
import {
  delayWithSignal,
  hangUntilAbort,
  makeFetchStub,
  responseWithStream,
} from "./helpers/network.js";
import { makeSettings } from "./helpers/settings.js";

const PROPERTY_ID = "plugin.http";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);
const FUZZ = loadFuzzConfig(PROPERTY_ID, ACTIVE);

const START_URL = "http://http.test/start";
const ORIGIN_A = "http://http.test";
const ORIGIN_B = "https://other.test";
const BASE_TIME_MS = 1_000_000;

type RedirectStatus = 301 | 302 | 303 | 307 | 308;
type FinalMode = "body" | "status" | "hang_headers" | "hang_body" | "reject_headers"
  | "break_body" | "too_large_stream" | "declared_large";
type SignalMode = "none" | "request" | "host" | "request-pre" | "host-pre";
type TimeoutMode = "settings" | "request-short" | "request-long";
type OutcomeKind = "ok" | "timeout" | "canceled" | "too_large" | "network";

interface RedirectHop { delay: number; hang: boolean; status: RedirectStatus; location: string }
interface FinalSpec {
  mode: FinalMode; headerDelay: number; bodyDelay: number; status: number; size: number; utf8: boolean;
}
interface ChainSpec {
  timeoutBase: number; timeoutMode: TimeoutMode; maxBytes: number; signalMode: SignalMode;
  redirects: RedirectHop[]; final: FinalSpec; cancelAt?: number;
}
type DraftHop = { delay: number; hang: boolean; status: RedirectStatus; crossOrigin: boolean };

interface SimResult {
  outcome: Exclude<OutcomeKind, "canceled">; time: number; calls: string[];
  finalUrl: string; status: number; body: string; redirected: boolean;
  doneTimes: number[]; bodyStart?: number; cancelBody: boolean;
}
type Plan = Omit<SimResult, "outcome"> & { outcome: OutcomeKind };
interface Sim { spec: ChainSpec; calls: string[]; doneTimes: number[]; finalUrl: string; followed: number }
interface StubState {
  spec: ChainSpec; calls: Array<{ url: string; at: number; signal?: AbortSignal }>;
  redirectCancels: number; finalCanceled: boolean;
}
type Outcome =
  | { ok: true; status: number; text: string; url: string; redirected: boolean }
  | { ok: false; name: string; code?: string; message: string };
interface LateSpec { timeoutBase: number; cause: "timeout" | "request" | "host"; cancelOffset: number; lateMode: "respond" | "reject" }
type LateRun = {
  first: Outcome; lateCanceled: boolean; freshText: string; calls: number; timers: number;
  hostAborted: boolean; requestAborted: boolean;
};

function settingsFor(timeoutBase: number, timeoutMode: TimeoutMode, maxBytes: number): FetchSettings {
  const timeout = timeoutMode === "request-short" ? timeoutBase + 8 : timeoutBase;
  return makeSettings({
    fetch: { timeout_ms: timeout, max_bytes: maxBytes, block_private_ips: false },
  }).fetch;
}

function requestTimeoutFor(timeoutBase: number, timeoutMode: TimeoutMode): number | undefined {
  if (timeoutMode === "settings") return undefined;
  return timeoutMode === "request-short" ? timeoutBase : timeoutBase + 8;
}

function cancelAtTime(timeoutBase: number, offset: number): number {
  return ((offset - 1) % (timeoutBase - 1)) + 1;
}

function resolveRedirects(start: string, drafts: readonly DraftHop[]): RedirectHop[] {
  let current = start;
  return drafts.map((draft, index) => {
    const origin = new URL(current).origin === ORIGIN_A ? ORIGIN_B : ORIGIN_A;
    const location = draft.crossOrigin ? `${origin}/hop-${index + 1}` : `/hop-${index + 1}`;
    current = new URL(location, current).toString();
    return { ...draft, location };
  });
}

function delayArb(timeoutBase: number): fc.Arbitrary<number> {
  return fc.oneof(
    fc.integer({ min: 0, max: timeoutBase + 4 }),
    fc.constantFrom(timeoutBase - 1, timeoutBase, timeoutBase + 1),
  );
}

const chainArb: fc.Arbitrary<ChainSpec> = fc
  .record({
    timeoutBase: fc.integer({ min: 12, max: 40 }),
    timeoutMode: fc.constantFrom<TimeoutMode>("settings", "request-short", "request-long"),
    maxBytes: fc.integer({ min: 8, max: 40 }),
    signalMode: fc.constantFrom<SignalMode>("none", "request", "host", "request-pre", "host-pre"),
    cancelEnabled: fc.boolean(),
    cancelOffset: fc.integer({ min: 1, max: 1000 }),
  })
  .chain((base) => {
    const delay = delayArb(base.timeoutBase);
    return fc.record({
      redirects: fc.array(fc.record({
        delay, hang: fc.boolean(),
        status: fc.constantFrom<RedirectStatus>(301, 302, 303, 307, 308),
        crossOrigin: fc.boolean(),
      }), { minLength: 0, maxLength: 3 }),
      finalMode: fc.constantFrom<FinalMode>(
        "body", "status", "hang_headers", "hang_body", "reject_headers",
        "break_body", "too_large_stream", "declared_large",
      ),
      headerDelay: delay,
      bodyDelay: fc.oneof(
        fc.integer({ min: 0, max: base.timeoutBase }),
        fc.constantFrom(0, base.timeoutBase - 1, base.timeoutBase, base.timeoutBase + 1),
      ),
      status: fc.constantFrom(201, 204, 404, 500),
      size: fc.integer({ min: 0, max: base.maxBytes }),
      utf8: fc.boolean(),
    }).map((part) => {
      const live = base.signalMode === "request" || base.signalMode === "host";
      const cancelAt =
        live && base.cancelEnabled ? cancelAtTime(base.timeoutBase, base.cancelOffset) : undefined;
      return {
        timeoutBase: base.timeoutBase, timeoutMode: base.timeoutMode, maxBytes: base.maxBytes,
        signalMode: base.signalMode, redirects: resolveRedirects(START_URL, part.redirects),
        final: {
          mode: part.finalMode, headerDelay: part.headerDelay, bodyDelay: part.bodyDelay,
          status: part.status, size: part.size, utf8: part.utf8,
        } satisfies FinalSpec,
        ...(cancelAt === undefined ? {} : { cancelAt }),
      };
    });
  });

const lateArb: fc.Arbitrary<LateSpec> = fc.record({
  timeoutBase: fc.integer({ min: 10, max: 30 }),
  cause: fc.constantFrom<LateSpec["cause"]>("timeout", "request", "host"),
  cancelOffset: fc.integer({ min: 1, max: 1000 }),
  lateMode: fc.constantFrom<LateSpec["lateMode"]>("respond", "reject"),
});

function resultAt(sim: Sim, outcome: SimResult["outcome"], time: number, bodyStart?: number): SimResult {
  return {
    outcome, time, calls: [...sim.calls], finalUrl: sim.finalUrl, status: 0, body: "",
    redirected: sim.followed > 0, doneTimes: [...sim.doneTimes],
    ...(bodyStart === undefined ? {} : { bodyStart }),
    cancelBody: outcome === "too_large" || (outcome === "timeout" && bodyStart !== undefined),
  };
}

function bodyFor(spec: ChainSpec): string {
  const { final } = spec;
  if (final.mode === "status" && final.status === 204) return "";
  if (final.utf8) {
    const wide = Math.floor(final.size / 3);
    return "中".repeat(wide) + "a".repeat(final.size - wide * 3);
  }
  return (final.mode === "status" ? "s" : "a").repeat(Math.min(final.size, spec.maxBytes));
}

function simulateSuccess(sim: Sim, header: number): SimResult {
  const { final } = sim.spec;
  if (final.mode === "status" && final.status === 204) {
    const result = resultAt(sim, "ok", header);
    result.status = 204;
    return result;
  }
  const finish = header + final.bodyDelay;
  if (finish >= sim.spec.timeoutBase) return resultAt(sim, "timeout", sim.spec.timeoutBase, header);
  const result = resultAt(sim, "ok", finish, header);
  result.status = final.mode === "status" ? final.status : 200;
  result.body = bodyFor(sim.spec);
  return result;
}

const FINAL_SIM: Record<FinalMode, (sim: Sim, header: number) => SimResult> = {
  body: simulateSuccess,
  status: simulateSuccess,
  declared_large: (sim, header) => resultAt(sim, "too_large", header, header),
  too_large_stream: (sim, header) => {
    const finish = header + sim.spec.final.bodyDelay;
    const slow = finish >= sim.spec.timeoutBase;
    return resultAt(sim, slow ? "timeout" : "too_large", slow ? sim.spec.timeoutBase : finish, header);
  },
  hang_headers: (sim) => resultAt(sim, "timeout", sim.spec.timeoutBase),
  hang_body: (sim, header) => resultAt(sim, "timeout", sim.spec.timeoutBase, header),
  break_body: (sim, header) => {
    const finish = header + sim.spec.final.bodyDelay;
    return finish >= sim.spec.timeoutBase
      ? resultAt(sim, "timeout", sim.spec.timeoutBase, header)
      : resultAt(sim, "network", finish, header);
  },
  reject_headers: (sim, header) => resultAt(sim, "network", header),
};

function simulateFinal(sim: Sim, elapsed: number): SimResult {
  const final = sim.spec.final;
  if (final.mode === "hang_headers") return resultAt(sim, "timeout", sim.spec.timeoutBase);
  const header = elapsed + final.headerDelay;
  if (header >= sim.spec.timeoutBase) return resultAt(sim, "timeout", sim.spec.timeoutBase);
  return FINAL_SIM[final.mode](sim, header);
}

function simulateNatural(spec: ChainSpec): SimResult {
  const sim: Sim = { spec, calls: [], doneTimes: [], finalUrl: START_URL, followed: 0 };
  let elapsed = 0;
  let current = START_URL;
  for (const hop of spec.redirects) {
    sim.calls.push(current);
    if (hop.hang) return resultAt(sim, "timeout", spec.timeoutBase);
    elapsed += hop.delay;
    if (elapsed >= spec.timeoutBase) return resultAt(sim, "timeout", spec.timeoutBase);
    current = new URL(hop.location, current).toString();
    sim.doneTimes.push(elapsed);
    sim.followed += 1;
  }
  sim.finalUrl = current;
  sim.calls.push(current);
  return simulateFinal(sim, elapsed);
}

function planChain(spec: ChainSpec): Plan {
  const natural = simulateNatural(spec);
  const cancelAt = spec.cancelAt;
  if (cancelAt !== undefined && cancelAt < natural.time && cancelAt < spec.timeoutBase) {
    return {
      ...natural,
      outcome: "canceled",
      time: cancelAt,
      cancelBody: natural.bodyStart !== undefined && natural.bodyStart <= cancelAt,
    };
  }
  if (natural.outcome === "timeout") return { ...natural, outcome: "timeout" };
  return { ...natural, outcome: natural.outcome };
}

function fullChainUrls(spec: ChainSpec): string[] {
  const urls = [START_URL];
  let current = START_URL;
  for (const hop of spec.redirects) {
    current = new URL(hop.location, current).toString();
    urls.push(current);
  }
  return urls;
}

const markCanceled = (state: StubState) => (): void => { state.finalCanceled = true; };

function streamedReply(state: StubState, status: number, final: FinalSpec, body: string): Response {
  return responseWithStream(undefined, {
    status, headers: { "Content-Type": "text/plain; charset=utf-8" },
    chunks: [{ text: body }], closeDelayMs: final.bodyDelay, onCancel: markCanceled(state),
  });
}

function hangingBody(state: StubState, body: string, extraHeaders = {}): Response {
  return responseWithStream(undefined, {
    headers: { "Content-Type": "text/plain", ...extraHeaders },
    chunks: [{ text: body }], hang: true, onCancel: markCanceled(state),
  });
}

function unreachableReply(): Response {
  throw new Error("不应构造该响应体");
}

const FINAL_REPLIES: Record<FinalMode, (state: StubState, final: FinalSpec) => Response> = {
  body: (state, final) => streamedReply(state, 200, final, bodyFor(state.spec)),
  status: (state, final) =>
    final.status === 204
      ? new Response(null, { status: 204 })
      : streamedReply(state, final.status, final, bodyFor(state.spec)),
  declared_large: (state, final) => hangingBody(state, "partial", {
    "Content-Length": String(state.spec.maxBytes + 1 + (final.size % 5)),
  }),
  too_large_stream: (state, final) => responseWithStream(undefined, {
    headers: { "Content-Type": "text/plain" }, hang: true, onCancel: markCanceled(state),
    chunks: [
      { text: "a".repeat(state.spec.maxBytes) },
      { text: "b".repeat(1 + (final.size % 4)), delayMs: final.bodyDelay },
    ],
  }),
  hang_body: (state) => hangingBody(state, "partial"),
  break_body: (state, final) => responseWithStream(undefined, {
    headers: { "Content-Type": "text/plain" }, onCancel: markCanceled(state),
    chunks: [{ text: "partial" }],
    error: { delayMs: final.bodyDelay, error: new TypeError("stream break secret /private") },
  }),
  hang_headers: unreachableReply,
  reject_headers: unreachableReply,
};

function redirectReply(state: StubState, index: number, signal?: AbortSignal): Response | Promise<Response> {
  const hop = state.spec.redirects[index]!;
  if (hop.hang) return hangUntilAbort(signal);
  return delayWithSignal(hop.delay, () => responseWithStream(undefined, {
    status: hop.status, headers: { Location: hop.location, "Content-Type": "text/plain" },
    chunks: [{ text: "redirect-body" }], hang: true,
    onCancel: () => { state.redirectCancels += 1; },
  }), signal);
}

function finalReply(state: StubState, final: FinalSpec, signal?: AbortSignal): Response | Promise<Response> {
  if (final.mode === "hang_headers") return hangUntilAbort(signal);
  if (final.mode === "reject_headers") {
    return delayWithSignal(final.headerDelay, () => {
      throw new Error("upstream secret /private?token=1");
    }, signal);
  }
  return delayWithSignal(final.headerDelay, () => FINAL_REPLIES[final.mode](state, final), signal);
}

function createStub(spec: ChainSpec, startedAt: number) {
  const state: StubState = { spec, calls: [], redirectCancels: 0, finalCanceled: false };
  const stub = makeFetchStub((url, init) => {
    const index = state.calls.length;
    const signal = init.signal ?? undefined;
    state.calls.push({ url, at: Date.now() - startedAt, signal });
    if (index < spec.redirects.length) return redirectReply(state, index, signal);
    return finalReply(state, spec.final, signal);
  });
  return { state, stub };
}

function track(promise: Promise<Response>) {
  let settled = false;
  const wrapped = promise
    .then(
      (response) => ({ ok: true as const, response }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    .finally(() => { settled = true; });
  return { promise: wrapped, settled: () => settled };
}

async function readOutcome(result: { ok: true; response: Response } | { ok: false; error: unknown }): Promise<Outcome> {
  if (!result.ok) {
    const error = result.error as Error & { code?: string };
    return { ok: false, name: error.name, code: error.code, message: error.message };
  }
  const response = result.response;
  return {
    ok: true, status: response.status, text: await response.text(),
    url: response.url, redirected: response.redirected,
  };
}

async function capture(promise: Promise<Response>): Promise<Outcome> {
  return await readOutcome(await track(promise).promise);
}

function requestOptions(spec: ChainSpec, requestSignal?: AbortSignal): {
  timeoutMs?: number; signal?: AbortSignal;
} {
  const timeoutMs = requestTimeoutFor(spec.timeoutBase, spec.timeoutMode);
  return {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(spec.signalMode === "request" ? { signal: requestSignal } : {}),
  };
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

function cleanupTimers(): void {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
}

async function withVirtualClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME_MS);
  try {
    return await run();
  } finally {
    cleanupTimers();
  }
}

function assertAbortTimeout(outcome: Outcome, canceled: boolean, tag: string): void {
  expect(outcome.ok, tag).toBe(false);
  if (outcome.ok) return;
  expect(outcome.name, tag).toBe(canceled ? "AbortError" : "TimeoutError");
  expect(outcome.code, tag).toBe(ErrorCodes.FETCH_TIMEOUT);
  expect(outcome.message, tag).toContain(canceled ? "取消" : "超时");
  expect(outcome.message, tag).not.toContain(canceled ? "超时" : "取消");
}

function assertFailure(plan: Plan, outcome: Outcome, tag: string): void {
  expect(outcome.ok, tag).toBe(false);
  if (outcome.ok) return;
  if (plan.outcome === "timeout" || plan.outcome === "canceled") {
    assertAbortTimeout(outcome, plan.outcome === "canceled", tag);
    return;
  }
  if (plan.outcome === "too_large") {
    expect(outcome.code, tag).toBe(ErrorCodes.FETCH_TOO_LARGE);
    return;
  }
  expect(outcome.code, tag).toBe(ErrorCodes.FETCH_NETWORK);
  expect(outcome.message, tag).toBe("网络请求失败");
  expect(outcome.message, tag).not.toContain("secret");
}

function assertCalls(spec: ChainSpec, plan: Plan, state: StubState): void {
  const tag = JSON.stringify(spec);
  const calls = state.calls;
  expect(calls.length, tag).toBeGreaterThan(0);
  if (plan.outcome === "canceled") {
    const full = fullChainUrls(spec);
    expect(calls.length, tag).toBeLessThanOrEqual(full.length);
    calls.forEach((call, index) => expect(call.url, tag).toBe(full[index]));
  } else expect(calls.map((call) => call.url), tag).toEqual(plan.calls);
  for (const call of calls) {
    expect(call.signal, tag).toBeInstanceOf(AbortSignal);
    expect(call.at, tag).toBeLessThan(spec.timeoutBase);
    if (plan.outcome === "canceled") expect(call.at, tag).toBeLessThanOrEqual(plan.time);
  }
  const aborted = plan.outcome === "timeout" || plan.outcome === "canceled";
  expect(calls[calls.length - 1]!.signal?.aborted, tag).toBe(aborted);
}

function assertChain(spec: ChainSpec, plan: Plan, outcome: Outcome, state: StubState, host: AbortController, request: AbortController): void {
  const tag = JSON.stringify(spec);
  assertCalls(spec, plan, state);
  const strict = plan.doneTimes.filter((time) => time < plan.time).length;
  const inclusive = plan.doneTimes.filter((time) => time <= plan.time).length;
  expect(state.redirectCancels, tag).toBeGreaterThanOrEqual(strict);
  expect(state.redirectCancels, tag).toBeLessThanOrEqual(inclusive);
  expect(state.finalCanceled, tag).toBe(plan.cancelBody);
  if (plan.outcome === "ok") {
    expect(outcome.ok, tag).toBe(true);
    if (outcome.ok) {
      expect(outcome.status, tag).toBe(plan.status);
      expect(outcome.text, tag).toBe(plan.body);
      expect(outcome.url, tag).toBe(plan.finalUrl);
      expect(outcome.redirected, tag).toBe(plan.redirected);
    }
  } else assertFailure(plan, outcome, tag);
  expect(vi.getTimerCount(), `定时器未清理: ${tag}`).toBe(0);
  const canceled = plan.outcome === "canceled";
  expect(host.signal.aborted, tag).toBe(spec.signalMode === "host" && canceled);
  expect(request.signal.aborted, tag).toBe(spec.signalMode === "request" && canceled);
}

function runChain(spec: ChainSpec): Promise<void> {
  return withVirtualClock(async () => {
    const { state, stub } = createStub(spec, Date.now());
    vi.stubGlobal("fetch", stub.fetch);
    const host = new AbortController();
    const request = new AbortController();
    const http = bindHttp(settingsFor(spec.timeoutBase, spec.timeoutMode, spec.maxBytes), host.signal);
    const plan = planChain(spec);
    const tracked = track(http.request(START_URL, requestOptions(spec, request.signal)));
    await vi.advanceTimersByTimeAsync(0);
    if (plan.outcome === "canceled") {
      await vi.advanceTimersByTimeAsync(plan.time);
      if (!tracked.settled()) {
        if (spec.signalMode === "request") request.abort();
        else host.abort();
        await vi.advanceTimersByTimeAsync(0);
      }
    } else await vi.advanceTimersByTimeAsync(spec.timeoutBase);
    await vi.advanceTimersByTimeAsync(0);
    expect(tracked.settled(), `请求应按模型结束: ${JSON.stringify(spec)}`).toBe(true);
    assertChain(spec, plan, await readOutcome(await tracked.promise), state, host, request);
  });
}

function runPreAbort(spec: ChainSpec): Promise<void> {
  return withVirtualClock(async () => {
    const stub = makeFetchStub(() => { throw new Error("预取消请求不应访问网络"); });
    vi.stubGlobal("fetch", stub.fetch);
    const host = new AbortController();
    const request = new AbortController();
    if (spec.signalMode === "host-pre") host.abort();
    else request.abort();
    const http = bindHttp(settingsFor(spec.timeoutBase, spec.timeoutMode, spec.maxBytes), host.signal);
    const options = requestOptions(spec, request.signal);
    if (spec.signalMode === "request-pre") options.signal = request.signal;
    const outcome = await capture(http.request(START_URL, options));
    const tag = JSON.stringify(spec);
    assertAbortTimeout(outcome, true, tag);
    expect(stub.calls.length, tag).toBe(0);
    expect(vi.getTimerCount(), tag).toBe(0);
    expect(host.signal.aborted, tag).toBe(spec.signalMode === "host-pre");
    expect(request.signal.aborted, tag).toBe(spec.signalMode === "request-pre");
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function lateCancelAt(spec: LateSpec): number | undefined {
  return spec.cause === "timeout"
    ? undefined
    : cancelAtTime(spec.timeoutBase, spec.cancelOffset);
}

async function finishLate(late: ReturnType<typeof deferred<Response>>, spec: LateSpec, onCancel: () => void): Promise<void> {
  if (spec.lateMode === "respond") {
    late.resolve(responseWithStream(undefined, {
      headers: { "Content-Type": "text/plain" },
      chunks: [{ text: "late-body" }], hang: true, onCancel,
    }));
  } else late.reject(new Error("late reject secret /private"));
  await flush();
}

function abortOwner(cause: LateSpec["cause"], host: AbortController, request: AbortController): void {
  if (cause === "host") host.abort();
  else request.abort();
}

async function executeLate(spec: LateSpec): Promise<LateRun> {
  return withVirtualClock(async () => {
    const late = deferred<Response>();
    let calls = 0;
    let lateCanceled = false;
    const stub = makeFetchStub((url) => {
      calls += 1;
      if (calls === 1) return late.promise;
      if (!url.endsWith("/fresh")) throw new Error(`意外地址 ${url}`);
      return new Response("fresh-ok", { status: 200 });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const host = new AbortController();
    const request = new AbortController();
    const settings = settingsFor(spec.timeoutBase, "settings", 64);
    const options = spec.cause === "request" ? { signal: request.signal } : {};
    const tracked = track(bindHttp(settings, host.signal).request(`${ORIGIN_A}/late`, options));
    const cancelAt = lateCancelAt(spec);
    await vi.advanceTimersByTimeAsync(cancelAt ?? spec.timeoutBase);
    if (cancelAt !== undefined && !tracked.settled()) {
      abortOwner(spec.cause, host, request);
      await vi.advanceTimersByTimeAsync(0);
    }
    await flush();
    expect(tracked.settled(), JSON.stringify(spec)).toBe(true);
    const first = await readOutcome(await tracked.promise);
    expect(stub.calls[0]!.init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount(), "首次请求结束后不应遗留计时器").toBe(0);
    await finishLate(late, spec, () => { lateCanceled = true; });
    expect(vi.getTimerCount(), "迟到响应处理后不应遗留计时器").toBe(0);
    const fresh = track(bindHttp(settings, new AbortController().signal).request(`${ORIGIN_A}/fresh`));
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.settled(), "新请求应立即结束").toBe(true);
    const freshOutcome = await readOutcome(await fresh.promise);
    return {
      first, lateCanceled, freshText: freshOutcome.ok ? freshOutcome.text : "", calls,
      timers: vi.getTimerCount(), hostAborted: host.signal.aborted,
      requestAborted: request.signal.aborted,
    };
  });
}

function assertLate(spec: LateSpec, run: LateRun): void {
  const tag = JSON.stringify(spec);
  const canceled = spec.cause !== "timeout";
  assertAbortTimeout(run.first, canceled, tag);
  if (spec.lateMode === "respond") expect(run.lateCanceled, tag).toBe(true);
  expect(run.freshText, tag).toBe("fresh-ok");
  expect(run.calls, tag).toBe(2);
  expect(run.timers, `定时器未清理: ${tag}`).toBe(0);
  expect(run.hostAborted, tag).toBe(spec.cause === "host");
  expect(run.requestAborted, tag).toBe(spec.cause === "request");
}

afterEach(cleanupTimers);

describe("插件公共 HTTP fuzz：多跳故障、整次期限、取消、上限与迟到释放", () => {
  it.skipIf(!ACTIVE)("plugin.http", { timeout: 30_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(chainArb, lateArb, async (chain, late) => {
        if (chain.signalMode === "host-pre" || chain.signalMode === "request-pre") {
          await runPreAbort(chain);
        } else {
          await runChain(chain);
        }
        assertLate(late, await executeLate(late));
      }),
      FUZZ.options,
    );
  });
});
