import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineProvider } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import { webSearchResult } from "../src/engines/web.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import { makeFetchStub } from "./helpers/network.js";
import { configureWeb, makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const openFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };
const JSON_HEADERS = { "Content-Type": "application/json" };

afterEach(() => {
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function searxngResult(index: number, host = "ok.example") {
  return {
    url: `https://${host}/${index}`,
    title: `Searx Result ${index}`,
    content: `content ${index}`,
    engine: "mock",
    score: 0.9 - index * 0.01,
  };
}

function searxngSettings(extraSearch: Record<string, unknown> = {}) {
  const settings = makeSettings({
    rerank: { enabled: false, engine_boost: {} },
    search: {
      sources: {
        searxng: { type: "searxng", url: "http://searxng.test", timeout_ms: 200 },
      },
      routing: {
        categories: {
          general: { mode: "explicit", rotating: ["searxng"], fanout: 1 },
        },
      },
      ...extraSearch,
    },
  });
  configureWeb(settings, "rotating");
  return settings;
}

function makeSvc(
  settings: ReturnType<typeof searxngSettings>,
  options: {
    filter?: DomainFilter;
    metrics?: SearchMetrics[];
    secrets?: ReturnType<typeof makeSecrets>;
  } = {},
) {
  return createSearchService(
    searchServiceDeps(settings, options.secrets ?? makeSecrets()),
    options.filter ?? openFilter,
    silentLogger,
    {
      ...(options.metrics ? { metricsSink: (m) => options.metrics!.push(m) } : {}),
    },
  );
}

describe("SearXNG 清洗后条数与来源独立计数（T-09）", () => {
  it("全部结果被过滤时 cleanedCount 为 0 且不返回本地/历史结果", async () => {
    vi.stubGlobal(
      "fetch",
      makeFetchStub((url) => {
        if (url.startsWith("http://searxng.test/config")) {
          return json({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
        }
        if (url.startsWith("http://searxng.test/search")) {
          return json({
            results: [{ ...searxngResult(1, "blocked.example"), title: "Blocked Old" }],
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }).fetch,
    );
    const blockedFilter: DomainFilter = {
      enabled: true,
      blocked: new Set(["blocked.example"]),
      allowlist: new Set(),
      count: 1,
    };
    const metrics: SearchMetrics[] = [];
    const svc = makeSvc(searxngSettings(), {
      filter: blockedFilter,
      metrics,
    });
    const outcome = await svc.search({ query: "all filtered query" });
    expect(outcome.ok).toBe(true);
    expect(outcome.text).not.toContain("Blocked Old");
    expect(outcome.text).not.toContain("本地缓存");
    expect(outcome.text).not.toContain("本地语料");
    const m = metrics.at(-1)!;
    const searxng = m.sourceMetrics?.find((item) => item.sourceId === "searxng");
    expect(searxng).toMatchObject({ called: true, rawCount: 1, cleanedCount: 0, status: "empty" });
    expect(m.finalCount).toBe(0);
    expect(m.outcome).toBe("filtered_empty");
    expect(m.resultSources).toEqual([]);
  });

  it("截断场景 cleanedCount 取清洗后完整条数而不是最终截断条数", async () => {
    vi.stubGlobal(
      "fetch",
      makeFetchStub((url) => {
        if (url.startsWith("http://searxng.test/config")) {
          return json({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
        }
        if (url.startsWith("http://searxng.test/search")) {
          return json({ results: [1, 2, 3, 4, 5].map((i) => searxngResult(i)) });
        }
        throw new Error(`unexpected fetch ${url}`);
      }).fetch,
    );
    const metrics: SearchMetrics[] = [];
    const svc = makeSvc(searxngSettings(), { metrics });
    const outcome = await svc.search({ query: "truncated cleaned count", numResults: 2 });
    expect(outcome.ok).toBe(true);
    const m = metrics.at(-1)!;
    expect(m.finalCount).toBe(2);
    expect(m.sourceMetrics?.find((item) => item.sourceId === "searxng")).toMatchObject({
      rawCount: 5,
      cleanedCount: 5,
      status: "success",
    });
  });

  it("空批次记录 cleanedCount=0 且不误报结果", async () => {
    vi.stubGlobal(
      "fetch",
      makeFetchStub((url) => {
        if (url.startsWith("http://searxng.test/config")) {
          return json({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
        }
        if (url.startsWith("http://searxng.test/search")) {
          return json({ results: [] });
        }
        throw new Error(`unexpected fetch ${url}`);
      }).fetch,
    );
    const metrics: SearchMetrics[] = [];
    const svc = makeSvc(searxngSettings(), { metrics });
    const outcome = await svc.search({ query: "empty cleaned count" });
    expect(outcome.ok).toBe(true);
    const m = metrics.at(-1)!;
    expect(m.finalCount).toBe(0);
    expect(m.outcome).toBe("empty");
    expect(m.sourceMetrics?.find((item) => item.sourceId === "searxng")).toMatchObject({
      rawCount: 0,
      cleanedCount: 0,
      status: "empty",
    });
  });

  it("与通用上游混合时 cleanedCount 只取 SearXNG 自身清洗结果", async () => {
    vi.stubGlobal(
      "fetch",
      makeFetchStub((url) => {
        if (url.startsWith("http://searxng.test/config")) {
          return json({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
        }
        if (url.startsWith("http://searxng.test/search")) {
          return json({
            results: [
              searxngResult(1, "blocked.example"),
              searxngResult(2),
              searxngResult(3),
              searxngResult(4),
            ],
          });
        }
        if (url.startsWith("http://deepseek.test/v1/tools/search")) {
          return json({
            results: [
              {
                url: "https://deep.example/one",
                title: "Deep One",
                summary: "deep",
                rerank_score: 2.4,
              },
            ],
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }).fetch,
    );
    const blockedFilter: DomainFilter = {
      enabled: true,
      blocked: new Set(["blocked.example"]),
      allowlist: new Set(),
      count: 1,
    };
    const metrics: SearchMetrics[] = [];
    const settings = searxngSettings({
      deepseek: {
        enabled: true,
        mode: "raw",
        limit: 5,
        api: { base_url: "http://deepseek.test/v1/tools", timeout_ms: 200 },
      },
      routing: {
        categories: {
          general: {
            mode: "explicit",
            rotating: ["gateway.upstream:deepseek", "searxng"],
            fanout: 2,
          },
        },
      },
    });
    const svc = makeSvc(settings, {
      filter: blockedFilter,
      metrics,
      secrets: makeSecrets({ search: { deepseek: { api_key: "deep-key" } } }),
    });
    const outcome = await svc.search({ query: "mixed upstream cleaned count" });
    expect(outcome.ok).toBe(true);
    const m = metrics.at(-1)!;
    expect(m.finalCount).toBe(4);
    expect(m.resultSources).toEqual(["gateway.upstream:deepseek", "searxng"]);
    expect(m.sourceMetrics?.find((item) => item.sourceId === "searxng")).toMatchObject({
      rawCount: 4,
      cleanedCount: 3,
    });
  });

  it("反向图搜附加源与 SearXNG 按源独立清洗计数", async () => {
    const reverseProvider: EngineProvider = {
      id: "gateway.reverse_image:baidu",
      group: "gateway.reverse_image",
      name: "baidu",
      kind: "gateway",
      displayName: "Baidu Fake",
      capabilities: () => [{ category: "search_by_image", own: false, requiresQuery: false }],
      available: () => true,
      runtime: {
        kind: "reverse_image",
        search: async () =>
          webSearchResult(
            [
              {
                url: "https://reverse.example/hit",
                title: "Reverse Hit",
                content: "reverse",
                engine: "baidu",
                score: 0.8,
              },
            ],
            1,
          ),
      },
    };
    setExternalEngineProviders([reverseProvider]);
    vi.stubGlobal(
      "fetch",
      makeFetchStub((url) => {
        if (url.startsWith("http://searxng.test/config")) {
          return json({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
        }
        if (url.startsWith("http://searxng.test/search")) {
          return json({ results: [searxngResult(1)] });
        }
        throw new Error(`unexpected fetch ${url}`);
      }).fetch,
    );
    const metrics: SearchMetrics[] = [];
    const settings = makeSettings({
      rerank: { enabled: false, engine_boost: {} },
      search: {
        sources: {
          searxng: { type: "searxng", url: "http://searxng.test", timeout_ms: 200 },
        },
        reverse_image: { enabled: true, category: "search_by_image", sources: ["baidu"] },
        routing: {
          categories: {
            search_by_image: {
              mode: "auto",
              resident: ["searxng", "gateway.reverse_image:baidu"],
            },
          },
        },
      },
    });
    configureWeb(settings, "resident");
    const svc = makeSvc(settings, { metrics });
    const outcome = await svc.search({
      query: "https://img.example/source.jpg",
      categories: "search_by_image",
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toContain("Searx Result 1");
    expect(outcome.text).toContain("Reverse Hit");
    const sourceMetrics = metrics.at(-1)?.sourceMetrics ?? [];
    const searxng = sourceMetrics.find((item) => item.sourceId === "searxng");
    const reverse = sourceMetrics.find((item) => item.sourceId === "gateway.reverse_image:baidu");
    expect(searxng).toMatchObject({ called: true, rawCount: 1, cleanedCount: 1, status: "success" });
    expect(reverse).toMatchObject({ called: true, rawCount: 1, cleanedCount: 1, status: "success" });
  });
});
