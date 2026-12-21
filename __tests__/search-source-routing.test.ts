import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineProvider, EngineRuntime } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import { buildSourceCatalog } from "../src/engines/source-catalog.js";
import { webSearchResult } from "../src/engines/web.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import { buildRoutePlan } from "../src/search/routing.js";
import { createSourceState, type SourceState } from "../src/sources/state.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { delayWithSignal, hangUntilAbort } from "./helpers/network.js";
import { deepMerge, makeSecrets, makeSettings, searchServiceDeps, type DeepPartial } from "./helpers/settings.js";
import type { Settings } from "../src/settings/index.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}

function normalizeRequestHeaders(headers: RequestInit["headers"]): Record<string, string> {
  const normalized: Record<string, string> = {};
  const rawHeaders = (headers ?? {}) as Record<string, string>;
  for (const [key, value] of Object.entries(rawHeaders)) normalized[key.toLowerCase()] = String(value);
  return normalized;
}

function parseRequestBody(body: RequestInit["body"]): Record<string, unknown> | undefined {
  if (typeof body !== "string" || body.length === 0) return undefined;
  return JSON.parse(body) as Record<string, unknown>;
}

function toRecordedCall(input: string | URL | Request, init: RequestInit): RecordedCall {
  return {
    url: requestUrl(input),
    method: init.method ?? "GET",
    headers: normalizeRequestHeaders(init.headers),
    body: parseRequestBody(init.body),
  };
}

function stubFetch(
  handler: (call: RecordedCall, signal?: AbortSignal) => Response | Promise<Response>,
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const call = toRecordedCall(input, init);
      calls.push(call);
      return await handler(call, init.signal ?? undefined);
    }),
  );
  return calls;
}

function makeSvc(
  overrides: DeepPartial<Settings> = {},
  secrets = makeSecrets(),
  metricsSink?: (metrics: SearchMetrics) => void,
  sourceState?: SourceState,
) {
  const base: DeepPartial<Settings> = {
    rerank: { enabled: false, engine_boost: {} },
    search: {
      sources: {
        web: { type: "searxng", url: "http://searxng.test", timeout_ms: 200 },
      },
      max_concurrent: 2,
      request_timeout_ms: 500,
      // 非计量用例的 mock 商业源显式不限，避免默认预算/动态免费额度查询影响断言。
      exa: { quota: { limit: -1 } },
      tavily: { quota: { limit: -1 } },
      firecrawl: { quota: { limit: -1 } },
      zhihu: { quota: { limit: -1 } },
      deepseek: { quota: { limit: -1 } },
    },
  };
  const settings = makeSettings(deepMerge(base, overrides));
  return {
    settings,
    svc: createSearchService(searchServiceDeps(settings, secrets), domainFilter, silentLogger, {
      ...(metricsSink ? { metricsSink } : {}),
      ...(sourceState ? { sourceState } : {}),
    }),
  };
}

type NativeOverride = (call: RecordedCall) => Response | Promise<Response>;
type NativeOverrides = Partial<Record<"exa" | "tavily" | "firecrawl" | "zhihu", NativeOverride>>;

function exaResponse(): Response {
  return jsonResponse({
    results: [{ url: "https://exa.example/hit", title: "Exa Hit", highlights: ["exa content"] }],
  });
}

function tavilyResponse(): Response {
  return jsonResponse({
    results: [{ url: "https://tavily.example/hit", title: "Tavily Hit", content: "tavily content" }],
  });
}

function firecrawlResponse(call: RecordedCall): Response {
  const news = Array.isArray(call.body?.sources) && call.body.sources.includes("news");
  return jsonResponse({
    success: true,
    data: news
      ? { news: [{ url: "https://firecrawl.example/news", title: "Firecrawl News", snippet: "news" }] }
      : { web: [{ url: "https://firecrawl.example/web", title: "Firecrawl Web", description: "web" }] },
  });
}

function zhihuSiteResponse(): Response {
  return jsonResponse({
    Code: 0,
    Data: {
      Items: [
        {
          Url: "https://zhuanlan.zhihu.com/p/1",
          Title: "Zhihu Site Hit",
          ContentText: "site content",
          EditTime: 1700000000,
        },
      ],
    },
  });
}

function zhihuWebResponse(): Response {
  return jsonResponse({
    Code: 0,
    Data: {
      Items: [
        {
          Url: "https://example.com/zhihu-web",
          Title: "Zhihu Web Hit",
          ContentText: "web content",
          EditTime: 1700000000,
        },
      ],
    },
  });
}

function searxngResponse(overrides: NativeOverrides): Response {
  if (overrides.exa) return jsonResponse({ results: [] });
  return jsonResponse({
    results: [
      {
        url: "https://searxng.example/hit",
        title: "Searxng Fallback Hit",
        content: "fallback",
        engine: "mock",
        score: 0.8,
      },
    ],
  });
}

function respondWithOverride(
  override: NativeOverride | undefined,
  call: RecordedCall,
  fallback: () => Response,
): Response | Promise<Response> {
  return override ? override(call) : fallback();
}

function nativeFetchHandler(overrides: NativeOverrides = {}) {
  return (call: RecordedCall, _signal?: AbortSignal): Response | Promise<Response> => {
    if (call.url.startsWith("https://api.exa.ai/search")) {
      return respondWithOverride(overrides.exa, call, exaResponse);
    }
    if (call.url.startsWith("https://api.tavily.com/search")) {
      return respondWithOverride(overrides.tavily, call, tavilyResponse);
    }
    if (call.url.startsWith("https://api.firecrawl.dev/v2/search")) {
      return respondWithOverride(overrides.firecrawl, call, () => firecrawlResponse(call));
    }
    if (call.url.startsWith("https://developer.zhihu.com/api/v1/content/zhihu_search")) {
      return respondWithOverride(overrides.zhihu, call, zhihuSiteResponse);
    }
    if (call.url.startsWith("https://developer.zhihu.com/api/v1/content/global_search")) {
      return respondWithOverride(overrides.zhihu, call, zhihuWebResponse);
    }
    if (call.url.startsWith("http://searxng.test/")) {
      return searxngResponse(overrides);
    }
    throw new Error(`unexpected fetch: ${call.url}`);
  };
}

function lastMetric(metrics: SearchMetrics[]): SearchMetrics | undefined {
  return metrics.at(-1);
}

function lastMetricFirstSource(metrics: SearchMetrics[]) {
  return lastMetric(metrics)?.sourceMetrics?.[0];
}

function lastMetricSourceById(metrics: SearchMetrics[], sourceId: string) {
  return lastMetric(metrics)?.sourceMetrics?.find((source) => source.sourceId === sourceId);
}

function metricSourceById(metric: SearchMetrics, sourceId: string) {
  return metric.sourceMetrics?.find((source) => source.sourceId === sourceId);
}

function metricRouteResident(metric: SearchMetrics) {
  return metric.routePlan?.resident;
}

interface RecordedHotOptions {
  query: string;
  categories: readonly string[];
  keys: string[];
  signal?: AbortSignal;
}

function recordedKeys(received: RecordedHotOptions | undefined): string[] {
  return received?.keys ?? [];
}

function makeHotOwnerProvider(capture: (options: RecordedHotOptions) => void): EngineProvider {
  return {
    id: "gateway.search:hotowner",
    group: "gateway.search",
    name: "hotowner",
    kind: "gateway",
    displayName: "Hot Owner",
    capabilities: () => [{ category: "hot_cat", own: true, requiresQuery: false }],
    available: () => true,
    enabled: () => true,
    runtime: {
      kind: "search",
      search: async (query, options) => {
        capture({
          query,
          categories: options.categories,
          keys: Object.keys(options),
          signal: options.signal,
        });
        return okResult("Hot Hit", "https://hot.example/one");
      },
    },
  };
}

const NATIVE_SECRETS = makeSecrets({
  search: {
    exa: { api_key: "exa-test-key" },
    tavily: { api_key: "tavily-test-key" },
    firecrawl: { api_key: "firecrawl-test-key" },
    zhihu: { api_key: "zhihu-test-key" },
  },
});

afterEach(() => {
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("原生源类别契约与网关调度", () => {
  it("A-07：显式 Exa/Tavily 新闻请求使用官方新闻参数且不调用 SearXNG 通用路径", async () => {
    const calls = stubFetch(nativeFetchHandler());
    const { svc } = makeSvc(
      { search: { exa: { enabled: true }, tavily: { enabled: true } } },
      NATIVE_SECRETS,
    );
    const exaRes = await svc.search({
      query: "exa election",
      categories: "news",
      engines: "gateway.search:exa",
    });
    expect(exaRes.ok).toBe(true);
    expect(exaRes.text).toContain("Exa Hit");
    const exaCall = calls.find((call) => call.url.startsWith("https://api.exa.ai"));
    expect(exaCall?.body).toMatchObject({ category: "news", query: "exa election" });
    expect(exaCall?.headers["x-api-key"]).toBe("exa-test-key");

    const tavilyRes = await svc.search({
      query: "tavily latest",
      categories: "news",
      engines: "gateway.search:tavily",
    });
    expect(tavilyRes.ok).toBe(true);
    expect(tavilyRes.text).toContain("Tavily Hit");
    const tavilyCall = calls.find((call) => call.url.startsWith("https://api.tavily.com"));
    expect(tavilyCall?.body).toMatchObject({ topic: "news", query: "tavily latest" });
    expect(tavilyCall?.body).not.toMatchObject({ topic: "general" });
    expect(calls.some((call) => call.url.startsWith("http://searxng.test"))).toBe(false);
  });

  it("Firecrawl 新闻/通用与知乎站内/全网原生组件分别走独立入口并共享账户", async () => {
    const calls = stubFetch(nativeFetchHandler());
    const { svc } = makeSvc(
      {
        search: {
          firecrawl: { enabled: true },
          zhihu: { site: { enabled: true }, web: { enabled: true } },
        },
      },
      NATIVE_SECRETS,
    );
    const fcNews = await svc.search({
      query: "fc news",
      categories: "news",
      engines: "gateway.search:firecrawl",
    });
    expect(fcNews.ok).toBe(true);
    expect(fcNews.text).toContain("Firecrawl News");
    expect(calls.find((call) => call.url.includes("firecrawl.dev"))?.body).toMatchObject({
      sources: ["news"],
    });

    const site = await svc.search({
      query: "zhihu site",
      categories: "general",
      engines: "gateway.search:zhihu",
    });
    expect(site.ok).toBe(true);
    expect(site.text).toContain("Zhihu Site Hit");
    const web = await svc.search({
      query: "zhihu web",
      categories: "general",
      engines: "gateway.search:zhihu_web",
    });
    expect(web.ok).toBe(true);
    expect(web.text).toContain("Zhihu Web Hit");
    const zhihuCalls = calls.filter((call) => call.url.includes("developer.zhihu.com"));
    expect(zhihuCalls).toHaveLength(2);
    expect(zhihuCalls.some((call) => call.url.includes("zhihu_search"))).toBe(true);
    expect(zhihuCalls.some((call) => call.url.includes("global_search") && call.url.includes("SearchDB=all"))).toBe(
      true,
    );
    for (const call of zhihuCalls) {
      expect(call.headers.authorization).toBe("Bearer zhihu-test-key");
      expect(call.headers["x-request-timestamp"]).toBeTruthy();
    }
  });

  it("D-03：单个源不能在一次调用满足互斥的 general+news 组合，显式组合返回参数错误", async () => {
    stubFetch(nativeFetchHandler());
    const { svc } = makeSvc(
      { search: { exa: { enabled: true } } },
      NATIVE_SECRETS,
    );
    const res = await svc.search({
      query: "combo",
      categories: "general,news",
      engines: "gateway.search:exa",
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(res.text).toContain("gateway.search:exa");
  });

  it("A-01/A-02/R-01/R-02：自动发现、显式模式与按类别角色互不影响", async () => {
    const calls = stubFetch(nativeFetchHandler());
    const routing = {
      categories: {
        general: { mode: "auto" as const, fallback: ["web"] },
        news: {
          mode: "auto" as const,
          resident: ["gateway.search:exa"],
          rotating: ["gateway.search:tavily"],
          fallback: ["web"],
          fanout: 1,
        },
      },
    };
    const { settings, svc } = makeSvc(
      { search: { exa: { enabled: true }, tavily: { enabled: true }, routing } },
      NATIVE_SECRETS,
    );
    const general = await svc.search({ query: "auto general", categories: "general" });
    expect(general.ok).toBe(true);
    expect(general.text).toContain("Exa Hit");
    expect(calls.some((call) => call.url.startsWith("http://searxng.test"))).toBe(false);

    // 路由计划：general 普通源轮换、显式角色兜底 web；news 把 exa 改常驻不改 general。
    const ctx = {
      config: { search: settings.search as unknown },
      secrets: { search: NATIVE_SECRETS.search },
    };
    const catalog = buildSourceCatalog(ctx);
    const generalPlan = buildRoutePlan({
      categories: ["general"],
      query: "q",
      catalog,
      routing,
      defaultFanout: 1,
    });
    expect(generalPlan.candidates.find((c) => c.sourceId === "gateway.search:exa")?.role).toBe("rotating");
    expect(generalPlan.candidates.find((c) => c.sourceId === "web")?.role).toBe("fallback");

    const newsPlan = buildRoutePlan({
      categories: ["news"],
      query: "q",
      catalog,
      routing,
      defaultFanout: 1,
    });
    expect(newsPlan.resident).toEqual(["gateway.search:exa"]);
    const newsRotating = newsPlan.rotatingBatches.flatMap((batch) => batch.sources);
    expect(newsRotating[0]).toBe("gateway.search:tavily");
    // 优先顺序/角色覆盖不是允许名单：未列出的新源仍进入候选集合（R-01），
    // 但禁用/带 skipReason 的源不会进入实际分布批次。
    expect(newsPlan.candidates.find((c) => c.sourceId === "gateway.search:firecrawl")).toMatchObject({
      role: "rotating",
      skipReason: "disabled",
    });
    expect(newsRotating).not.toContain("gateway.search:firecrawl");
    expect(newsPlan.fallback).toEqual(["web"]);

    const explicitPlan = buildRoutePlan({
      categories: ["news"],
      query: "q",
      catalog,
      routing: {
        categories: {
          news: { mode: "explicit" as const, rotating: ["gateway.search:tavily"] },
        },
      },
    });
    expect(explicitPlan.candidates.find((c) => c.sourceId === "gateway.search:exa")?.skipReason).toBe("not_allowed");
    expect(explicitPlan.candidates.find((c) => c.sourceId === "gateway.search:firecrawl")?.skipReason).toBe(
      "not_allowed",
    );
    expect(explicitPlan.rotatingBatches.map((b) => b.sources)).toEqual([["gateway.search:tavily"]]);
  });

  it("A-06：SearXNG 不可达时原生源仍可完成通用/新闻搜索且不探测 SearXNG", async () => {
    const calls = stubFetch(nativeFetchHandler());
    const { svc } = makeSvc(
      {
        search: {
          sources: { web: { url: "http://127.0.0.1:1", timeout_ms: 200 } },
          exa: { enabled: true },
          routing: {
            categories: {
              general: { mode: "auto", rotating: ["gateway.search:exa"], fallback: ["web"] },
              news: { mode: "auto", rotating: ["gateway.search:exa"], fallback: ["web"] },
            },
          },
        },
      },
      NATIVE_SECRETS,
    );
    const general = await svc.search({ query: "no searx general", categories: "general" });
    expect(general.ok).toBe(true);
    expect(general.text).toContain("Exa Hit");
    const news = await svc.search({ query: "no searx news", categories: "news" });
    expect(news.ok).toBe(true);
    expect(news.text).toContain("Exa Hit");
    expect(calls.some((call) => call.url.includes("127.0.0.1:1"))).toBe(false);
  });

  it("A-08：限流后按 Retry-After 跳过同源，到期恢复并继续使用兜底", async () => {
    let now = Date.now();
    const sourceState = createSourceState({ now: () => now });
    let exaCalls = 0;
    stubFetch((call) => {
      if (call.url.startsWith("https://api.exa.ai/search")) {
        exaCalls += 1;
        if (exaCalls === 1) {
          return jsonResponse({ error: "rate limited", tag: "RATE_LIMIT_EXCEEDED" }, 429, {
            "Retry-After": "30",
          });
        }
        return exaResponse();
      }
      return nativeFetchHandler()(call);
    });
    const routing = {
      categories: {
        general: { mode: "auto" as const, rotating: ["gateway.search:exa"], fallback: ["web"] },
        news: { mode: "auto" as const, rotating: ["gateway.search:exa"], fallback: ["web"] },
      },
    };
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      { search: { exa: { enabled: true }, routing } },
      NATIVE_SECRETS,
      (m) => metrics.push(m),
      sourceState,
    );
    const first = await svc.search({ query: "quota general", categories: "general" });
    expect(first.ok).toBe(true);
    expect(exaCalls).toBe(1);
    // 当次失败后由兜底 web 提供结果，并标注不完整。
    expect(first.text).toContain("Searxng Fallback Hit");
    expect(first.text).toContain("Exa");
    expect(metricSourceById(metrics.at(-1)!, "gateway.search:exa")).toMatchObject({
      called: true,
      status: "failed",
      error: { category: "rate_limited" },
    });

    const during = await svc.search({ query: "quota news", categories: "news" });
    expect(during.ok, during.text).toBe(true);
    expect(exaCalls).toBe(1);
    expect(during.text).toContain("Searxng Fallback Hit");
    expect(metricSourceById(metrics.at(-1)!, "gateway.search:exa")).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "rate_limited",
    });

    now += 30_000;
    const next = await svc.search({ query: "quota recovered", categories: "news" });
    expect(next.ok, next.text).toBe(true);
    expect(exaCalls).toBe(2);
    expect(next.text).toContain("Exa Hit");
    expect(metricSourceById(metrics.at(-1)!, "gateway.search:exa")).toMatchObject({
      called: true,
      status: "success",
    });
  });

  it("A-09：鉴权失败/限流/超时/正常空结果沿用错误码且空结果不是故障", async () => {
    let mode: "auth" | "empty" | "hang" | "429" | "hit" = "auth";
    const calls = stubFetch((call, signal) => {
      if (call.url.startsWith("https://api.exa.ai/search")) {
        if (mode === "auth") return jsonResponse({ error: "unauthorized" }, 401);
        if (mode === "empty") return jsonResponse({ results: [] });
        if (mode === "429") {
          return jsonResponse({ error: "rate limited" }, 429, { "Retry-After": "5" });
        }
        if (mode === "hit") return exaResponse();
        return hangUntilAbort(signal);
      }
      return nativeFetchHandler()(call);
    });
    const metrics: SearchMetrics[] = [];
    let now = Date.now();
    const sourceState = createSourceState({ now: () => now });
    const { svc } = makeSvc(
      { search: { exa: { enabled: true, timeout_ms: 20 } } },
      NATIVE_SECRETS,
      (m) => metrics.push(m),
      sourceState,
    );

    const auth = await svc.search({ query: "auth query", categories: "general", engines: "gateway.search:exa" });
    expect(auth.ok).toBe(false);
    expect(auth.code).toBe(ErrorCodes.SEARCH_AUTH_REQUIRED);
    expect(lastMetric(metrics)?.errorCode).toBe(ErrorCodes.SEARCH_AUTH_REQUIRED);
    expect(lastMetricFirstSource(metrics)?.error?.status).toBe(401);

    mode = "empty";
    const empty = await svc.search({ query: "empty query", categories: "general", engines: "gateway.search:exa" });
    expect(empty.ok).toBe(true);
    expect(empty.text).toContain("没有找到结果");
    expect(lastMetric(metrics)?.outcome).toBe("empty");

    mode = "hang";
    const timeout = await svc.search({ query: "timeout query", categories: "general", engines: "gateway.search:exa" });
    expect(timeout.ok).toBe(false);
    expect(timeout.code).toBe(ErrorCodes.SEARCH_TIMEOUT);

    mode = "429";
    const limited = await svc.search({ query: "rate query", categories: "general", engines: "gateway.search:exa" });
    expect(limited.ok).toBe(false);
    expect(limited.code).toBe(ErrorCodes.SEARCH_UPSTREAM);
    expect(limited.text).toContain("rate_limited");
    expect(limited.text).toMatch(/5\s*(?:秒|s)/);
    expect(limited.text).not.toContain("quota_exhausted");
    // 限流按 Retry-After 冷却同源：到期前不再出站，到期后真实出站并成功。
    mode = "hit";
    const outboundBefore = calls.filter((call) => call.url.startsWith("https://api.exa.ai/search")).length;
    const duringCooldown = await svc.search({ query: "rate query 2", categories: "general", engines: "gateway.search:exa" });
    expect(duringCooldown.ok).toBe(false);
    expect(duringCooldown.code).toBe(ErrorCodes.SEARCH_UPSTREAM);
    expect(duringCooldown.text).toContain("限流冷却中");
    expect(calls.filter((call) => call.url.startsWith("https://api.exa.ai/search"))).toHaveLength(outboundBefore);
    expect(lastMetricFirstSource(metrics)).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "rate_limited",
    });
    now += 5_000;
    const next = await svc.search({ query: "rate query 3", categories: "general", engines: "gateway.search:exa" });
    expect(next.ok, next.text).toBe(true);
    expect(next.text).toContain("Exa Hit");
    expect(calls.filter((call) => call.url.startsWith("https://api.exa.ai/search"))).toHaveLength(outboundBefore + 1);
    expect(lastMetricFirstSource(metrics)).toMatchObject({ called: true, status: "success" });
  });

  it("SearXNG /config 探测超时按 SEARCH_TIMEOUT 返回并说明原因", async () => {
    stubFetch((call, signal) => {
      if (call.url.startsWith("http://searxng.test/config")) return hangUntilAbort(signal);
      return jsonResponse({ results: [] });
    });
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          sources: { web: { timeout_ms: 20 } },
          request_timeout_ms: 500,
        },
      },
      makeSecrets(),
      (m) => metrics.push(m),
    );
    const res = await svc.search({ query: "config timeout", categories: "general" });
    expect(res.ok).toBe(false);
    expect(res.code).toBe(ErrorCodes.SEARCH_TIMEOUT);
    expect(res.text.startsWith(`[${ErrorCodes.SEARCH_TIMEOUT}]`)).toBe(true);
    expect(res.text).toMatch(/timeout|超时/);
    expect(metrics.at(-1)?.outcome).toBe("timeout");
  });

  it("A-10/S-05：请求预算超时与取消不发起新调用、释放槽位且只产生一条终态记录", async () => {
    let calls = 0;
    let releaseFirst: (() => void) | undefined;
    stubFetch((call, signal) => {
      if (call.url.startsWith("https://api.exa.ai/search")) {
        calls += 1;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            releaseFirst = () => reject(new Error("released"));
            if (signal) {
              signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), {
                once: true,
              });
            }
          });
        }
        return jsonResponse({
          results: [{ url: "https://exa.example/next", title: "Exa Next", highlights: ["next"] }],
        });
      }
      return nativeFetchHandler()(call);
    });
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          exa: { enabled: true, timeout_ms: 1000 },
          max_concurrent: 1,
          request_timeout_ms: 50,
        },
      },
      NATIVE_SECRETS,
      (m) => metrics.push(m),
    );
    const controller = new AbortController();
    const pending = svc.search({
      query: "cancel me",
      categories: "general",
      engines: "gateway.search:exa",
      signal: controller.signal,
    });
    await delayWithSignal(5, () => undefined);
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.text).toContain("取消");
    expect(metrics).toHaveLength(1);
    expect(metrics[0]?.outcome).toBe("cancelled");
    releaseFirst?.();

    const next = await svc.search({
      query: "after cancel",
      categories: "general",
      engines: "gateway.search:exa",
    });
    expect(next.ok).toBe(true);
    expect(next.text).toContain("Exa Next");
    expect(metrics).toHaveLength(2);
  });
});

function fakeProvider(
  name: string,
  search: EngineRuntime["search"],
  opts: { account?: string; categories?: string[] } = {},
): EngineProvider {
  const categories = opts.categories ?? ["general"];
  return {
    id: `gateway.search:${name}`,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName: `Fake ${name}`,
    ...(opts.account ? { account: opts.account } : {}),
    capabilities: () => categories.map((category) => ({ category, requiresQuery: true })),
    available: () => true,
    enabled: () => true,
    runtime: {
      kind: "search",
      search,
    },
  };
}

function okResult(title: string, url = `https://fake.example/${title}`) {
  return webSearchResult(
    [{ url, title, content: `${title} content`, engine: "fake", score: 0.8 }],
    1,
  );
}

describe("S-01..S-04 调度语义与源级观测", () => {
  it("A-04：常驻有结果、首批轮换空、次批超时 → 常驻只调一次、后续轮换执行、兜底不调用", async () => {
    const calls: string[] = [];
    const providers = [
      fakeProvider("resident", async () => {
        calls.push("resident");
        return okResult("Resident Hit");
      }),
      fakeProvider("empty1", async () => {
        calls.push("empty1");
        return { ok: true, latencyMs: 1, results: [] };
      }),
      fakeProvider("timeout1", async () => {
        calls.push("timeout1");
        return { ok: false, latencyMs: 1, error: { kind: "timeout", message: "slow" } };
      }),
      fakeProvider("fallback1", async () => {
        calls.push("fallback1");
        return okResult("Fallback Hit");
      }),
    ];
    setExternalEngineProviders(providers);
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          routing: {
            categories: {
              general: {
                mode: "auto",
                resident: ["gateway.search:resident"],
                rotating: ["gateway.search:empty1", "gateway.search:timeout1"],
                fallback: ["gateway.search:fallback1"],
                exclude: ["web"],
                fanout: 1,
              },
            },
          },
        },
      },
      makeSecrets(),
      (m) => metrics.push(m),
    );
    const res = await svc.search({ query: "acceptance example", categories: "general" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Resident Hit");
    expect(calls.filter((name) => name === "resident")).toHaveLength(1);
    expect(calls).toEqual(["resident", "empty1", "timeout1"]);
    const m = metrics.at(-1)!;
    expect(metricRouteResident(m)).toEqual(["gateway.search:resident"]);
    expect(metricSourceById(m, "gateway.search:resident")?.called).toBe(true);
    expect(metricSourceById(m, "gateway.search:empty1")?.status).toBe("empty");
    expect(metricSourceById(m, "gateway.search:timeout1")?.status).toBe("timeout");
    expect(metricSourceById(m, "gateway.search:fallback1")?.status).toBe("not_triggered");
    expect(metricSourceById(m, "gateway.search:fallback1")?.skipReason).toBe("results_available");
  });

  it("A-05：所有前置源为空时才触发兜底，且已调用/不可用源不重复执行", async () => {
    const calls: string[] = [];
    setExternalEngineProviders([
      fakeProvider("emptyA", async () => {
        calls.push("emptyA");
        return { ok: true, latencyMs: 1, results: [] };
      }),
      fakeProvider("emptyB", async () => {
        calls.push("emptyB");
        return { ok: true, latencyMs: 1, results: [] };
      }),
      fakeProvider("fallbackB", async () => {
        calls.push("fallbackB");
        return okResult("Fallback Hit B");
      }),
    ]);
    const { svc } = makeSvc({
      search: {
        routing: {
          categories: {
            general: {
              mode: "auto",
              rotating: ["gateway.search:emptyA", "gateway.search:emptyB"],
              fallback: ["gateway.search:fallbackB"],
              exclude: ["web"],
              fanout: 1,
            },
          },
        },
      },
    });
    const res = await svc.search({ query: "all empty", categories: "general" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Fallback Hit B");
    expect(calls).toEqual(["emptyA", "emptyB", "fallbackB"]);
  });

  it("T-03/T-09：独立贡献与共享候选按正式去重规则统计（连续 utm 参数同键）", async () => {
    setExternalEngineProviders([
      fakeProvider("dupA", async () => {
        const page = webSearchResult(
          [
            {
              url: "https://dup.example/p?utm_source=a&utm_medium=b",
              title: "Dup A",
              content: "a",
              engine: "fake",
              score: 0.8,
            },
          ],
          1,
        );
        return {
          ...page,
          results: page.results.map((item) => ({ ...item, key: "web@https://dup.example/p" })),
        };
      }),
      fakeProvider("dupB", async () => {
        const page = webSearchResult(
          [
            {
              url: "https://dup.example/p",
              title: "Dup B",
              content: "b",
              engine: "fake",
              score: 0.8,
            },
          ],
          1,
        );
        return {
          ...page,
          results: page.results.map((item) => ({ ...item, key: "web@https://dup.example/p" })),
        };
      }),
    ]);
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          routing: {
            categories: {
              general: {
                mode: "auto",
                rotating: ["gateway.search:dupA", "gateway.search:dupB"],
                exclude: ["web"],
                fanout: 2,
              },
            },
          },
        },
      },
      makeSecrets(),
      (m) => metrics.push(m),
    );
    const res = await svc.search({ query: "shared candidates", categories: "general" });
    expect(res.ok).toBe(true);
    const m = metrics.at(-1)!;
    for (const id of ["gateway.search:dupA", "gateway.search:dupB"]) {
      const source = m.sourceMetrics?.find((item) => item.sourceId === id);
      expect(source?.independentContribution).toBe(0);
      expect(source?.sharedCandidates).toBe(1);
    }
  });

  it("R-03/R-05：角色冲突、纳入与排除冲突、不支持类别报告配置路径与原因", () => {
    const catalog = buildSourceCatalog(
      {
        config: { search: { exa: { enabled: true }, tavily: { enabled: true } } },
        secrets: { search: NATIVE_SECRETS.search },
      },
      { reverseCategory: "search_by_image" },
    );
    const plan = buildRoutePlan({
      categories: ["news"],
      query: "q",
      catalog,
      routing: {
        categories: {
          news: {
            resident: ["gateway.search:exa", "gateway.search:tavily"],
            rotating: ["gateway.search:exa"],
            exclude: ["gateway.search:tavily"],
            order: ["gateway.search:zhihu"],
          },
        },
      },
    });
    expect(plan.issues.some((issue) => issue.reason === "multiple_roles")).toBe(true);
    expect(plan.issues.some((issue) => issue.reason === "include_and_exclude")).toBe(true);
    expect(plan.issues.some((issue) => issue.reason === "unsupported_category")).toBe(true);
    expect(plan.issues.every((issue) => issue.path.includes("search.routing.categories.news"))).toBe(true);
  });

  it("R-03：未知源排在前面时冲突路径仍使用原始配置下标", () => {
    const catalog = buildSourceCatalog(
      { config: { search: {} }, secrets: {} },
      { reverseCategory: "search_by_image" },
    );
    const plan = buildRoutePlan({
      categories: ["news"],
      query: "q",
      catalog,
      routing: {
        categories: {
          news: {
            resident: ["missing-src", "gateway.search:zhihu"],
            rotating: ["gateway.search:zhihu"],
            order: ["missing-order", "gateway.search:zhihu", "gateway.search:zhihu"],
          },
        },
      },
    });
    const unsupported = plan.issues.find(
      (issue) => issue.reason === "unsupported_category" && issue.source === "gateway.search:zhihu",
    );
    expect(unsupported?.path).toContain("news.resident[1]");
    const duplicate = plan.issues.find((issue) => issue.reason === "duplicate_order");
    expect(duplicate?.path).toContain("news.order[2]");
    const multiple = plan.issues.find((issue) => issue.reason === "multiple_roles");
    expect(multiple?.path).toContain("news.resident[1]");
    expect(multiple?.path).toContain("news.rotating[0]");
  });

  it("A-03：自有类别冲突被拒绝并报告冲突源，已生效类别的源继续工作", async () => {
    const calls: string[] = [];
    // 让 native_override 声明 own=true 尝试覆盖原生类别
    setExternalEngineProviders([
      fakeProvider(
        "owner1",
        async () => {
          calls.push("owner1");
          return okResult("Owner1 Hit");
        },
        { categories: ["custom_cat"] },
      ),
      fakeProvider(
        "owner2",
        async () => {
          calls.push("owner2");
          return okResult("Owner2 Hit");
        },
        { categories: ["custom_cat", "general"] },
      ),
      {
        ...fakeProvider("native_override", async () => okResult("Override Hit"), { categories: ["news"] }),
        capabilities: () => [{ category: "news", own: true }],
      },
    ]);
    const catalog = buildSourceCatalog(
      { config: { search: {} }, secrets: {} },
      { reverseCategory: "search_by_image" },
    );
    expect(catalog.conflicts.some((c) => c.reason === "duplicate_owner" && c.category === "custom_cat" && c.sources.includes("gateway.search:owner1") && c.sources.includes("gateway.search:owner2"))).toBe(true);
    expect(catalog.conflicts.some((c) => c.reason === "native_override" && c.category === "news" && c.sources.includes("gateway.search:native_override"))).toBe(true);
    const custom = catalog.categoryByName.get("custom_cat");
    expect(custom?.owner).toBe("gateway.search:owner1");
    expect(custom?.sources).toEqual(["gateway.search:owner1"]);

    const res = await makeSvc({
      search: { routing: { categories: { custom_cat: { mode: "auto", exclude: ["web"] } } } },
    }).svc.search({ query: "custom", categories: "custom_cat" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Owner1 Hit");
    expect(calls).toEqual(["owner1"]);
  });

  it.each([
    { label: "未确认声明在前", order: ["impostor", "owner"] as const },
    { label: "确认 owner 在前", order: ["owner", "impostor"] as const },
  ])("A-03 扩展：$label 时自有类别只归确认 owner，非 owner 与 SearXNG 均不执行", async ({ order }) => {
    let ownerCalls = 0;
    let impostorCalls = 0;
    const owner = fakeProvider(
      "owner",
      async () => {
        ownerCalls += 1;
        return okResult("Owner Hit");
      },
      { categories: ["custom_cat"] },
    );
    const impostor: EngineProvider = {
      ...fakeProvider("impostor", async () => {
        impostorCalls += 1;
        return okResult("Impostor Hit");
      }),
      capabilities: () => [{ category: "custom_cat", own: false, requiresQuery: true }],
    };
    const providerByName = { owner, impostor } as const;
    setExternalEngineProviders(order.map((name) => providerByName[name]));
    const fetchCalls = stubFetch(() => jsonResponse({ results: [] }));
    const catalog = buildSourceCatalog(
      { config: { search: {} }, secrets: {} },
      { reverseCategory: "search_by_image" },
    );
    expect(catalog.conflicts).toEqual([]);
    const custom = catalog.categoryByName.get("custom_cat");
    expect(custom).toMatchObject({
      kind: "owned",
      owner: "gateway.search:owner",
      requiresQuery: true,
    });
    expect(custom?.sources).toEqual(["gateway.search:owner"]);
    expect(
      catalog.byId.get("gateway.search:owner")?.capabilities.some((cap) => cap.category === "custom_cat"),
    ).toBe(true);
    expect(
      catalog.byId.get("gateway.search:impostor")?.capabilities.some((cap) => cap.category === "custom_cat"),
    ).toBe(false);

    const { svc } = makeSvc({
      search: { routing: { categories: { custom_cat: { mode: "auto" } } } },
    });
    const auto = await svc.search({ query: "owned auto", categories: "custom_cat" });
    expect(auto.ok, auto.text).toBe(true);
    expect(auto.text).toContain("Owner Hit");
    expect(ownerCalls).toBe(1);
    expect(impostorCalls).toBe(0);
    expect(fetchCalls).toHaveLength(0);

    const explicit = await svc.search({
      query: "owned explicit non-owner",
      categories: "custom_cat",
      engines: "gateway.search:impostor",
    });
    expect(explicit.ok).toBe(false);
    expect(explicit.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(explicit.text).toContain("gateway.search:impostor");
    expect(ownerCalls).toBe(1);
    expect(impostorCalls).toBe(0);
    expect(fetchCalls).toHaveLength(0);

    setExternalEngineProviders(
      order.map((name) => providerByName[name]).map((provider) =>
        provider.id === "gateway.search:owner" ? { ...provider, enabled: () => false } : provider,
      ),
    );
    const disabledSvc = makeSvc({
      search: { routing: { categories: { custom_cat: { mode: "auto" } } } },
    }).svc;
    const disabled = await disabledSvc.search({ query: "owned disabled", categories: "custom_cat" });
    expect(disabled.ok).toBe(false);
    expect(disabled.text).toContain("Fake owner");
    expect(ownerCalls).toBe(1);
    expect(impostorCalls).toBe(0);
    expect(fetchCalls).toHaveLength(0);
  });

  it("A-03 扩展：配置的 reverse_image.category 受原生类别保护，不可被自有声明覆盖", () => {
    setExternalEngineProviders([
      {
        ...fakeProvider("reverse_claim", async () => okResult("Reverse Claim Hit")),
        capabilities: () => [{ category: "custom_rev", own: true, requiresQuery: false }],
      },
    ]);
    const catalog = buildSourceCatalog(
      { config: { search: { reverse_image: { category: "custom_rev" } } }, secrets: {} },
      { reverseCategory: "custom_rev" },
    );
    expect(
      catalog.conflicts.some(
        (conflict) =>
          conflict.reason === "native_override" &&
          conflict.category === "custom_rev" &&
          conflict.sources.includes("gateway.search:reverse_claim"),
      ),
    ).toBe(true);
    const entry = catalog.categoryByName.get("custom_rev");
    expect(entry?.kind).toBe("native");
    expect(entry?.owner).toBeUndefined();
    expect(entry?.sources).not.toContain("gateway.search:reverse_claim");
    expect(
      catalog.byId
        .get("gateway.search:reverse_claim")
        ?.capabilities.some((cap) => cap.category === "custom_rev"),
    ).toBe(false);
  });

  it("未配置 reverse_image.sources 时仅启用内置反图源，反图插件需显式列入", () => {
    const plugin: EngineProvider = {
      id: "gateway.reverse_image:pixivrev",
      group: "gateway.reverse_image",
      name: "pixivrev",
      kind: "gateway",
      displayName: "Pixiv Reverse",
      capabilities: () => [{ category: "search_by_image", requiresQuery: false }],
      available: () => true,
      runtime: { kind: "reverse_image", search: async () => ({ ok: true, latencyMs: 0, results: [] }) },
    };
    setExternalEngineProviders([plugin]);
    try {
      const omitted = buildSourceCatalog({ config: { search: { reverse_image: {} } }, secrets: {} });
      expect(omitted.byId.get("gateway.reverse_image:tracemoe")?.enabled).toBe(true);
      expect(omitted.byId.get("gateway.reverse_image:pixivrev")?.enabled).toBe(false);
      const configured = buildSourceCatalog({
        config: { search: { reverse_image: { sources: ["pixivrev"] } } },
        secrets: {},
      });
      expect(configured.byId.get("gateway.reverse_image:pixivrev")?.enabled).toBe(true);
    } finally {
      resetExternalEngineProvidersForTests();
    }
  });

  it("E-04：新调度器单源结果在 rerank.enabled 时按 score×engine_boost 重排", async () => {
    setExternalEngineProviders([
      fakeProvider("unsorted", async () =>
        webSearchResult(
          [
            { url: "https://u.example/low", title: "Low Score", content: "low", engine: "fake", score: 0.2 },
            { url: "https://u.example/high", title: "High Score", content: "high", engine: "fake", score: 0.9 },
          ],
          1,
        ),
      ),
    ]);
    const { svc } = makeSvc({
      rerank: { enabled: true, engine_boost: {} },
      search: {
        routing: {
          categories: {
            general: {
              mode: "auto",
              rotating: ["gateway.search:unsorted"],
              exclude: ["web"],
              fanout: 1,
            },
          },
        },
      },
    });
    const res = await svc.search({ query: "rerank single", categories: "general" });
    expect(res.ok).toBe(true);
    expect(res.text.indexOf("High Score")).toBeGreaterThan(0);
    expect(res.text.indexOf("High Score")).toBeLessThan(res.text.indexOf("Low Score"));
  });

  it("A-11/T-04：并发源耗时可区分墙钟/累计工作量，并定位阻塞源", async () => {
    const slow = (ms: number, title: string) => async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return okResult(title);
    };
    setExternalEngineProviders([
      fakeProvider("fast", slow(15, "Fast Hit")),
      fakeProvider("slow", slow(45, "Slow Hit")),
    ]);
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          routing: {
            categories: {
              general: {
                mode: "auto",
                resident: ["gateway.search:fast"],
                rotating: ["gateway.search:slow"],
                exclude: ["web"],
                fanout: 1,
              },
            },
          },
        },
      },
      makeSecrets(),
      (m) => metrics.push(m),
    );
    const start = performance.now();
    const res = await svc.search({ query: "parallel", categories: "general" });
    const wall = performance.now() - start;
    expect(res.ok).toBe(true);
    const m = metrics.at(-1)!;
    expect(m.criticalPath).toBeDefined();
    expect(m.criticalPath!.upstreamWorkMs).toBeGreaterThanOrEqual(45);
    expect(m.criticalPath!.upstreamSpanMs).toBeLessThan(m.criticalPath!.upstreamWorkMs);
    expect(wall).toBeLessThan(m.criticalPath!.upstreamWorkMs + 60);
    expect(m.criticalPath!.blockingSource).toBe("gateway.search:slow");
    const fast = m.sourceMetrics?.find((s) => s.sourceId === "gateway.search:fast")!;
    const slowMetric = m.sourceMetrics?.find((s) => s.sourceId === "gateway.search:slow")!;
    expect(fast.startedAtMs!).toBeLessThan(slowMetric.endedAtMs!);
    expect(slowMetric.startedAtMs!).toBeLessThan(fast.endedAtMs!);
  });
});

describe("类别限定、自有类别、错误语义与观测边界", () => {
  it("未注册的网关源、相互冲突的源限定不转至 SearXNG 或集合外的源", async () => {
    const calls = stubFetch(nativeFetchHandler());
    const { svc } = makeSvc({ search: { exa: { enabled: true } } }, NATIVE_SECRETS);
    for (const request of [
      { engines: "gateway.search:missing" },
      { categories: "gateway.search:missing:news" },
      { engines: "bing", categories: "gateway.search:exa:news" },
    ]) {
      const result = await svc.search({ query: "exclusive", ...request });
      expect(result).toMatchObject({ ok: false, code: ErrorCodes.SEARCH_INVALID });
    }
    expect(calls).toHaveLength(0);
  });

  it("具名 SearXNG 引擎仅按本类别策略调度，显式集合去重且不放大为无筛选调用", async () => {
    const calls = stubFetch((call) => call.url.endsWith("/config")
      ? jsonResponse({ engines: [{ name: "bing", enabled: true }, { name: "google", enabled: true }] })
      : jsonResponse({ results: [] }));
    const routing = {
      categories: {
        general: { mode: "auto" as const, exclude: ["web"] },
        news: { mode: "auto" as const, rotating: ["web:bing"] },
      },
    };
    const { svc } = makeSvc({ search: { routing } });
    const searchCalls = () => calls.filter((call) => call.url.includes("/search?"));
    const exaCalls = () => calls.filter((call) => call.url.startsWith("https://api.exa.ai"));
    await svc.search({ query: "general" });
    expect(calls).toHaveLength(0);

    // 旧隐式裸引擎名回退已移除：裸名在出站前拒绝。
    const shortName = await svc.search({ query: "bare engine", categories: "news", engines: "bing" });
    expect(shortName.ok).toBe(false);
    expect(shortName.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(calls).toHaveLength(0);

    const cases = [
      { label: "聚合与具名去重", categories: "news", engines: "web,web:bing", expected: ["bing"] },
      { label: "显式多个具名", categories: "news", engines: "web:bing,web:google", expected: ["bing", "google"] },
      { label: "源限定配聚合与具名", categories: "web:News", engines: "web,web:bing", expected: ["bing"] },
      { label: "源限定配具名加额外具名", categories: "web:News", engines: "web:bing,web:google", expected: ["bing", "google"] },
    ];
    for (const { label, categories, engines, expected } of cases) {
      const before = searchCalls().length;
      const result = await svc.search({ query: label, categories, engines });
      expect(result.ok, `${label}: ${result.text}`).toBe(true);
      const added = searchCalls().slice(before);
      expect(added, label).toHaveLength(expected.length);
      const paramsCalls = added.map((call) => new URL(call.url).searchParams);
      expect(paramsCalls.map((params) => params.get("engines")).sort(), label).toEqual(
        [...expected].sort(),
      );
      for (const params of paramsCalls) {
        expect(params.get("engines"), label).toBeTruthy();
        expect(params.get("categories"), label).toBeNull();
      }
    }

    // 明确启用 Exa：web 源类别限定只保留 web 具名源，不调用显式混入的网关源。
    const exaSvc = makeSvc(
      { search: { exa: { enabled: true }, routing } },
      NATIVE_SECRETS,
    ).svc;
    const beforeMixed = searchCalls().length;
    const mixed = await exaSvc.search({
      query: "qualified mixed gateway",
      categories: "web:News",
      engines: "gateway.search:exa,web:bing",
    });
    expect(mixed.ok, mixed.text).toBe(true);
    const mixedCalls = searchCalls().slice(beforeMixed);
    expect(mixedCalls).toHaveLength(1);
    expect(new URL(mixedCalls[0]!.url).searchParams.get("engines")).toBe("bing");
    expect(new URL(mixedCalls[0]!.url).searchParams.get("categories")).toBeNull();
    expect(exaCalls()).toHaveLength(0);
  });

  it("无执行实现的自有类别不会让 SearXNG 接管", async () => {
    const calls = stubFetch(nativeFetchHandler());
    const owner = fakeProvider("no_runtime", async () => okResult("unreachable"), { categories: ["owned_only"] });
    setExternalEngineProviders([{ ...owner, runtime: undefined }]);
    const result = await makeSvc().svc.search({ query: "owned", categories: "owned_only" });
    expect(result.ok).toBe(false);
    expect(result.text).toContain("未提供执行实现");
    expect(calls).toHaveLength(0);
  });

  it("D-02：已注册完整源标识可限定类别，且不绕过启用/凭据检查", async () => {
    const calls = stubFetch(nativeFetchHandler());
    const { svc } = makeSvc(
      { search: { exa: { enabled: true } } },
      NATIVE_SECRETS,
    );
    const qualified = await svc.search({ query: "qualified news", categories: "gateway.search:exa:news" });
    expect(qualified.ok).toBe(true);
    expect(qualified.text).toContain("Exa Hit");
    const exaCall = calls.find((call) => call.url.startsWith("https://api.exa.ai"));
    expect(exaCall?.body).toMatchObject({ category: "news" });
    expect(calls.some((call) => call.url.startsWith("http://searxng.test"))).toBe(false);

    // 未启用/无凭据的源：限定名不放宽检查，也不会静默转通用搜索
    const disabledSvc = makeSvc({ search: { exa: { enabled: false } } }, NATIVE_SECRETS).svc;
    const disabled = await disabledSvc.search({
      query: "qualified disabled",
      categories: "gateway.search:exa:news",
    });
    expect(disabled.ok).toBe(false);
    expect(disabled.text).toContain("Exa");
    expect(disabled.text).toContain("已禁用");

    const noKey = makeSvc({ search: { exa: { enabled: true } } }, makeSecrets()).svc;
    const missing = await noKey.search({
      query: "qualified missing key",
      categories: "gateway.search:exa:news",
    });
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe(ErrorCodes.SEARCH_AUTH_REQUIRED);
    expect(missing.text).toContain("Exa");
  });

  it("同类别上次有效计划不复用：显式 A 后显式 B 路由配置失效返回 SEARCH_INVALID", async () => {
    const calls: string[] = [];
    let cCategories = ["general"];
    const providerA = fakeProvider("planA", async () => {
      calls.push("A");
      return okResult("Plan A Hit");
    });
    const providerB = fakeProvider("planB", async () => {
      calls.push("B");
      return okResult("Plan B Hit");
    });
    const providerC: EngineProvider = {
      ...fakeProvider("planC", async () => {
        calls.push("C");
        return okResult("Plan C Hit");
      }),
      capabilities: () => cCategories.map((category) => ({ category, requiresQuery: true })),
    };
    setExternalEngineProviders([providerA, providerB, providerC]);
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          routing: {
            categories: {
              general: {
                mode: "auto",
                rotating: ["gateway.search:planC"],
                exclude: ["web"],
                fanout: 1,
              },
            },
          },
        },
      },
      makeSecrets(),
      (m) => metrics.push(m),
    );
    const first = await svc.search({
      query: "explicit A",
      categories: "general",
      engines: "gateway.search:planA",
    });
    expect(first.ok, first.text).toBe(true);
    expect(first.text).toContain("Plan A Hit");
    expect(calls).toEqual(["A"]);

    cCategories = ["news"];
    const second = await svc.search({
      query: "explicit B",
      categories: "general",
      engines: "gateway.search:planB",
    });
    expect(second.ok).toBe(false);
    expect(second.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(second.text).toContain("gateway.search:planC");
    expect(calls).toEqual(["A"]);
    expect(metrics.at(-1)).toMatchObject({
      outcome: "invalid",
      errorCode: ErrorCodes.SEARCH_INVALID,
    });
  });

  it("SearXNG 具名引擎可路由到原生非通用类别并实际调用该引擎", async () => {
    const calls = stubFetch((call) => {
      if (call.url.startsWith("http://searxng.test/config")) {
        return jsonResponse({
          engines: [{ name: "google", enabled: true, categories: ["news"] }],
          categories: ["news"],
        });
      }
      return jsonResponse({
        results: [
          {
            url: "https://news.example/google",
            title: "Google News Hit",
            content: "news",
            engine: "google",
            score: 0.7,
          },
        ],
      });
    });
    const { svc } = makeSvc({
      search: {
        routing: {
          categories: {
            news: { mode: "auto", resident: ["web:google"] },
          },
        },
      },
    });
    const res = await svc.search({ query: "latest", categories: "news" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Google News Hit");
    const searchCall = calls.find((call) => call.url.includes("/search?"));
    expect(new URL(searchCall!.url).searchParams.get("engines")).toBe("google");

    const explicit = await svc.search({
      query: "latest explicit",
      categories: "news",
      engines: "web:google",
    });
    expect(explicit.ok, explicit.text).toBe(true);
    expect(explicit.text).toContain("Google News Hit");
    const searchCalls = calls.filter((call) => call.url.includes("/search?"));
    expect(searchCalls).toHaveLength(2);
    expect(new URL(searchCalls[1]!.url).searchParams.get("engines")).toBe("google");
  });

  it("插件自有类别禁止经显式具名/裸名/未注册具名 SearXNG 转发；原生类别仍放行", async () => {
    const calls = stubFetch((call) => {
      if (call.url.startsWith("http://searxng.test/config")) {
        return jsonResponse({
          engines: [{ name: "google", enabled: true }],
          categories: ["general", "news"],
        });
      }
      if (call.url.startsWith("http://searxng.test/search")) {
        return jsonResponse({
          results: [
            {
              url: "https://news.example/google",
              title: "Google News Hit",
              content: "news",
              engine: "google",
              score: 0.7,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${call.url}`);
    });
    let ownerCalls = 0;
    setExternalEngineProviders([
      fakeProvider(
        "owned",
        async () => {
          ownerCalls += 1;
          return okResult("Owned Hit");
        },
        { categories: ["custom_cat"] },
      ),
    ]);
    const svc = makeSvc({
      search: {
        routing: {
          categories: {
            news: { mode: "auto", resident: ["web:google"] },
          },
        },
      },
    }).svc;
    const searchCalls = () => calls.filter((call) => call.url.includes("/search?"));

    const blocked = await svc.search({
      query: "owned named",
      categories: "custom_cat",
      engines: "web:google",
    });
    expect(blocked.ok, blocked.text).toBe(false);
    expect(blocked.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(blocked.text).toContain("custom_cat");
    for (const engines of ["google", "web:unregistered"]) {
      const unknown = await svc.search({ query: `owned ${engines}`, categories: "custom_cat", engines });
      expect(unknown.ok, `${engines}: ${unknown.text}`).toBe(false);
      expect(unknown.code).toBe(ErrorCodes.SEARCH_INVALID);
    }
    expect(searchCalls()).toHaveLength(0);
    expect(calls).toHaveLength(0);

    const owner = await svc.search({
      query: "owned direct",
      categories: "custom_cat",
      engines: "gateway.search:owned",
    });
    expect(owner.ok, owner.text).toBe(true);
    expect(owner.text).toContain("Owned Hit");
    expect(ownerCalls).toBe(1);

    const news = await svc.search({ query: "news explicit", categories: "news", engines: "web:google" });
    expect(news.ok, news.text).toBe(true);
    expect(news.text).toContain("Google News Hit");
    expect(searchCalls()).toHaveLength(1);
    expect(new URL(searchCalls()[0]!.url).searchParams.get("engines")).toBe("google");

    const unauthorizedUnknown = await svc.search({
      query: "unknown named",
      categories: "mystery",
      engines: "web:google",
    });
    expect(unauthorizedUnknown.ok).toBe(false);
    expect(unauthorizedUnknown.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(searchCalls()).toHaveLength(1);
  });

  it("显式 engines 命中歧义短名时返回参数错误，不擅自转发给 SearXNG", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));
    setExternalEngineProviders([
      {
        id: "gateway.reverse_image:dup",
        group: "gateway.reverse_image",
        name: "dup",
        kind: "gateway",
        displayName: "Reverse Dup",
        capabilities: () => [{ category: "search_by_image", requiresQuery: false }],
        available: () => true,
        runtime: {
          kind: "reverse_image",
          search: async () => ({ ok: true, latencyMs: 0, results: [] }),
        },
      },
      fakeProvider("dup", async () => okResult("Search Dup")),
    ]);
    const { svc } = makeSvc();
    const res = await svc.search({ query: "ambiguous explicit", engines: "dup" });
    expect(res.ok).toBe(false);
    expect(res.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(res.text).toContain("有歧义");
    expect(res.text).toContain("gateway.reverse_image:dup");
    expect(res.text).toContain("gateway.search:dup");
    expect(calls).toHaveLength(0);
  });

  it("A-08/P-06：明确额度耗尽后同次继续尝试其它入口，后续不再出站已耗尽来源", async () => {
    let quotaCalls = 0;
    let siblingCalls = 0;
    setExternalEngineProviders([
      fakeProvider(
        "quotaSharedA",
        async () => {
          quotaCalls += 1;
          return {
            ok: false,
            latencyMs: 1,
            error: { kind: "api", message: "quota exhausted", quotaExhausted: true, retryable: false },
          };
        },
        { account: "shared-quota" },
      ),
      fakeProvider(
        "quotaSharedB",
        async () => {
          siblingCalls += 1;
          return okResult("Quota Sibling Hit");
        },
        { account: "shared-quota" },
      ),
    ]);
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          routing: {
            categories: {
              general: {
                mode: "auto",
                rotating: ["gateway.search:quotaSharedA", "gateway.search:quotaSharedB"],
                exclude: ["web"],
                fanout: 1,
              },
            },
          },
        },
      },
      makeSecrets(),
      (m) => metrics.push(m),
    );
    const first = await svc.search({ query: "quota auto", categories: "general" });
    expect(first.ok, first.text).toBe(true);
    expect(first.text).toContain("Quota Sibling Hit");
    expect(quotaCalls).toBe(1);
    expect(siblingCalls).toBe(1);
    expect(lastMetricSourceById(metrics, "gateway.search:quotaSharedA")).toMatchObject({
      called: true,
      status: "failed",
      error: { quotaExhausted: true },
    });
    expect(lastMetricSourceById(metrics, "gateway.search:quotaSharedB")).toMatchObject({
      called: true,
      status: "success",
    });

    const later = await svc.search({
      query: "quota sibling later",
      categories: "general",
      engines: "gateway.search:quotaSharedB",
    });
    expect(later.ok, later.text).toBe(true);
    expect(siblingCalls).toBe(2);
    const again = await svc.search({
      query: "quota original later",
      categories: "general",
      engines: "gateway.search:quotaSharedA",
    });
    expect(again.ok).toBe(false);
    expect(again.code).toBe(ErrorCodes.SEARCH_UPSTREAM);
    expect(again.text).toMatch(/额度过?耗尽|quota_exhausted/);
    expect(quotaCalls).toBe(1);
    expect(lastMetricSourceById(metrics, "gateway.search:quotaSharedA")).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "quota_exhausted",
    });
  });

  it("C-04/E-04：新调度路径仅在 /config 确认 SearXNG 未声明时保留未知类别提示", async () => {
    let configCalls = 0;
    const calls = stubFetch((call) => {
      if (call.url.startsWith("http://searxng.test/config")) {
        configCalls += 1;
        return jsonResponse({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
      }
      if (call.url.startsWith("http://searxng.test/search")) {
        return jsonResponse({
          results: [
            {
              url: "https://searxng.example/mystery",
              title: "Mystery Hit",
              content: "mystery",
              engine: "mock",
              score: 0.8,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${call.url}`);
    });
    const { svc } = makeSvc(
      { search: { exa: { enabled: true } } },
      NATIVE_SECRETS,
    );
    const res = await svc.search({ query: "mystery query", categories: "mystery" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Mystery Hit");
    expect(res.text).toContain("类别 mystery 未被 web 声明");
    expect(configCalls).toBe(1);
    expect(calls.some((call) => call.url.startsWith("http://searxng.test/search"))).toBe(true);
  });

  it("C-04/E-04：SearXNG /config 声明的长尾类别不误报未声明", async () => {
    let configCalls = 0;
    stubFetch((call) => {
      if (call.url.startsWith("http://searxng.test/config")) {
        configCalls += 1;
        return jsonResponse({ engines: [{ name: "mock", enabled: true }], categories: ["general", "longtail"] });
      }
      if (call.url.startsWith("http://searxng.test/search")) {
        return jsonResponse({
          results: [
            {
              url: "https://searxng.example/longtail",
              title: "Longtail Hit",
              content: "longtail",
              engine: "mock",
              score: 0.8,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${call.url}`);
    });
    const { svc } = makeSvc(
      { search: { exa: { enabled: true } } },
      NATIVE_SECRETS,
    );
    const res = await svc.search({ query: "longtail query", categories: "longtail" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Longtail Hit");
    expect(res.text).not.toContain("未被 web 声明");
    expect(configCalls).toBe(1);
  });

  it("C-04/E-04：SearXNG /config 不可用时无法确认类别，不谎报未声明", async () => {
    stubFetch((call) => {
      if (call.url.startsWith("http://searxng.test/config")) {
        return jsonResponse({}, 500);
      }
      if (call.url.startsWith("http://searxng.test/search")) {
        return jsonResponse({
          results: [
            {
              url: "https://searxng.example/unconfirmed",
              title: "Unconfirmed Hit",
              content: "unconfirmed",
              engine: "mock",
              score: 0.8,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${call.url}`);
    });
    const { svc } = makeSvc(
      { search: { exa: { enabled: true } } },
      NATIVE_SECRETS,
    );
    const res = await svc.search({ query: "unconfirmed query", categories: "unconfirmed" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Unconfirmed Hit");
    expect(res.text).not.toContain("未被 web 声明");
  });

  it("P-04：纯原生请求不触发 SearXNG /config 探测", async () => {
    const calls = stubFetch(nativeFetchHandler());
    const { svc } = makeSvc(
      {
        search: {
          exa: { enabled: true },
          routing: {
            categories: {
              general: { mode: "auto", rotating: ["gateway.search:exa"], fallback: ["web"] },
            },
          },
        },
      },
      NATIVE_SECRETS,
    );
    const res = await svc.search({ query: "native only", categories: "general" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Exa Hit");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.startsWith("https://api.exa.ai/search")).toBe(true);
    expect(calls.some((call) => call.url.includes("/config"))).toBe(false);
  });

  it("D-02：secrets.search 切片即可提供原生源密钥", async () => {
    const calls = stubFetch(nativeFetchHandler());
    const settings = makeSettings({
      rerank: { enabled: false, engine_boost: {} },
      search: {
        sources: {
          web: { type: "searxng", url: "http://searxng.test", timeout_ms: 200 },
        },
        max_concurrent: 2,
        request_timeout_ms: 500,
        exa: { enabled: true },
      },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, NATIVE_SECRETS),
      domainFilter,
      silentLogger,
    );
    const res = await svc.search({
      query: "secrets fallback",
      categories: "general",
      engines: "gateway.search:exa",
    });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Exa Hit");
    expect(calls.find((call) => call.url.startsWith("https://api.exa.ai"))?.headers["x-api-key"]).toBe(
      "exa-test-key",
    );
  });

  it("D-02：web:<类别> 限定名转发时去掉源前缀并保留类别语义", async () => {
    const calls = stubFetch((call) => {
      if (call.url.startsWith("http://searxng.test/")) {
        return jsonResponse({
          results: [
            {
              url: "https://searxng.example/hit",
              title: "Qualified Searx Hit",
              content: "hit",
              engine: "mock",
              score: 0.8,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${call.url}`);
    });
    const { svc } = makeSvc();
    const news = await svc.search({ query: "qualified searx news", categories: "web:News" });
    expect(news.ok).toBe(true);
    expect(news.text).toContain("Qualified Searx Hit");
    const newsUrl = new URL(calls.find((call) => call.url.includes("/search?"))!.url);
    expect(newsUrl.searchParams.get("categories")).toBe("News");

    const images = await svc.search({ query: "qualified searx images", categories: "web:images" });
    expect(images.ok).toBe(true);
    const searches = calls.filter((call) => call.url.includes("/search?"));
    expect(searches).toHaveLength(2);
    const imageUrl = new URL(searches[1]!.url);
    expect(imageUrl.searchParams.get("categories")).toBe("images");
  });

  it("显式 engines 同时给 web 与具名引擎时只产生一个搜索源候选与源记录", async () => {
    const calls = stubFetch((call) => {
      if (call.url === "http://searxng.test/config") {
        return jsonResponse({ engines: [{ name: "bing", enabled: true }], categories: ["general"] });
      }
      if (call.url.startsWith("http://searxng.test/search")) {
        return jsonResponse({
          results: [
            {
              url: "https://searxng.example/dup",
              title: "Searx Once",
              content: "once",
              engine: "bing",
              score: 0.8,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${call.url}`);
    });
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          routing: { categories: { general: { mode: "auto", rotating: ["web:bing"] } } },
        },
      },
      makeSecrets(),
      (m) => metrics.push(m),
    );
    const res = await svc.search({
      query: "explicit web plus named engine",
      categories: "general",
      engines: "web,web:bing",
    });
    expect(res.ok, res.text).toBe(true);
    expect(res.text).toContain("Searx Once");
    expect(calls.filter((call) => call.url.includes("/search?"))).toHaveLength(1);
    const metric = metrics.at(-1)!;
    const ids = metric.routePlan?.candidates.map((candidate) => candidate.sourceId) ?? [];
    expect(ids).toHaveLength(1);
    expect(["web", "web:bing"]).toContain(ids[0]);
    expect(metric.sourceMetrics).toHaveLength(1);
    expect(metric.sourceMetrics?.[0]?.sourceId).toBe(ids[0]);
    expect(metric.sourceMetrics?.[0]).toMatchObject({ called: true, status: "success" });
  });

  it("C-02：自有热榜类别直接调用所属源且允许空关键词；不可用时不得静默改通用搜索", async () => {
    let received: RecordedHotOptions | undefined;
    const hotProvider = makeHotOwnerProvider((options) => {
      received = options;
    });
    setExternalEngineProviders([hotProvider]);
    const { svc } = makeSvc({
      search: {
        routing: { categories: { hot_cat: { mode: "auto" } } },
      },
    });
    const ok = await svc.search({ query: "", categories: "hot_cat" });
    expect(ok.ok).toBe(true);
    expect(ok.text).toContain("Hot Hit");
    expect(received?.query).toBe("");
    expect(received?.categories).toEqual(["hot_cat"]);
    expect(received?.signal).toBeInstanceOf(AbortSignal);
    expect(recordedKeys(received)).not.toContain("hot");
    expect(recordedKeys(received)).not.toContain("limit");
    expect(recordedKeys(received)).not.toContain("timeoutMs");
    expect(recordedKeys(received)).not.toContain("category");
    for (const key of recordedKeys(received)) {
      expect(["categories", "recallLimit", "signal"]).toContain(key);
    }

    // 同类别换到禁用源后直接报错，不调用 SearXNG
    const calls = stubFetch(() => jsonResponse({ results: [] }));
    setExternalEngineProviders([{ ...hotProvider, enabled: () => false }]);
    const disabledSvc = makeSvc({
      search: {
        routing: { categories: { hot_cat: { mode: "auto" } } },
      },
    }).svc;
    const failed = await disabledSvc.search({ query: "", categories: "hot_cat" });
    expect(failed.ok).toBe(false);
    expect(failed.text).toContain("Hot Owner");
    expect(calls).toHaveLength(0);
  });

  it("E-03/T-02：真实重复调用不复用先前结果，失败或空结果不返回历史语料", async () => {
    let calls = 0;
    let mode: "hit" | "empty" | "fail" = "hit";
    stubFetch((call) => {
      if (call.url.startsWith("https://api.exa.ai/search")) {
        calls += 1;
        if (mode === "hit") {
          return jsonResponse({
            results: [
              { url: "https://exa.example/repeat", title: "First Real Hit", highlights: ["first"] },
            ],
          });
        }
        if (mode === "empty") return jsonResponse({ results: [] });
        return jsonResponse({ error: "upstream down" }, 500);
      }
      return nativeFetchHandler()(call);
    });
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      { search: { exa: { enabled: true } } },
      NATIVE_SECRETS,
      (m) => metrics.push(m),
    );
    const first = await svc.search({
      query: "repeated query",
      categories: "general",
      engines: "gateway.search:exa",
    });
    expect(first.ok).toBe(true);
    expect(first.text).toContain("First Real Hit");
    expect(calls).toBe(1);
    expect(metrics.at(-1)).toMatchObject({
      outcome: "success",
      finalCount: 1,
      resultSources: ["gateway.search:exa"],
    });

    mode = "empty";
    const second = await svc.search({
      query: "repeated query",
      categories: "general",
      engines: "gateway.search:exa",
    });
    expect(second.ok).toBe(true);
    expect(second.text).toContain("没有找到结果");
    expect(second.text).not.toContain("First Real Hit");
    expect(second.text).not.toContain("本地缓存");
    expect(calls).toBe(2);
    expect(metrics.at(-1)).toMatchObject({
      outcome: "empty",
      finalCount: 0,
      resultSources: [],
    });
    expect(metrics.at(-1)).not.toHaveProperty("localOnly");

    mode = "fail";
    const third = await svc.search({
      query: "repeated query",
      categories: "general",
      engines: "gateway.search:exa",
    });
    expect(calls).toBe(3);
    expect(third.ok).toBe(false);
    expect(third.code).toBe(ErrorCodes.SEARCH_UPSTREAM);
    expect(third.text).not.toContain("First Real Hit");
    expect(third.text).not.toContain("本地缓存");
    expect(metrics.at(-1)).toMatchObject({
      outcome: "upstream_error",
      finalCount: 0,
      resultSources: [],
    });
  });

  it("T-01/T-02：参数校验失败的单请求也产生完整终态记录（finalCount/resultSources）", async () => {
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc({ search: { exa: { enabled: true } } }, NATIVE_SECRETS, (m) => metrics.push(m));
    const res = await svc.search({ query: "  ", categories: "general", timeoutMs: 100 });
    expect(res.ok).toBe(false);
    expect(res.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({
      outcome: "invalid",
      errorCode: ErrorCodes.SEARCH_INVALID,
      finalCount: 0,
      resultSources: [],
      resultLimit: expect.any(Number),
      totalBudgetMs: 100,
    });
  });

  it("D-06：部分源空结果、部分源失败且最终为空时保留失败信息并标记不完整", async () => {
    setExternalEngineProviders([
      fakeProvider("partialEmpty", async () => ({ ok: true, latencyMs: 1, results: [] })),
      fakeProvider("partialFail", async () => ({
        ok: false,
        latencyMs: 1,
        error: { kind: "network", message: "boom network" },
      })),
    ]);
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          routing: {
            categories: {
              general: {
                mode: "auto",
                rotating: ["gateway.search:partialEmpty", "gateway.search:partialFail"],
                exclude: ["web"],
                fanout: 1,
              },
            },
          },
        },
      },
      makeSecrets(),
      (m) => metrics.push(m),
    );
    const res = await svc.search({ query: "partial", categories: "general" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("没有找到结果");
    expect(res.text).toContain("Fake partialFail");
    expect(res.text).toContain("boom network");
    const m = metrics.at(-1)!;
    expect(m.outcome).toBe("partial_empty");
    expect(m.incomplete).toBe(true);
    expect(m.sourceMetrics?.find((s) => s.sourceId === "gateway.search:partialEmpty")?.status).toBe("empty");
    expect(m.sourceMetrics?.find((s) => s.sourceId === "gateway.search:partialFail")?.status).toBe("failed");
  });

  it("A-14/T-01：新调度路径下观测回调抛错不改变结果；语义关闭标记 disabled 且不调用向量", async () => {
    stubFetch(nativeFetchHandler());
    const throwingSink = () => {
      throw new Error("new scheduler metrics sink boom");
    };
    const metrics: SearchMetrics[] = [];
    let sinkShouldThrow = true;
    const { svc } = makeSvc(
      {
        search: {
          exa: { enabled: true },
          max_concurrent: 1,
          routing: {
            categories: {
              general: { mode: "auto", rotating: ["gateway.search:exa"], exclude: ["web"] },
            },
          },
        },
      },
      NATIVE_SECRETS,
      (m) => {
        if (sinkShouldThrow) throwingSink();
        metrics.push(m);
      },
    );
    const first = await svc.search({ query: "sink throw 1", categories: "general" });
    expect(first.ok).toBe(true);
    expect(first.text).toContain("Exa Hit");
    sinkShouldThrow = false;
    const second = await svc.search({ query: "sink throw 2", categories: "general" });
    expect(second.ok).toBe(true);
    expect(metrics).toHaveLength(1);
    expect(metrics[0]?.semanticStatus).toBe("disabled");
    expect(metrics[0]?.semantic).toBeNull();
  });

  it("S-06：源级并发上限与请求并发上限分别排队并记录 queueMs", async () => {
    let active = 0;
    let maxActive = 0;
    stubFetch((call) => {
      if (call.url.startsWith("https://api.exa.ai/search")) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            active -= 1;
            resolve(
              jsonResponse({
                results: [{ url: `https://exa.example/${call.body?.query}`, title: "Exa Queued", highlights: ["q"] }],
              }),
            );
          }, 25);
        });
      }
      return nativeFetchHandler()(call);
    });
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          exa: { enabled: true },
          max_concurrent: 2,
          source_concurrency: { "gateway.search:exa": 1 },
          routing: {
            categories: {
              general: { mode: "auto", rotating: ["gateway.search:exa"], exclude: ["web"] },
            },
          },
        },
      },
      NATIVE_SECRETS,
      (m) => metrics.push(m),
    );
    const [a, b] = await Promise.all([
      svc.search({ query: "src conc a", categories: "general" }),
      svc.search({ query: "src conc b", categories: "general" }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(maxActive).toBe(1);
    const exaMetrics = metrics
      .map((m) => m.sourceMetrics?.find((s) => s.sourceId === "gateway.search:exa"))
      .filter(Boolean) as NonNullable<SearchMetrics["sourceMetrics"]>;
    expect(exaMetrics).toHaveLength(2);
    expect(Math.max(...exaMetrics.map((m) => m!.queueMs ?? 0))).toBeGreaterThan(0);
  });

  it("DeepSeek 通过统一能力/路由模型参与新调度器并记录源级指标", async () => {
    const calls = stubFetch((call) => {
      if (call.url.startsWith("https://api.deepseek.com/v1/tools/search")) {
        return jsonResponse({
          results: [{ url: "https://deep.example/new", title: "DeepSeek New Scheduler", summary: "ds", rerank_score: 3 }],
        });
      }
      throw new Error(`unexpected ${call.url}`);
    });
    const secrets = makeSecrets({ search: { deepseek: { api_key: "deepseek-test-key" } } });
    const metrics: SearchMetrics[] = [];
    const { settings, svc } = makeSvc(
      {
        search: {
          deepseek: { enabled: true, mode: "raw" },
          routing: {
            categories: {
              general: {
                mode: "auto",
                resident: ["gateway.upstream:deepseek"],
                exclude: ["web"],
              },
            },
          },
        },
      },
      secrets,
      (m) => metrics.push(m),
    );
    expect(settings.search.routing.categories.general?.resident).toEqual(["gateway.upstream:deepseek"]);
    const res = await svc.search({ query: "deepseek new route", categories: "general" });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("DeepSeek New Scheduler");
    expect(calls).toHaveLength(1);
    const m = metrics.at(-1)!;
    expect(m.sourceMetrics?.find((s) => s.sourceId === "gateway.upstream:deepseek")).toMatchObject({
      role: "resident",
      called: true,
      status: "success",
    });
    expect(m.resultSources).toEqual(["gateway.upstream:deepseek"]);
    expect(m).not.toHaveProperty("generalUpstreams");
  });

  it("P-05：混合实例在请求前限制为本类别免费引擎，忽略意外返回的商业结果", async () => {
    const calls = stubFetch((call) => {
      if (call.url.startsWith("https://api.exa.ai/search")) {
        return jsonResponse({ results: [] });
      }
      if (call.url === "http://searxng.test/config") {
        return jsonResponse({ engines: [
          { name: "exaapi", enabled: true, categories: ["general"] },
          { name: "mock", enabled: true, categories: ["general"] },
          { name: "pictures", enabled: true, categories: ["images"] },
        ] });
      }
      if (call.url.startsWith("http://searxng.test/")) {
        return jsonResponse({
          results: [
            {
              url: "https://dup.example/exaapi",
              title: "Duplicate Exaapi",
              content: "should be dropped",
              engine: "exaapi",
              score: 0.9,
            },
            {
              url: "https://ok.example/searx",
              title: "Clean Searx Hit",
              content: "keep",
              engine: "mock",
              score: 0.8,
            },
          ],
        });
      }
      throw new Error(`unexpected ${call.url}`);
    });
    const { svc } = makeSvc(
      {
        search: {
          exa: { enabled: true },
          routing: {
            categories: {
              general: { mode: "auto", rotating: ["gateway.search:exa"], fallback: ["web"] },
            },
          },
        },
      },
      NATIVE_SECRETS,
    );
    const res = await svc.search({ query: "duplicate guard", categories: "general" });
    expect(res.ok).toBe(true);
    expect(res.text).not.toContain("Duplicate Exaapi");
    expect(res.text).toContain("Clean Searx Hit");
    const outgoing = calls.filter((c) => c.url.startsWith("http://searxng.test/search"));
    expect(outgoing).toHaveLength(1);
    const params = new URL(outgoing[0]!.url).searchParams;
    expect(params.get("engines")).toBe("mock");
    expect(params.has("categories")).toBe(false);
  });

  it("混合实例无对应免费源时不发送空引擎列表触发默认搜索", async () => {
    const calls = stubFetch((call) => call.url.endsWith("/config")
      ? jsonResponse({ engines: [{ name: "tavily", enabled: true, categories: ["general"] }] })
      : jsonResponse({ results: [] }));
    const metrics: SearchMetrics[] = [];
    const { svc } = makeSvc(
      {
        search: {
          exa: { enabled: true },
          routing: {
            categories: {
              general: { mode: "auto", rotating: ["gateway.search:exa"], fallback: ["web"] },
            },
          },
        },
      },
      NATIVE_SECRETS,
      (m) => metrics.push(m),
    );
    await svc.search({ query: "no free source" });
    expect(calls.some((c) => c.url.startsWith("http://searxng.test/search"))).toBe(false);
    expect(metrics.at(-1)?.sourceMetrics?.find((m) => m.sourceId === "web")).toMatchObject({
      called: false, status: "skipped", skipReason: "no_free_engine",
    });
  });
});
