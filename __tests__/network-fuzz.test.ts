import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { directFetch } from "../src/fetch/direct.js";
import { createFlareSolverrClient } from "../src/fetch/flaresolverr.js";
import { searchSearxng } from "../src/search/searxng.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";
import { directDeps, flareSolverrDeps, makeSettings } from "./helpers/settings.js";
import {
  delayWithSignal,
  hangUntilAbort,
  makeFetchStub,
  responseWithStream,
} from "./helpers/network.js";

type FaultKind =
  | "success"
  | "slow_headers"
  | "hang_headers"
  | "slow_body"
  | "hang_body"
  | "reject_headers"
  | "break_body"
  | "malformed"
  | "http_error";

interface Scenario {
  timeoutMs: number;
  kind: FaultKind;
  headerPct: number;
  bodyPct: number;
  errorPct: number;
  status: number;
  message: string;
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  timeoutMs: fc.integer({ min: 20, max: 80 }),
  kind: fc.constantFrom<FaultKind>(
    "success",
    "slow_headers",
    "hang_headers",
    "slow_body",
    "hang_body",
    "reject_headers",
    "break_body",
    "malformed",
    "http_error",
  ),
  headerPct: fc.integer({ min: 0, max: 99 }),
  bodyPct: fc.integer({ min: 0, max: 99 }),
  errorPct: fc.integer({ min: 0, max: 99 }),
  status: fc.constantFrom(400, 404, 429, 500, 503),
  message: fc.string({ minLength: 1, maxLength: 24 }),
});

type Target = "searxng" | "direct" | "flaresolverr";

const JSON_HEADERS = { "Content-Type": "application/json" };
const OK_FLARE_BODY = JSON.stringify({
  status: "ok",
  solution: { url: "https://target.example/", status: 200, response: "<html><body>ok</body></html>" },
});
const OK_SEARXNG_BODY = JSON.stringify({
  results: [{ url: "https://ok.example/a", title: "A" }],
});
const OK_HTML_BODY = "<html><body>direct-ok</body></html>";

function splitPayload(target: Target): { headers: Record<string, string>; first: string; second: string } {
  const payload =
    target === "searxng" ? OK_SEARXNG_BODY : target === "flaresolverr" ? OK_FLARE_BODY : OK_HTML_BODY;
  const cut = Math.max(1, Math.floor(payload.length / 2));
  return {
    headers: target === "direct" ? { "Content-Type": "text/html" } : JSON_HEADERS,
    first: payload.slice(0, cut),
    second: payload.slice(cut),
  };
}

interface ScenarioDurations {
  timeout: number;
  headerDelay: number;
  bodyDelay: number;
  errorDelay: number;
}

function scenarioDurations(scenario: Scenario): ScenarioDurations {
  const timeout = scenario.timeoutMs;
  const headerDelay = Math.floor((timeout * scenario.headerPct) / 400);
  const bodyDelay = Math.floor((timeout * scenario.bodyPct) / 400);
  const errorDelay = Math.floor((timeout * scenario.errorPct) / 300);
  return { timeout, headerDelay, bodyDelay, errorDelay };
}

interface ScenarioContext extends ScenarioDurations {
  target: Target;
  scenario: Scenario;
  signal: AbortSignal | null | undefined;
  headers: Record<string, string>;
  first: string;
  second: string;
}

type ScenarioResponseHandler = (ctx: ScenarioContext) => Response | Promise<Response>;

const SCENARIO_RESPONSE_HANDLERS: Record<FaultKind, ScenarioResponseHandler> = {
  success: (ctx) =>
    delayWithSignal(
      ctx.headerDelay,
      () =>
        responseWithStream(ctx.signal, {
          headers: ctx.headers,
          chunks: [
            { text: ctx.first },
            { text: ctx.second, delayMs: ctx.bodyDelay },
          ],
        }),
      ctx.signal,
    ),
  slow_headers: (ctx) =>
    delayWithSignal(
      ctx.timeout + 1 + ctx.headerDelay,
      () =>
        responseWithStream(ctx.signal, {
          headers: ctx.headers,
          chunks: [{ text: ctx.first }, { text: ctx.second }],
        }),
      ctx.signal,
    ),
  hang_headers: (ctx) => hangUntilAbort(ctx.signal),
  slow_body: (ctx) =>
    Promise.resolve(
      responseWithStream(ctx.signal, {
        headers: ctx.headers,
        chunks: [{ text: ctx.first }],
        closeDelayMs: ctx.timeout + 1 + ctx.bodyDelay,
      }),
    ),
  hang_body: (ctx) =>
    Promise.resolve(
      responseWithStream(ctx.signal, {
        headers: ctx.headers,
        chunks: [{ text: ctx.first }],
        hang: true,
      }),
    ),
  reject_headers: (ctx) =>
    delayWithSignal(
      ctx.headerDelay,
      () => {
        throw new Error(ctx.scenario.message);
      },
      ctx.signal,
    ),
  break_body: (ctx) =>
    Promise.resolve(
      responseWithStream(ctx.signal, {
        headers: ctx.headers,
        chunks: [{ text: ctx.first }],
        error: { delayMs: ctx.errorDelay, error: new TypeError(ctx.scenario.message) },
      }),
    ),
  malformed: (ctx) =>
    delayWithSignal(
      ctx.headerDelay,
      () =>
        new Response(ctx.target === "direct" ? OK_HTML_BODY : "<not-json>", {
          status: 200,
          headers: ctx.target === "direct" ? { "Content-Type": "text/html" } : JSON_HEADERS,
        }),
      ctx.signal,
    ),
  http_error: (ctx) =>
    delayWithSignal(
      ctx.headerDelay,
      () => new Response("upstream error", { status: ctx.scenario.status, headers: { "Content-Type": "text/plain" } }),
      ctx.signal,
    ),
};

function installScenarioFetch(target: Target, scenario: Scenario): void {
  const durations = scenarioDurations(scenario);
  const { headers, first, second } = splitPayload(target);

  const stub = makeFetchStub((_url, init) => {
    const context: ScenarioContext = {
      target,
      scenario,
      signal: init.signal,
      headers,
      first,
      second,
      ...durations,
    };
    return SCENARIO_RESPONSE_HANDLERS[scenario.kind](context);
  });
  vi.stubGlobal("fetch", stub.fetch);
}

type AdvanceHandler = (durations: ScenarioDurations) => number;

const VIRTUAL_ADVANCE_HANDLERS: Record<FaultKind, AdvanceHandler> = {
  success: (durations) => durations.headerDelay + durations.bodyDelay + 1,
  slow_headers: (durations) => durations.timeout,
  hang_headers: (durations) => durations.timeout,
  slow_body: (durations) => durations.timeout,
  hang_body: (durations) => durations.timeout,
  reject_headers: (durations) => durations.headerDelay + 1,
  malformed: (durations) => durations.headerDelay + 1,
  http_error: (durations) => durations.headerDelay + 1,
  break_body: (durations) => durations.errorDelay + 1,
};

function virtualAdvanceFor(scenario: Scenario): number {
  return VIRTUAL_ADVANCE_HANDLERS[scenario.kind](scenarioDurations(scenario));
}

interface Outcome {
  ok: boolean;
  kind: string;
}

async function runTarget(target: Target, scenario: Scenario): Promise<Outcome> {
  vi.useFakeTimers();
  try {
    installScenarioFetch(target, scenario);
    let promise: Promise<Outcome>;
    if (target === "searxng") {
      promise = searchSearxng("http://searx.test", scenario.timeoutMs, { query: "fuzz" }).then((r) =>
        r.ok ? { ok: true, kind: "ok" } : { ok: false, kind: r.error.kind },
      );
    } else if (target === "direct") {
      const deps = directDeps(makeSettings({
        fetch: {
          timeout_ms: scenario.timeoutMs,
          max_bytes: 65536,
          max_download_bytes: 65536,
          block_private_ips: false,
        },
      }));
      promise = directFetch(deps, "http://example.test/").then((r) =>
        r.ok ? { ok: true, kind: "ok" } : { ok: false, kind: r.errorKind ?? "unknown" },
      );
    } else {
      const deps = flareSolverrDeps(makeSettings({
        fetch: { block_private_ips: false },
        flaresolverr: { url: "http://flare.test", timeout_ms: scenario.timeoutMs, max_concurrent: 1 },
      }));
      const client = createFlareSolverrClient(deps);
      promise = client.requestGet("https://target.example/").then((r) =>
        r.ok ? { ok: true, kind: "ok" } : { ok: false, kind: r.errorKind ?? "unknown" },
      );
    }

    let settled = false;
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(virtualAdvanceFor(scenario));
    await Promise.resolve();
    if (!settled) {
      throw new Error(`场景在虚拟时钟内未结束: ${JSON.stringify(scenario)}`);
    }
    const outcome = await promise;
    expect(vi.getTimerCount(), `定时器未清理: ${JSON.stringify(scenario)}`).toBe(0);
    return outcome;
  } finally {
    vi.clearAllTimers();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

type ExpectedKindHandler = (target: Target) => string;

const EXPECTED_KIND_HANDLERS: Record<FaultKind, ExpectedKindHandler> = {
  success: () => "ok",
  slow_headers: () => "timeout",
  hang_headers: () => "timeout",
  slow_body: () => "timeout",
  hang_body: () => "timeout",
  reject_headers: () => "network",
  break_body: () => "network",
  malformed: (target) => (target === "direct" ? "ok" : "invalid_json"),
  http_error: () => "http",
};

function expectedKind(target: Target, scenario: Scenario): string {
  return EXPECTED_KIND_HANDLERS[scenario.kind](target);
}

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("网络故障 fuzz：随机故障序列下的分类、预算与定时器清理", () => {
  for (const target of ["searxng", "direct", "flaresolverr"] as const) {
    const id = `network.${target}`;
    it.skipIf(!isFuzzPropertyEnabled(id))(id, async () => {
      await fc.assert(
        fc.asyncProperty(scenarioArb, async (scenario) => {
          const outcome = await runTarget(target, scenario);
          expect(outcome.kind, JSON.stringify(scenario)).toBe(expectedKind(target, scenario));
        }),
        loadFuzzConfig(id).options,
      );
    });
  }
});
