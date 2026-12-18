import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";
import { makeFetchStub } from "./helpers/network.js";
import { configureWeb, makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("空结果观测与无历史本地召回", () => {
  it("空结果不返回本地语料，重复查询重新出站且只反映当次上游", async () => {
    let searchCalls = 0;
    const stub = makeFetchStub((url) => {
      if (url.startsWith("http://searxng.test/search")) {
        searchCalls += 1;
        if (searchCalls === 1) {
          return new Response(JSON.stringify({ results: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                url: "https://fresh.example/hit",
                title: "Fresh Hit",
                content: "fresh",
                engine: "mock",
                score: 0.9,
              },
            ],
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    const provider = new FakeEmbeddingProvider(4);
    const query = "empty then fresh query";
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
      },
    });
    configureWeb(settings, "rotating");
    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      silentLogger,
      { embeddingProvider: provider, metricsSink: (m) => metrics.push(m) },
    );

    const first = await svc.search({ query });
    expect(first.ok).toBe(true);
    expect(first.text).not.toContain("Fresh Hit");
    expect(first.text).not.toContain("本地缓存");
    expect(first.text).not.toContain("本地语料");

    const second = await svc.search({ query });
    expect(second.ok).toBe(true);
    expect(second.text).toContain("Fresh Hit");
    expect(second.text).not.toContain("本地缓存");
    expect(second.text).not.toContain("本地语料");

    expect(searchCalls).toBe(2);
    expect(stub.calls.filter((call) => call.url.includes("/search"))).toHaveLength(2);
    expect(provider.calls.filter((texts) => texts.some((text) => text.includes("Fresh Hit")))).toHaveLength(1);

    expect(metrics).toHaveLength(2);
    expect(metrics[0]).toMatchObject({
      outcome: "empty",
      finalCount: 0,
      resultSources: [],
    });
    expect(metrics[0]?.sourceMetrics?.find((s) => s.sourceId === "searxng")).toMatchObject({
      called: true,
      status: "empty",
      rawCount: 0,
      cleanedCount: 0,
    });
    expect(metrics[1]).toMatchObject({
      outcome: "success",
      finalCount: 1,
      resultSources: ["searxng"],
    });
    expect(metrics[1]?.sourceMetrics?.find((s) => s.sourceId === "searxng")).toMatchObject({
      called: true,
      status: "success",
      rawCount: 1,
      cleanedCount: 1,
    });
  });
});

describe("未配置搜索源", () => {
  it("默认 search.sources 为空时不探测 SearXNG 且零出站", async () => {
    const stub = makeFetchStub((url) => {
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const settings = makeSettings({
      rerank: { enabled: false, engine_boost: {} },
      search: {},
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      silentLogger,
    );
    const outcome = await svc.search({ query: "no configured source" });
    expect(outcome.ok).toBe(false);
    expect(stub.calls).toEqual([]);
  });
});
