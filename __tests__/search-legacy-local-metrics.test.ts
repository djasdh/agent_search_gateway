import { afterEach, describe, expect, it, vi } from "vitest";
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

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SearXNG 空结果仅本地语料召回的观测口径（E-03/T-09）", () => {
  it("不把本地召回计入 SearXNG 清洗条数或实时上游有结果率", async () => {
    vi.stubGlobal(
      "fetch",
      makeFetchStub((url) => {
        if (url.startsWith("http://searxng.test/search")) {
          return new Response(JSON.stringify({ results: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }).fetch,
    );
    const provider = new FakeEmbeddingProvider(4);
    const corpus = new FakeCorpusStore();
    const query = "local recall only legacy";
    corpus.put([
      {
        url: "https://local.example/hit",
        title: "Local Only Hit",
        content: "local",
        fetchedAt: Date.now(),
        vec: provider.vecFor(query),
      },
    ]);
    const settings = makeSettings({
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
      },
    });
    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      silentLogger,
      { embeddingProvider: provider, corpus, recallK: 5, metricsSink: (m) => metrics.push(m) },
    );
    const outcome = await svc.search({ query });
    expect(outcome.ok).toBe(true);
    const m = metrics.at(-1)!;
    expect(m.localOnly).toBe(true);
    expect(m.outcome).toBe("local_only");
    expect(m.resultSources).toEqual(["corpus"]);
    expect(m.sourceMetrics?.find((s) => s.sourceId === "searxng")).toMatchObject({
      status: "empty",
      cleanedCount: 0,
    });
    const record = collectRequestRecord({
      runId: "run",
      requestId: "r1",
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
    expect(record.localOnly).toBe(true);
    expect(record.finalCount).toBe(1);
    expect(record.realtimeUpstreamHit).toBe(false);
  });
});
