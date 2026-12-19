/** 查询变体真实执行：原文与变体顺序去重，并共享同一请求期限预算。 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  EngineProvider,
  EngineRuntime,
  GatewaySearchResult,
} from "../src/engines/provider.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import { createSilentLogger } from "./helpers/logger.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";

const SOURCE_ID = "gateway.search:variant-order";

const DISABLED_FILTER: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

function successOf(query: string): GatewaySearchResult {
  return {
    ok: true,
    latencyMs: 1,
    results: [
      {
        ref: `web@https://variant.example/${encodeURIComponent(query)}`,
        text: `HIT ${query}`,
      },
    ],
  };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

function providerOf(search: EngineRuntime["search"]): EngineProvider {
  return {
    id: SOURCE_ID,
    group: "gateway.search",
    name: "variant-order",
    kind: "gateway",
    displayName: "Variant Order",
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    enabled: () => true,
    timeoutMs: () => 5000,
    runtime: { kind: "search", search },
  };
}

function serviceOf(provider: EngineProvider, requestTimeoutMs: number) {
  setExternalEngineProviders([provider]);
  const settings = makeSettings({
    ad_filter: { enabled: false },
    rerank: { enabled: false, engine_boost: {} },
    embedding: { enabled: false },
    search: {
      max_concurrent: 4,
      source_max_concurrent: 8,
      request_timeout_ms: requestTimeoutMs,
      sources: {},
      routing: { categories: { general: { mode: "explicit", resident: [SOURCE_ID] } } },
    },
  });
  return createRuntimeSearchService(settings, makeSecrets(), createSilentLogger(), {
    domainFilter: DISABLED_FILTER,
  });
}

afterEach(() => {
  vi.useRealTimers();
  resetExternalEngineProvidersForTests();
});

describe("查询变体真实执行与共享预算", () => {
  it("真实执行顺序为原文、显式变体、自动变体并去重", async () => {
    const seen: string[] = [];
    const service = serviceOf(
      providerOf(async (query) => {
        seen.push(query);
        return successOf(query);
      }),
      1000,
    );
    const outcome = await service.search({
      query: "cafe\u0301",
      variants: ["beta", "cafe\u0301", "beta"],
      categories: "general",
      match: "fuzzy",
    });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(seen).toEqual(["cafe\u0301", "beta", "café"]);
  });

  it("变体共享同一请求预算，预算耗尽后不再启动后续变体上游", async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    const service = serviceOf(
      providerOf(async (query, options) => {
        seen.push(query);
        if (query !== "slow") return successOf(query);
        await waitForAbort(options.signal);
        return { ok: false, latencyMs: 1, error: { kind: "timeout", message: "budget exhausted" } };
      }),
      80,
    );
    const pending = service.search({
      query: "fast",
      variants: ["slow", "never"],
      categories: "general",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["fast", "slow"]);
    await vi.advanceTimersByTimeAsync(80);
    const outcome = await pending;
    expect(outcome.text.length).toBeGreaterThan(0);
    expect(seen).toEqual(["fast", "slow"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
