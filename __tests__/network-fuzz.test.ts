import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { directFetch } from "../src/fetch/direct.js";
import { createFlareSolverrClient } from "../src/fetch/flaresolverr.js";
import { searchSearxng } from "../src/search/searxng.js";
import { isFuzzPropertyEnabled } from "./helpers/fuzz.js";
import { deepMerge, directDeps, flareSolverrDeps, makeSettings } from "./helpers/settings.js";
import {
  delayWithSignal,
  hangUntilAbort,
  makeFetchStub,
  responseWithStream,
} from "./helpers/network.js";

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
if (FUZZ_PATH && !process.env.FUZZ_SEED) {
  throw new Error("设置 FUZZ_PATH 重放时必须同时设置 FUZZ_SEED");
}
if (FUZZ_RUNS <= 0) {
  throw new Error("FUZZ_RUNS 必须大于 0");
}

const fuzzOptions = {
  seed: FUZZ_SEED,
  numRuns: FUZZ_RUNS,
  ...(FUZZ_PATH ? { path: FUZZ_PATH } : {}),
};

console.log(
  `[fuzz] seed=${FUZZ_SEED} numRuns=${FUZZ_RUNS}${FUZZ_PATH ? ` path=${FUZZ_PATH}` : ""}`,
);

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

function installScenarioFetch(target: Target, scenario: Scenario): void {
  const timeout = scenario.timeoutMs;
  const headerDelay = Math.floor((timeout * scenario.headerPct) / 400);
  const bodyDelay = Math.floor((timeout * scenario.bodyPct) / 400);
  const errorDelay = Math.floor((timeout * scenario.errorPct) / 300);
  const { headers, first, second } = splitPayload(target);

  const stub = makeFetchStub((_url, init) => {
    const signal = init.signal;
    switch (scenario.kind) {
      case "success":
        return delayWithSignal(
          headerDelay,
          () =>
            responseWithStream(signal, {
              headers,
              chunks: [
                { text: first },
                { text: second, delayMs: bodyDelay },
              ],
            }),
          signal,
        );
      case "slow_headers":
        return delayWithSignal(
          timeout + 1 + headerDelay,
          () => responseWithStream(signal, { headers, chunks: [{ text: first }, { text: second }] }),
          signal,
        );
      case "hang_headers":
        return hangUntilAbort(signal);
      case "slow_body":
        return Promise.resolve(
          responseWithStream(signal, {
            headers,
            chunks: [{ text: first }],
            closeDelayMs: timeout + 1 + bodyDelay,
          }),
        );
      case "hang_body":
        return Promise.resolve(
          responseWithStream(signal, {
            headers,
            chunks: [{ text: first }],
            hang: true,
          }),
        );
      case "reject_headers":
        return delayWithSignal(
          headerDelay,
          () => {
            throw new Error(scenario.message);
          },
          signal,
        );
      case "break_body":
        return Promise.resolve(
          responseWithStream(signal, {
            headers,
            chunks: [{ text: first }],
            error: { delayMs: errorDelay, error: new TypeError(scenario.message) },
          }),
        );
      case "malformed":
        return delayWithSignal(
          headerDelay,
          () =>
            new Response(target === "direct" ? OK_HTML_BODY : "<not-json>", {
              status: 200,
              headers: target === "direct" ? { "Content-Type": "text/html" } : JSON_HEADERS,
            }),
          signal,
        );
      case "http_error":
        return delayWithSignal(
          headerDelay,
          () => new Response("upstream error", { status: scenario.status, headers: { "Content-Type": "text/plain" } }),
          signal,
        );
    }
  });
  vi.stubGlobal("fetch", stub.fetch);
}

function virtualAdvanceFor(scenario: Scenario): number {
  const timeout = scenario.timeoutMs;
  const headerDelay = Math.floor((timeout * scenario.headerPct) / 400);
  const bodyDelay = Math.floor((timeout * scenario.bodyPct) / 400);
  const errorDelay = Math.floor((timeout * scenario.errorPct) / 300);
  switch (scenario.kind) {
    case "success":
      return headerDelay + bodyDelay + 1;
    case "slow_headers":
    case "hang_headers":
    case "slow_body":
    case "hang_body":
      return timeout;
    case "reject_headers":
    case "malformed":
    case "http_error":
      return headerDelay + 1;
    case "break_body":
      return errorDelay + 1;
  }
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
      const deps = directDeps(
        makeSettings(
          deepMerge(
            {
              fetch: {
                timeout_ms: scenario.timeoutMs,
                max_bytes: 65536,
                max_download_bytes: 65536,
                block_private_ips: false,
              },
            },
            {},
          ),
        ),
      );
      promise = directFetch(deps, "http://example.test/").then((r) =>
        r.ok ? { ok: true, kind: "ok" } : { ok: false, kind: r.errorKind ?? "unknown" },
      );
    } else {
      const deps = flareSolverrDeps(
        makeSettings(
          deepMerge(
            {
              fetch: { block_private_ips: false },
              flaresolverr: { url: "http://flare.test", timeout_ms: scenario.timeoutMs, max_concurrent: 1 },
            },
            {},
          ),
        ),
      );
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

function expectedKind(target: Target, scenario: Scenario): string {
  switch (scenario.kind) {
    case "success":
      return "ok";
    case "slow_headers":
    case "hang_headers":
    case "slow_body":
    case "hang_body":
      return "timeout";
    case "reject_headers":
    case "break_body":
      return "network";
    case "malformed":
      return target === "direct" ? "ok" : "invalid_json";
    case "http_error":
      return "http";
  }
}

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("网络故障 fuzz：随机故障序列下的分类、预算与定时器清理", () => {
  it.skipIf(!isFuzzPropertyEnabled("network.searxng"))("SearXNG", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const outcome = await runTarget("searxng", scenario);
        expect(outcome.kind, JSON.stringify(scenario)).toBe(expectedKind("searxng", scenario));
      }),
      fuzzOptions,
    );
  });

  it.skipIf(!isFuzzPropertyEnabled("network.direct"))("Direct Fetch", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const outcome = await runTarget("direct", scenario);
        expect(outcome.kind, JSON.stringify(scenario)).toBe(expectedKind("direct", scenario));
      }),
      fuzzOptions,
    );
  });

  it.skipIf(!isFuzzPropertyEnabled("network.flaresolverr"))("FlareSolverr", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const outcome = await runTarget("flaresolverr", scenario);
        expect(outcome.kind, JSON.stringify(scenario)).toBe(expectedKind("flaresolverr", scenario));
      }),
      fuzzOptions,
    );
  });
});
