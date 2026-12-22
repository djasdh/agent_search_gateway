import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { closeGatewayRuntime, createServer } from "../src/server.js";
import {
  createSearchService,
  type SearchMetrics,
  type SearchOutcome,
  type SearchService,
  type SingleSourceResult,
} from "../src/search/service.js";
import type { Settings } from "../src/settings/index.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { createSilentLogger } from "./helpers/logger.js";
import {
  delayWithSignal,
  hangUntilAbort,
  makeFetchStub,
  type FetchCall,
} from "./helpers/network.js";
import {
  deepMerge,
  makeSecrets,
  makeSettings,
  searchServiceDeps,
  type DeepPartial,
} from "./helpers/settings.js";

const silentLogger = createSilentLogger();
const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };
const JSON_HEADERS = { "Content-Type": "application/json" };
const EXA_ID = "gateway.search:exa";
const WEB_ID = "web";
const T1_SOURCE_TIMEOUT_MS = 1_000;
const T1_REQUEST_TIMEOUT_MS = 5_000;

type WireHandler = (url: string, init: RequestInit) => Response | Promise<Response>;
type FaultName = "rate_limited" | "quota_exhausted" | "authentication" | "timeout" | "network" | "unavailable";

interface Harness {
  svc: SearchService;
  calls: FetchCall[];
  metrics: SearchMetrics[];
  settings: Settings;
}

interface FailureContract {
  code: string;
  category: string;
  hint: RegExp;
  forbidden?: RegExp;
}

interface ClassificationCase extends FailureContract {
  label: string;
  sourceId: string;
  wire: (signal: AbortSignal | null) => Response | Promise<Response>;
}

function jsonRaw(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

function configResponse(): Response {
  return jsonRaw({
    engines: [{ name: "mock", enabled: true }],
    categories: ["general", "news"],
  });
}

function isConfigUrl(url: string): boolean {
  try {
    return new URL(url).pathname === "/config";
  } catch {
    return false;
  }
}

function nonConfigCalls(calls: readonly FetchCall[]): FetchCall[] {
  return calls.filter((call) => !isConfigUrl(call.url));
}

function hitResponse(title = "Fresh Hit"): Response {
  return jsonRaw({
    results: [{
      url: `https://result.example/${encodeURIComponent(title)}`,
      title,
      content: `${title} content`,
      highlights: [`${title} content`],
      engine: "mock",
      score: 0.8,
    }],
  });
}

function baseSettings(overrides: DeepPartial<Settings> = {}): Settings {
  const base: DeepPartial<Settings> = {
    rerank: { enabled: false, engine_boost: {} },
    search: {
      max_concurrent: 4,
      request_timeout_ms: 2000,
      sources: {
        web: { type: "searxng", url: "http://web.test", timeout_ms: 5000 },
      },
      exa: { enabled: true, timeout_ms: 40, quota: { limit: -1 } },
    },
  };
  return makeSettings(deepMerge(base, overrides));
}

function createHarness(
  handler: WireHandler,
  overrides: DeepPartial<Settings> = {},
  settings = baseSettings(overrides),
): Harness {
  const stub = makeFetchStub((url, init) => {
    if (isConfigUrl(url)) return configResponse();
    return handler(url, init);
  });
  vi.stubGlobal("fetch", stub.fetch);
  const secrets = makeSecrets({ search: { exa: { api_key: "exa-test-key" } } });
  const metrics: SearchMetrics[] = [];
  const svc = createSearchService(
    searchServiceDeps(settings, secrets),
    domainFilter,
    silentLogger,
    { metricsSink: (metric) => metrics.push(metric) },
  );
  return { svc, calls: stub.calls, metrics, settings };
}

function normalizedOutcome(outcome: SearchOutcome) {
  return {
    ok: outcome.ok,
    code: outcome.code,
    text: outcome.text.replace(/\d+(?:\.\d+)?\s*ms/g, "<ms>"),
  };
}

function expectFailure(outcome: SearchOutcome, contract: FailureContract): void {
  expect(outcome.ok).toBe(false);
  expect(outcome.code).toBe(contract.code);
  expect(outcome.text.startsWith(`[${contract.code}]`)).toBe(true);
  expect(outcome.text).toContain(contract.category);
  expect(outcome.text).toMatch(contract.hint);
  if (contract.forbidden) expect(outcome.text).not.toMatch(contract.forbidden);
}

function expectSingleFailure(single: SingleSourceResult, contract: FailureContract): void {
  expect(single.ok).toBe(false);
  expect(single.code).toBe(contract.code);
  expect(single.metric.called).toBe(true);
  expect(single.metric.error).toMatchObject({ category: contract.category });
}

const EXA_FAULTS: Record<
  FaultName,
  FailureContract & {
    respond: (signal: AbortSignal | null) => Response | Promise<Response>;
    retrySeconds?: number;
  }
> = {
  rate_limited: {
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "rate_limited",
    hint: /稍后|重试/,
    retrySeconds: 30,
    respond: () =>
      jsonRaw({ error: "rate limited", tag: "RATE_LIMIT_EXCEEDED" }, 429, { "Retry-After": "30" }),
  },
  quota_exhausted: {
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "quota_exhausted",
    hint: /额度|余额|套餐/,
    respond: () => jsonRaw({ error: "No more credits", tag: "NO_MORE_CREDITS" }, 402),
  },
  authentication: {
    code: ErrorCodes.SEARCH_AUTH_REQUIRED,
    category: "authentication",
    hint: /凭据|登录/,
    respond: () => jsonRaw({ error: "unauthorized" }, 401),
  },
  timeout: {
    code: ErrorCodes.SEARCH_TIMEOUT,
    category: "timeout",
    hint: /重试|超时/,
    respond: (signal) => hangUntilAbort(signal),
  },
  network: {
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "network",
    hint: /稍后|重试/,
    respond: () => Promise.reject(new TypeError("fetch failed: ECONNREFUSED")),
  },
  unavailable: {
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "unavailable",
    hint: /稍后|重试/,
    respond: () => jsonRaw({ error: "upstream unavailable" }, 503),
  },
};

const EXA_FAULT_NAMES = Object.keys(EXA_FAULTS) as FaultName[];

function t1Overrides(): DeepPartial<Settings> {
  return {
    search: {
      request_timeout_ms: T1_REQUEST_TIMEOUT_MS,
      exa: { timeout_ms: T1_SOURCE_TIMEOUT_MS },
    },
  };
}

interface T1Wire {
  handler: WireHandler;
  faults: readonly FaultName[];
  faultStarts: readonly Promise<void>[];
  successStarted: Promise<void>;
  releaseSuccess: () => void;
}

function makeT1Wire(faults: readonly FaultName[]): T1Wire {
  let cursor = 0;
  const startGates = faults.map(() => gate());
  const successStart = gate();
  const success = deferred<Response>();
  const handler: WireHandler = (_url, init) => {
    const index = cursor;
    cursor += 1;
    if (index < faults.length) {
      startGates[index]!.release();
      return EXA_FAULTS[faults[index]!]!.respond(init.signal ?? null);
    }
    successStart.release();
    return success.promise;
  };
  return {
    handler,
    faults,
    faultStarts: startGates.map((item) => item.promise),
    successStarted: successStart.promise,
    releaseSuccess: () => success.resolve(hitResponse("Fresh Hit")),
  };
}

async function runT1Fault(
  harness: Harness,
  wire: T1Wire,
  index: number,
  query: string,
): Promise<SearchOutcome> {
  const pending = harness.svc.search({ query, categories: "general", engines: EXA_ID });
  await wire.faultStarts[index]!;
  if (wire.faults[index] === "timeout") {
    await vi.advanceTimersByTimeAsync(T1_SOURCE_TIMEOUT_MS);
  }
  return await pending;
}

async function runT1Success(
  harness: Harness,
  wire: T1Wire,
  query: string,
  expectedCalls: number,
): Promise<SearchOutcome> {
  const pending = harness.svc.search({ query, categories: "general", engines: EXA_ID });
  await wire.successStarted;
  expect(nonConfigCalls(harness.calls)).toHaveLength(expectedCalls);
  wire.releaseSuccess();
  return await pending;
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const NON_PERSISTENT_EXA_FAULTS = EXA_FAULT_NAMES.filter(
  (name) => name !== "rate_limited" && name !== "quota_exhausted",
);

function persistentFeedback(faultName: FaultName):
  | { skipReason: "rate_limited" | "quota_exhausted"; waitMs: number }
  | undefined {
  if (faultName === "rate_limited") return { skipReason: "rate_limited", waitMs: 30_000 };
  if (faultName === "quota_exhausted") {
    return { skipReason: "quota_exhausted", waitMs: 86_400_000 };
  }
  return undefined;
}

async function runBlockedThenWait(
  history: Harness,
  persistent: { skipReason: "rate_limited" | "quota_exhausted"; waitMs: number },
  expectedTime: number,
): Promise<number> {
  const blockedPending = history.svc.search({
    query: "history blocked",
    categories: "general",
    engines: EXA_ID,
  });
  await vi.advanceTimersByTimeAsync(0);
  const blocked = await blockedPending;
  expect(blocked.ok).toBe(false);
  expect(blocked.code).toBe(ErrorCodes.SEARCH_UPSTREAM);
  expect(blocked.text).toContain("已跳过");
  expect(nonConfigCalls(history.calls)).toHaveLength(1);
  expect(history.metrics.at(-1)?.sourceMetrics?.[0]).toMatchObject({
    sourceId: EXA_ID,
    called: false,
    status: "skipped",
    skipReason: persistent.skipReason,
  });
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(persistent.waitMs);
  return expectedTime + persistent.waitMs;
}

async function runPersistentPhase(
  history: Harness,
  faultName: FaultName,
  expectedTime: number,
): Promise<number> {
  const persistent = persistentFeedback(faultName);
  if (persistent === undefined) return expectedTime;
  const finalTime = await runBlockedThenWait(history, persistent, expectedTime);
  expect(performance.now()).toBe(finalTime);
  return finalTime;
}

describe("T1 历史无关：固定预算虚拟时钟与可控事件序列", () => {
  it.each(EXA_FAULT_NAMES)("A=%s 后固定预算下 B 按新状态语义出站或冷却后恢复，且与新实例运行 B 等价", async (faultName) => {
    vi.useFakeTimers();
    const contract = EXA_FAULTS[faultName];
    const wire = makeT1Wire([faultName]);
    const history = createHarness(wire.handler, t1Overrides());
    const startedAt = performance.now();

    const failed = await runT1Fault(history, wire, 0, "history A");
    expectFailure(failed, contract);
    if (contract.retrySeconds !== undefined) {
      expect(failed.text).toMatch(new RegExp(`${contract.retrySeconds}\\s*(?:秒|s)`));
    }
    const expectedTime = faultName === "timeout"
      ? startedAt + T1_SOURCE_TIMEOUT_MS
      : startedAt;
    expect(performance.now()).toBe(expectedTime);
    expect(nonConfigCalls(history.calls)).toHaveLength(1);
    expect(history.metrics.at(-1)?.sourceMetrics?.[0]).toMatchObject({
      sourceId: EXA_ID,
      called: true,
    });
    expect(vi.getTimerCount()).toBe(0);

    const finalTime = await runPersistentPhase(history, faultName, expectedTime);

    const next = await runT1Success(history, wire, "history B", 2);
    expect(next.ok, next.text).toBe(true);
    expect(next.text).toContain("Fresh Hit");
    expect(performance.now()).toBe(finalTime);
    expect(history.metrics.at(-1)?.sourceMetrics?.[0]).toMatchObject({
      sourceId: EXA_ID,
      called: true,
      status: "success",
    });
    expect(vi.getTimerCount()).toBe(0);

    const freshWire = makeT1Wire([]);
    const fresh = createHarness(freshWire.handler, t1Overrides());
    const baseline = await runT1Success(fresh, freshWire, "history B", 1);
    expect(normalizedOutcome(next)).toEqual(normalizedOutcome(baseline));
    expect(performance.now()).toBe(finalTime);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("非冷却故障随机历史不改变最终成功：每步真实出站并保留终态，最终与新实例一致", async () => {
    const histories = fc.array(
      fc.constantFrom(...NON_PERSISTENT_EXA_FAULTS),
      { minLength: 1, maxLength: 3 },
    );
    await fc.assert(
      fc.asyncProperty(histories, async (history) => {
        vi.useFakeTimers();
        try {
          const wire = makeT1Wire(history);
          const harness = createHarness(wire.handler, t1Overrides());
          let expectedTime = performance.now();
          for (let index = 0; index < history.length; index += 1) {
            const faultName = history[index]!;
            const failed = await runT1Fault(harness, wire, index, `history step ${index}`);
            expectFailure(failed, EXA_FAULTS[faultName]);
            if (faultName === "timeout") expectedTime += T1_SOURCE_TIMEOUT_MS;
            expect(performance.now()).toBe(expectedTime);
            expect(harness.metrics.at(-1)?.sourceMetrics?.[0]).toMatchObject({
              sourceId: EXA_ID,
              called: true,
            });
            expect(vi.getTimerCount()).toBe(0);
          }
          const final = await runT1Success(
            harness,
            wire,
            "history final",
            history.length + 1,
          );
          expect(final.ok, final.text).toBe(true);
          expect(final.text).toContain("Fresh Hit");
          expect(performance.now()).toBe(expectedTime);
          expect(nonConfigCalls(harness.calls)).toHaveLength(history.length + 1);
          expect(harness.metrics).toHaveLength(history.length + 1);
          expect(harness.metrics.at(-1)?.sourceMetrics?.[0]).toMatchObject({
            sourceId: EXA_ID,
            called: true,
            status: "success",
          });
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          vi.clearAllTimers();
          vi.useRealTimers();
        }
      }),
      { seed: 20261218, numRuns: 12 },
    );
  });
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makePermutationWire(faults: Readonly<Record<"web" | "exa", "timeout" | "network">>) {
  const calls: string[] = [];
  const events: string[] = [];
  const arrived = deferred<void>();
  const gates = { web: gate(), exa: gate() };
  const handler: WireHandler = (url) => {
    const key = url.startsWith("https://api.exa.ai") ? "exa" : "web";
    calls.push(key);
    if (calls.length === 2) arrived.resolve();
    return gates[key].promise.then(() => {
      events.push(key);
      if (faults[key] === "network") throw new TypeError("fetch failed: ECONNREFUSED");
      return jsonRaw({ error: "gateway timeout" }, 504);
    });
  };
  return { handler, calls, events, arrived, gates };
}

async function settleGates(
  order: "web-first" | "exa-first",
  gates: { web: { release: () => void }; exa: { release: () => void } },
): Promise<void> {
  const [first, second] = order === "web-first" ? ["web", "exa"] as const : ["exa", "web"] as const;
  gates[first].release();
  await Promise.resolve();
  await Promise.resolve();
  gates[second].release();
}

describe("T2 来源置换：错误码与逐源原因不随适配器或完成顺序变化", () => {
  const permutations = [
    { webFault: "timeout", exaFault: "network", order: "web-first" },
    { webFault: "timeout", exaFault: "network", order: "exa-first" },
    { webFault: "network", exaFault: "timeout", order: "web-first" },
    { webFault: "network", exaFault: "timeout", order: "exa-first" },
  ] as const;

  it.each(permutations)(
    "web=$webFault, exa=$exaFault, $order → SEARCH_UPSTREAM 且逐源原因不丢",
    async ({ webFault, exaFault, order }) => {
      const wire = makePermutationWire({ web: webFault, exa: exaFault });
      const harness = createHarness(wire.handler, {
        search: {
          routing: {
            categories: {
              general: { mode: "auto", resident: [WEB_ID, EXA_ID] },
            },
          },
        },
      });
      const pending = harness.svc.search({ query: "permutation", categories: "general" });
      await wire.arrived.promise;
      await settleGates(order, wire.gates);
      const result = await pending;

      expect(result.ok).toBe(false);
      expect(result.code).toBe(ErrorCodes.SEARCH_UPSTREAM);
      expect(result.text).toContain("timeout");
      expect(result.text).toContain("network");
      expect(result.text).toContain(WEB_ID);
      expect(result.text).toContain("Exa");
      expect(wire.events).toEqual(order === "web-first" ? ["web", "exa"] : ["exa", "web"]);
      expect(wire.calls).toHaveLength(2);
      const metrics = harness.metrics.at(-1)?.sourceMetrics ?? [];
      expect(metrics.find((item) => item.sourceId === WEB_ID)).toMatchObject({
        called: true,
        status: webFault === "timeout" ? "timeout" : "failed",
      });
      expect(metrics.find((item) => item.sourceId === EXA_ID)).toMatchObject({
        called: true,
        status: exaFault === "timeout" ? "timeout" : "failed",
      });
    },
  );

  it.each([
    { order: [WEB_ID, EXA_ID] as const },
    { order: [EXA_ID, WEB_ID] as const },
  ])("两源都超时（顺序 $order）→ SEARCH_TIMEOUT 且逐源原因不丢", async ({ order }) => {
    const harness = createHarness(
      (url) => (url.startsWith("https://api.exa.ai") ? jsonRaw({}, 504) : jsonRaw({}, 504)),
      {
        search: {
          routing: {
            categories: {
              general: { mode: "auto", resident: [...order] },
            },
          },
        },
      },
    );
    const result = await harness.svc.search({ query: "both timeout", categories: "general" });
    expect(result.ok).toBe(false);
    expect(result.code).toBe(ErrorCodes.SEARCH_TIMEOUT);
    expect(result.text).toContain("timeout");
    expect(result.text).toContain(WEB_ID);
    expect(result.text).toContain("Exa");
    expect(nonConfigCalls(harness.calls)).toHaveLength(2);
    const metrics = harness.metrics.at(-1)?.sourceMetrics ?? [];
    expect(metrics.find((item) => item.sourceId === WEB_ID)).toMatchObject({
      called: true,
      status: "timeout",
    });
    expect(metrics.find((item) => item.sourceId === EXA_ID)).toMatchObject({
      called: true,
      status: "timeout",
    });
  });
});

describe("T4 截止与取消边界", () => {
  const boundaries = [
    { releaseMs: 999, succeeds: true },
    { releaseMs: 1000, succeeds: false },
    { releaseMs: 1001, succeeds: false },
  ];

  it.each(boundaries)("预算 1000ms 在 $releaseMs ms 放行：仅 999ms 成功，逾期迟到成功不覆盖终态", async ({ releaseMs, succeeds }) => {
    vi.useFakeTimers();
    const harness = createHarness(
      () => new Promise<Response>((resolve) => {
        setTimeout(() => resolve(hitResponse("Boundary Hit")), releaseMs);
      }),
      {
        search: {
          request_timeout_ms: 1000,
          sources: { web: { timeout_ms: 5000 } },
          routing: { categories: { general: { mode: "explicit", rotating: [WEB_ID], fanout: 1 } } },
        },
      },
    );
    const pending = harness.svc.search({ query: `boundary ${releaseMs}`, categories: "general" });
    await vi.advanceTimersByTimeAsync(releaseMs);
    const result = await pending;

    if (succeeds) {
      expect(result.ok, result.text).toBe(true);
      expect(result.text).toContain("Boundary Hit");
    } else {
      expect(result.ok).toBe(false);
      expect(result.code).toBe(ErrorCodes.SEARCH_TIMEOUT);
      expect(result.text).not.toContain("Boundary Hit");
    }
    expect(nonConfigCalls(harness.calls)).toHaveLength(1);
    expect(harness.metrics.at(-1)?.sourceMetrics?.find((item) => item.sourceId === WEB_ID)).toMatchObject({
      called: true,
      status: succeeds ? "success" : "timeout",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("头后取消 A 再放行正文：A 只有取消终态且不再调度，并发 B 不受影响，新请求可完成", async () => {
    let aCalls = 0;
    const bodyControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const aHeaders = deferred<void>();
    const bStarted = deferred<void>();
    const harness = createHarness((url) => {
      const query = new URL(url).searchParams.get("q");
      if (query === "cancel B") {
        bStarted.resolve();
        return new Promise<Response>((resolve) => {
          setTimeout(() => resolve(hitResponse("B Hit")), 5);
        });
      }
      if (query !== "cancel A") return hitResponse("After Cancel Hit");
      aCalls += 1;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          bodyControllers.push(controller);
        },
      });
      aHeaders.resolve();
      return new Response(stream, { status: 200, headers: JSON_HEADERS });
    });
    const controller = new AbortController();
    const pendingA = harness.svc.search({
      query: "cancel A",
      categories: "general",
      engines: WEB_ID,
      signal: controller.signal,
    });
    const pendingB = harness.svc.search({
      query: "cancel B",
      categories: "general",
      engines: WEB_ID,
    });
    await Promise.all([aHeaders.promise, bStarted.promise]);
    const searchCallCount = () => nonConfigCalls(harness.calls).filter((call) => call.url.includes("/search?")).length;
    expect(searchCallCount()).toBe(2);
    controller.abort();
    const resultA = await pendingA;

    expect(resultA.ok).toBe(false);
    expect(resultA.text).toContain("取消");
    expect(aCalls).toBe(1);
    const metricA = harness.metrics.find((metric) => metric.query === "cancel A")!;
    expect(metricA.outcome).toBe("cancelled");
    expect(metricA.sourceMetrics?.[0]).toMatchObject({ called: true, status: "cancelled" });

    const body = JSON.stringify({
      results: [{ url: "https://web.example/late", title: "Late A", content: "late", engine: "mock", score: 0.9 }],
    });
    bodyControllers[0]!.enqueue(new TextEncoder().encode(body));
    bodyControllers[0]!.close();
    await delayWithSignal(5, () => undefined);
    expect(searchCallCount()).toBe(2);
    expect(harness.metrics.filter((metric) => metric.query === "cancel A")).toHaveLength(1);
    expect(harness.metrics.find((metric) => metric.query === "cancel A")?.sourceMetrics?.[0]).toMatchObject({
      called: true,
      status: "cancelled",
    });

    const resultB = await pendingB;
    expect(resultB.ok, resultB.text).toBe(true);
    expect(resultB.text).toContain("B Hit");
    const metricB = harness.metrics.find((metric) => metric.query === "cancel B")!;
    expect(metricB.outcome).toBe("success");
    expect(metricB.sourceMetrics?.[0]).toMatchObject({ called: true, status: "success", rawCount: 1 });

    const fresh = await harness.svc.search({ query: "after cancel", categories: "general", engines: WEB_ID });
    expect(fresh.ok, fresh.text).toBe(true);
    expect(fresh.text).toContain("After Cancel Hit");
    expect(searchCallCount()).toBe(3);
  });
});

const CLASSIFICATION_CASES: readonly ClassificationCase[] = [
  {
    label: "401",
    sourceId: WEB_ID,
    code: ErrorCodes.SEARCH_AUTH_REQUIRED,
    category: "authentication",
    hint: /凭据|登录/,
    wire: () => jsonRaw({ error: "unauthorized" }, 401),
  },
  {
    label: "403",
    sourceId: WEB_ID,
    code: ErrorCodes.SEARCH_AUTH_REQUIRED,
    category: "permission_denied",
    hint: /权限|套餐/,
    forbidden: /重新登录/,
    wire: () => jsonRaw({ error: "forbidden" }, 403),
  },
  {
    label: "429 Retry-After",
    sourceId: EXA_ID,
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "rate_limited",
    hint: /稍后|重试/,
    wire: () => jsonRaw({ error: "rate limited", tag: "RATE_LIMIT_EXCEEDED" }, 429, { "Retry-After": "30" }),
  },
  {
    label: "明确额度耗尽",
    sourceId: EXA_ID,
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "quota_exhausted",
    hint: /额度|余额|套餐/,
    wire: () => jsonRaw({ error: "No more credits", tag: "NO_MORE_CREDITS" }, 402),
  },
  {
    label: "504",
    sourceId: WEB_ID,
    code: ErrorCodes.SEARCH_TIMEOUT,
    category: "timeout",
    hint: /重试|超时/,
    wire: () => jsonRaw({ error: "gateway timeout" }, 504),
  },
  {
    label: "断连",
    sourceId: WEB_ID,
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "network",
    hint: /稍后|重试/,
    wire: () => Promise.reject(new TypeError("fetch failed: ECONNREFUSED")),
  },
  {
    label: "503",
    sourceId: WEB_ID,
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "unavailable",
    hint: /稍后|重试/,
    wire: () => jsonRaw({ error: "service unavailable" }, 503),
  },
  {
    label: "非法 JSON",
    sourceId: WEB_ID,
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "protocol_error",
    hint: /稍后|重试|响应/,
    wire: () => new Response("<html>not json</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  },
  {
    label: "畸形结构",
    sourceId: WEB_ID,
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "invalid_response",
    hint: /稍后|重试|响应|结果/,
    wire: () => jsonRaw({ results: "not-an-array" }, 200),
  },
  {
    label: "未映射 400",
    sourceId: EXA_ID,
    code: ErrorCodes.SEARCH_UPSTREAM,
    category: "unknown",
    hint: /稍后|重试/,
    wire: () => jsonRaw({ error: "unclassified upstream failure" }, 400),
  },
];

describe("单源与正式搜索的对外错误分类", () => {
  it.each(CLASSIFICATION_CASES)("$label → $category / $code，并保持单源诊断一致", async (spec) => {
    const wire = (_url: string, init: RequestInit) => spec.wire(init.signal ?? null);
    const formalHarness = createHarness(wire);
    const formal = await formalHarness.svc.search({
      query: "classification formal",
      categories: "general",
      engines: spec.sourceId,
    });
    expectFailure(formal, spec);

    // 独立状态实例验证单源入口的真实出站与诊断，避免前一次明确冷却影响分类契约。
    const singleHarness = createHarness(wire);
    const single = await singleHarness.svc.single({
      sourceId: spec.sourceId,
      query: "classification single",
      categories: "general",
    });
    expectSingleFailure(single, spec);
  });

  it("非法显式选源 → invalid_request / SEARCH_INVALID 且零出站", async () => {
    const harness = createHarness(() => jsonRaw({ result: [] }));
    const contract = {
      code: ErrorCodes.SEARCH_INVALID,
      category: "invalid_request",
      hint: /参数|源配置/,
    };
    const formal = await harness.svc.search({
      query: "invalid selection",
      categories: "general",
      engines: "missing-source",
    });
    expectFailure(formal, contract);

    const single = await harness.svc.single({
      sourceId: "missing-source",
      query: "invalid selection",
      categories: "general",
    });
    expect(single.ok).toBe(false);
    expect(single.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(harness.calls).toHaveLength(0);
  });

  it("MCP search 端口交付 isError、首段 [公开码]、标准类别与可行动提示", async () => {
    const root = mkdtempSync(join(tmpdir(), "asg-stateless-errors-"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    let wire: ClassificationCase["wire"] = CLASSIFICATION_CASES[0]!.wire;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (isConfigUrl(url)) return configResponse();
      return await wire(init.signal ?? null);
    }));
    const settings = baseSettings({
      source_state: { persistent: false },
      fetch: { download_dir: join(root, "downloads") },
      browser: { enabled: false },
      ad_filter: { enabled: false, level: "off" },
    });
    const secrets = makeSecrets({ search: { exa: { api_key: "exa-test-key" } } });
    try {
      for (const spec of CLASSIFICATION_CASES) {
        wire = spec.wire;
        // 每个分类用例独立建服务与内存状态，让明确冷却不污染后续分类契约。
        const server = await createServer(settings, secrets, silentLogger);
        const client = new Client({ name: "stateless-errors", version: "1" });
        const [outbound, inbound] = InMemoryTransport.createLinkedPair();
        try {
          await server.connect(inbound);
          await client.connect(outbound);
          const result = await client.callTool({
            name: "search",
            arguments: { query: "mcp classification", categories: ["general"], engines: [spec.sourceId] },
          });
          expect(result.isError).toBe(true);
          const content = result.content as Array<{ type: string; text?: string }>;
          const text = content[0]?.text ?? "";
          expect(text.startsWith(`[${spec.code}]`)).toBe(true);
          expect(text).toContain(spec.category);
          expect(text).toMatch(spec.hint);
        } finally {
          await client.close();
          await closeGatewayRuntime();
        }
      }
    } finally {
      cwd.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// unsupported 需要 MCP 工具缺失/能力协商协议事件；当前保留的 HTTP 搜索适配器无法用原始线响应表示，
// 由协议适配器契约测试覆盖，不用伪造结果冒充通过。
