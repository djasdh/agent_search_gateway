import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineProvider } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import { collectRequestRecord } from "../bench/collect.js";
import { FakeCorpusStore, FakeEmbeddingProvider } from "./helpers/fakes.js";
import { makeFetchStub } from "./helpers/network.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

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

function legacySettings(extraSearch: Record<string, unknown> = {}) {
  return makeSettings({
    searxng: { url: "http://searxng.test", timeout_ms: 200 },
    rerank: { enabled: false, engine_boost: {} },
    search: {
      quota_enabled: false,
      cache_ttl_ms: 60_000,
      routing: {
        categories: {
          general: { mode: "explicit", rotating: ["searxng"], fanout: 1 },
        },
      },
      ...extraSearch,
    },
  });
}

function makeSvc(
  settings: ReturnType<typeof legacySettings>,
  options: {
    filter?: DomainFilter;
    metrics?: SearchMetrics[];
    secrets?: ReturnType<typeof makeSecrets>;
    provider?: FakeEmbeddingProvider;
    corpus?: FakeCorpusStore;
  } = {},
) {
  return createSearchService(
    searchServiceDeps(settings, options.secrets ?? makeSecrets()),
    options.filter ?? openFilter,
    silentLogger,
    {
      ...(options.metrics ? { metricsSink: (m) => options.metrics!.push(m) } : {}),
      ...(options.provider ? { embeddingProvider: options.provider } : {}),
      ...(options.corpus ? { corpus: options.corpus, recallK: 5 } : {}),
    },
  );
}

describe("legacy SearXNG 清洗后条数（T-09）", () => {
  it("全部结果被过滤且语料召回兜底时 cleanedCount 为 0 并标记仅本地来源", async () => {
    vi.stubGlobal(
      "fetch",
      makeFetchStub((url) => {
        if (url.startsWith("http://searxng.test/config")) {
          return json({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
        }
        if (url.startsWith("http://searxng.test/search")) {
          return json({ results: [searxngResult(1, "blocked.example")] });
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
    const provider = new FakeEmbeddingProvider(4);
    const corpus = new FakeCorpusStore();
    const query = "all filtered with corpus";
    corpus.put([
      {
        url: "https://local.example/hit",
        title: "Local Fallback",
        content: "local",
        fetchedAt: Date.now(),
        vec: provider.vecFor(query),
      },
    ]);
    const metrics: SearchMetrics[] = [];
    const svc = makeSvc(legacySettings(), {
      filter: blockedFilter,
      metrics,
      provider,
      corpus,
    });
    const outcome = await svc.search({ query });
    expect(outcome.ok).toBe(true);
    const m = metrics.at(-1)!;
    const searxng = m.sourceMetrics?.find((item) => item.sourceId === "searxng");
    expect(searxng).toMatchObject({ called: true, rawCount: 1, cleanedCount: 0 });
    expect(m.finalCount).toBe(1);
    expect(m.outcome).toBe("local_only");
    expect(m.localOnly).toBe(true);
    expect(m.resultSources).toEqual(["corpus"]);
    const record = collectRequestRecord({
      runId: "run",
      requestId: "req-filtered-corpus",
      queryId: "q1",
      query,
      params: { query },
      submittedAt: new Date(Date.now() - 2).toISOString(),
      finishedAt: new Date().toISOString(),
      wallMs: 2,
      outcome,
      metrics: m,
      round: 1,
      slot: 0,
      submitOrder: 0,
      requestedLimit: 5,
      effectiveLimit: 5,
      semanticEnabled: true,
    });
    expect(record.realtimeUpstreamHit).toBe(false);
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
    const svc = makeSvc(legacySettings(), { metrics });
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
    const svc = makeSvc(legacySettings(), { metrics });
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
    const settings = legacySettings({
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
      routing: () => ["source"],
      available: () => true,
      runtime: {
        kind: "reverse_image",
        search: async () => ({
          ok: true,
          latencyMs: 1,
          results: [
            {
              url: "https://reverse.example/hit",
              title: "Reverse Hit",
              content: "reverse",
              engine: "baidu",
              score: 0.8,
            },
          ],
        }),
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
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        quota_enabled: false,
        cache_ttl_ms: 60_000,
        reverse_image: { enabled: true, category: "search_by_image", sources: ["baidu"] },
      },
    });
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
