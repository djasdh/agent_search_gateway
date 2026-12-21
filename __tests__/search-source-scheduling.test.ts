import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  EngineProvider,
  EngineProviderContext,
  EngineRuntime,
  GatewaySearchResult,
} from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import { webSearchResult } from "../src/engines/web.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { searchServiceDepsFromSettings } from "../src/search/runtime-service.js";
import {
  createSearchService,
  type SearchMetrics,
  type SearchService,
} from "../src/search/service.js";
import type { Settings } from "../src/settings/index.js";
import { createSourceState, type SourcePolicy, type SourceState } from "../src/sources/state.js";
import { deepMerge, makeSecrets, makeSettings, searchServiceDeps, type DeepPartial } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };

interface ProviderOptions {
  onContext?: (ctx: EngineProviderContext) => void;
}

function providerOf(
  name: string,
  search: EngineRuntime["search"],
  options: ProviderOptions = {},
): EngineProvider {
  return {
    id: `gateway.search:${name}`,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName: `Scheduling ${name}`,
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    enabled: () => true,
    runtime: {
      kind: "search",
      search(query, searchOptions, ctx) {
        options.onContext?.(ctx);
        return search(query, searchOptions, ctx);
      },
    },
  };
}

function okResult(title: string, url: string): GatewaySearchResult {
  return webSearchResult(
    [{ url, title, content: `${title} content`, engine: "fake", score: 0.9 }],
    1,
  );
}

function baseSettings(search: Record<string, unknown>, extras: DeepPartial<Settings> = {}): Settings {
  return makeSettings(
    deepMerge(
      {
        rerank: { enabled: false, engine_boost: {} },
        search: { max_concurrent: 4, request_timeout_ms: 1000, sources: {}, ...search },
      } as DeepPartial<Settings>,
      extras,
    ),
  );
}

function createHarness(
  settings: Settings,
  options: { sourceState?: SourceState; secrets?: ReturnType<typeof makeSecrets> } = {},
): { svc: SearchService; metrics: SearchMetrics[] } {
  const metrics: SearchMetrics[] = [];
  const svc = createSearchService(
    searchServiceDeps(settings, options.secrets ?? makeSecrets()),
    domainFilter,
    silentLogger,
    {
      metricsSink: (metric) => metrics.push(metric),
      ...(options.sourceState ? { sourceState: options.sourceState } : {}),
    },
  );
  return { svc, metrics };
}

function calledSource(metrics: SearchMetrics[], query: string, sourceId: string) {
  const metric = metrics.find((item) => item.query === query);
  return metric?.sourceMetrics?.find((item) => item.sourceId === sourceId);
}

function lastSource(metrics: SearchMetrics[], sourceId: string) {
  return metrics.at(-1)?.sourceMetrics?.find((item) => item.sourceId === sourceId);
}

afterEach(() => {
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
});

describe("搜索来源分布：严格轮询与每请求一次推进", () => {
  it("distribution=1 按请求严格轮换首批实际出站，distribution=2 始终固定顺序", async () => {
    const calls: string[] = [];
    const providers = ["alpha", "beta", "gamma"].map((name) =>
      providerOf(name, async () => {
        calls.push(name);
        return okResult(`${name} hit`, `https://${name}.example/hit`);
      }),
    );
    setExternalEngineProviders(providers);
    const rotating = providers.map((item) => item.id);
    const settings = baseSettings({
      routing: {
        distribution: 1,
        categories: {
          general: { mode: "auto", rotating, fanout: 1 },
        },
      },
    });
    const { svc, metrics } = createHarness(settings);
    for (const query of ["r1", "r2", "r3", "r4"]) {
      const outcome = await svc.search({ query, categories: "general" });
      expect(outcome.ok, outcome.text).toBe(true);
    }
    expect(calls).toEqual(["alpha", "beta", "gamma", "alpha"]);
    const firstBatches = metrics.map((metric) => metric.routePlan?.rotatingBatches[0]?.sources[0]);
    expect(firstBatches).toEqual([
      "gateway.search:alpha",
      "gateway.search:beta",
      "gateway.search:gamma",
      "gateway.search:alpha",
    ]);

    calls.length = 0;
    const fixed = createHarness(
      baseSettings({
        routing: {
          distribution: 2,
          categories: { general: { mode: "auto", rotating, fanout: 1 } },
        },
      }),
    );
    for (const query of ["f1", "f2", "f3"]) {
      expect((await fixed.svc.search({ query, categories: "general" })).ok).toBe(true);
    }
    expect(calls).toEqual(["alpha", "alpha", "alpha"]);
  });

  it("多查询变体同属一个请求只推进一次轮询游标，但每个实际出站都独立预扣", async () => {
    const calls: string[] = [];
    const providers = ["alpha", "beta"].map((name) =>
      providerOf(name, async () => {
        calls.push(name);
        return okResult(`${name} hit`, `https://${name}.example/hit`);
      }),
    );
    setExternalEngineProviders(providers);
    const settings = baseSettings(
      {
        routing: {
          distribution: 1,
          categories: {
            general: {
              mode: "auto",
              rotating: providers.map((item) => item.id),
              fanout: 1,
            },
          },
        },
      },
      {
        extensions: {
          "gateway.search:alpha": {
            quota: { limit: 2, period: "once" },
            config: { private_token: "do-not-leak" },
          },
        },
      },
    );
    const { svc } = createHarness(settings);
    const multi = await svc.search({
      query: "multi",
      variants: ["multi variant"],
      categories: "general",
    });
    expect(multi.ok, multi.text).toBe(true);
    expect(calls).toEqual(["alpha", "alpha"]);

    const next = await svc.search({ query: "next", categories: "general" });
    expect(next.ok, next.text).toBe(true);
    expect(calls).toEqual(["alpha", "alpha", "beta"]);

    const exhausted = await svc.search({
      query: "explicit exhausted",
      categories: "general",
      engines: "gateway.search:alpha",
    });
    expect(exhausted.ok).toBe(false);
    expect(calls).toEqual(["alpha", "alpha", "beta"]);
  });
});

describe("搜索来源额度：耗尽跳过、恢复与扩展配额安全边界", () => {
  it("额度用尽后下次直接出站 B，且扩展私有配置不进入搜索插件上下文", async () => {
    const calls: string[] = [];
    const seenContexts: EngineProviderContext[] = [];
    const providers = ["quotaA", "quotaB"].map((name) =>
      providerOf(
        name,
        async () => {
          calls.push(name);
          return okResult(`${name} hit`, `https://${name}.example/hit`);
        },
        { onContext: (ctx) => seenContexts.push(ctx) },
      ),
    );
    setExternalEngineProviders(providers);
    const settings = baseSettings(
      {
        routing: {
          distribution: 2,
          categories: {
            general: {
              mode: "auto",
              rotating: providers.map((item) => item.id),
              fanout: 1,
            },
          },
        },
      },
      {
        extensions: {
          "gateway.search:quotaA": {
            quota: { limit: 1, period: "once" },
            config: { private_token: "do-not-leak" },
            storage_account: "private-account",
          },
        },
      },
    );
    const deps = searchServiceDepsFromSettings(settings, makeSecrets());
    expect(deps.extensions).toEqual({
      "gateway.search:quotaA": { quota: { limit: 1, period: "once" } },
    });
    expect(JSON.stringify(deps.extensions)).not.toContain("do-not-leak");

    const { svc, metrics } = createHarness(settings);
    const first = await svc.search({ query: "first", categories: "general" });
    expect(first.ok, first.text).toBe(true);
    expect(calls).toEqual(["quotaA"]);

    const second = await svc.search({ query: "second", categories: "general" });
    expect(second.ok, second.text).toBe(true);
    expect(calls).toEqual(["quotaA", "quotaB"]);
    expect(lastSource(metrics, "gateway.search:quotaA")).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "quota_exhausted",
    });
    expect(lastSource(metrics, "gateway.search:quotaB")).toMatchObject({
      called: true,
      status: "success",
    });

    const third = await svc.search({ query: "third", categories: "general" });
    expect(third.ok, third.text).toBe(true);
    expect(calls).toEqual(["quotaA", "quotaB", "quotaB"]);

    for (const ctx of seenContexts) {
      expect(Object.keys(ctx.config).sort()).toEqual(["fetch", "request", "search"].filter((key) =>
        key in ctx.config,
      ).sort());
      expect("extensions" in ctx.config).toBe(false);
      expect(JSON.stringify(ctx.config)).not.toContain("do-not-leak");
      expect(Object.keys(ctx.secrets)).toEqual(["search"]);
    }
  });

  it("429 等待期内自动轮换与显式/单源入口都跳过且零出站，到期后恢复", async () => {
    let now = Date.parse("2026-12-22T00:00:00.000Z");
    const sourceState = createSourceState({ now: () => now });
    const calls: string[] = [];
    let aCalls = 0;
    const a = providerOf("limitedA", async () => {
      calls.push("limitedA");
      aCalls += 1;
      if (aCalls === 1) {
        return {
          ok: false,
          latencyMs: 1,
          error: {
            kind: "api",
            category: "rate_limited",
            retryAfterMs: 5_000,
            retryable: true,
            message: "limited",
          },
        };
      }
      return okResult("limitedA recovered", "https://limited-a.example/hit");
    });
    const b = providerOf("fallbackB", async () => {
      calls.push("fallbackB");
      return okResult("fallbackB hit", "https://fallback-b.example/hit");
    });
    setExternalEngineProviders([a, b]);
    const settings = baseSettings({
      routing: {
        distribution: 2,
        categories: {
          general: {
            mode: "auto",
            rotating: [a.id, b.id],
            fanout: 1,
          },
        },
      },
    });
    const { svc, metrics } = createHarness(settings, { sourceState });

    const first = await svc.search({ query: "first", categories: "general" });
    expect(first.ok, first.text).toBe(true);
    expect(calls).toEqual(["limitedA", "fallbackB"]);
    expect(calledSource(metrics, "first", a.id)).toMatchObject({
      called: true,
      status: "failed",
      error: { category: "rate_limited" },
    });

    const duringAuto = await svc.search({ query: "during", categories: "general" });
    expect(duringAuto.ok, duringAuto.text).toBe(true);
    expect(calls).toEqual(["limitedA", "fallbackB", "fallbackB"]);
    expect(calledSource(metrics, "during", a.id)).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "rate_limited",
    });

    const explicit = await svc.search({
      query: "explicit during cooldown",
      categories: "general",
      engines: a.id,
    });
    expect(explicit.ok).toBe(false);
    expect(explicit.text).toContain("已跳过");
    expect(calls).toEqual(["limitedA", "fallbackB", "fallbackB"]);

    const single = await svc.single({
      sourceId: a.id,
      query: "single during cooldown",
      categories: "general",
    });
    expect(single.ok).toBe(false);
    expect(single.metric).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "rate_limited",
    });
    expect(calls).toEqual(["limitedA", "fallbackB", "fallbackB"]);

    now += 5_000;
    const recovered = await svc.search({ query: "recovered", categories: "general" });
    expect(recovered.ok, recovered.text).toBe(true);
    expect(calls).toEqual(["limitedA", "fallbackB", "fallbackB", "limitedA"]);
    expect(calledSource(metrics, "recovered", a.id)).toMatchObject({
      called: true,
      status: "success",
    });
  });

  it("预占后请求被取消且未出站时退回预扣，下一次仍可真实出站", async () => {
    let providerCalls = 0;
    const provider = providerOf("cancelReserve", async () => {
      providerCalls += 1;
      return okResult("Should Not Run", "https://cancel.example/hit");
    });
    setExternalEngineProviders([provider]);
    const settings = baseSettings(
      {
        routing: {
          distribution: 2,
          categories: { general: { mode: "explicit", rotating: [provider.id], fanout: 1 } },
        },
      },
      { extensions: { [provider.id]: { quota: { limit: 1, period: "once" } } } },
    );
    const inner = createSourceState();
    const controller = new AbortController();
    const sourceState: SourceState = {
      order: (scope, items, mode) => inner.order(scope, items, mode),
      status: (policy: SourcePolicy) => inner.status(policy),
      reserve: (policy: SourcePolicy) => {
        const settle = inner.reserve(policy);
        if (settle) controller.abort();
        return settle;
      },
      close: () => inner.close(),
    };
    const { svc, metrics } = createHarness(settings, { sourceState });
    const cancelled = await svc.search({
      query: "cancel after reserve",
      categories: "general",
      signal: controller.signal,
    });
    expect(cancelled.ok).toBe(false);
    expect(cancelled.text).toContain("取消");
    expect(providerCalls).toBe(0);
    expect(lastSource(metrics, provider.id)).toMatchObject({
      called: false,
      status: "cancelled",
    });

    const next = await svc.search({ query: "after cancel refund", categories: "general" });
    expect(next.ok, next.text).toBe(true);
    expect(providerCalls).toBe(1);
  });

  it("出站前同步异常退回预扣，不被误记为额度耗尽", async () => {
    let providerCalls = 0;
    const throwOnce = (() => {
      providerCalls += 1;
      if (providerCalls === 1) throw new Error("boom before outbound");
      return Promise.resolve(okResult("Recovered", "https://throw.example/hit"));
    }) as EngineRuntime["search"];
    const provider = providerOf("throwEarly", throwOnce);
    setExternalEngineProviders([provider]);
    const settings = baseSettings(
      {
        routing: {
          distribution: 2,
          categories: { general: { mode: "explicit", rotating: [provider.id], fanout: 1 } },
        },
      },
      { extensions: { [provider.id]: { quota: { limit: 1, period: "once" } } } },
    );
    const { svc } = createHarness(settings);
    const failed = await svc.search({ query: "throw early", categories: "general" });
    expect(failed.ok).toBe(false);
    expect(providerCalls).toBe(1);

    const recovered = await svc.search({ query: "after throw refund", categories: "general" });
    expect(recovered.ok, recovered.text).toBe(true);
    expect(providerCalls).toBe(2);
  });

  it("上游 billing 实际用量参与结算：Tavily 返回 2 credits 后达到上限，下次不再出站", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        calls.push(url);
        return new Response(
          JSON.stringify({
            results: [
              { url: "https://tavily.example/hit", title: "Tavily Hit", content: "content" },
            ],
            usage: { credits: 2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    const settings = baseSettings(
      {
        tavily: { enabled: true, quota: { limit: 2, period: "once" } },
      },
      {},
    );
    const secrets = makeSecrets({ search: { tavily: { api_key: "tavily-key" } } });
    const { svc, metrics } = createHarness(settings, { secrets });

    const first = await svc.search({
      query: "tavily billed",
      categories: "general",
      engines: "gateway.search:tavily",
    });
    expect(first.ok, first.text).toBe(true);
    expect(calls.filter((url) => url.startsWith("https://api.tavily.com/search"))).toHaveLength(1);

    const second = await svc.search({
      query: "tavily blocked",
      categories: "general",
      engines: "gateway.search:tavily",
    });
    expect(second.ok).toBe(false);
    expect(second.text).toContain("已跳过");
    expect(calls.filter((url) => url.startsWith("https://api.tavily.com/search"))).toHaveLength(1);
    expect(lastSource(metrics, "gateway.search:tavily")).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "quota_exhausted",
    });
  });

  it("知乎站内/全网共享同一 API Key 账户额度，入口间共同扣减与跳过", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        calls.push(url);
        return new Response(
          JSON.stringify({
            Code: 0,
            Data: {
              Items: [
                {
                  Url: "https://zhuanlan.zhihu.com/p/1",
                  Title: "Zhihu Hit",
                  ContentText: "content",
                  EditTime: 1700000000,
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    const settings = baseSettings({
      zhihu: {
        site: { enabled: true },
        web: { enabled: true },
        quota: { limit: 1, period: "once" },
      },
    });
    const secrets = makeSecrets({ search: { zhihu: { api_key: "zhihu-key" } } });
    const { svc } = createHarness(settings, { secrets });

    const site = await svc.search({
      query: "zhihu site",
      categories: "general",
      engines: "gateway.search:zhihu",
    });
    expect(site.ok, site.text).toBe(true);
    expect(calls.filter((url) => url.includes("developer.zhihu.com"))).toHaveLength(1);

    const web = await svc.search({
      query: "zhihu web",
      categories: "general",
      engines: "gateway.search:zhihu_web",
    });
    expect(web.ok).toBe(false);
    expect(web.text).toContain("已跳过");
    expect(calls.filter((url) => url.includes("developer.zhihu.com"))).toHaveLength(1);
  });
});
