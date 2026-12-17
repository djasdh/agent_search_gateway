import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { makeFetchStub } from "./helpers/network.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };
const JSON_HEADERS = { "Content-Type": "application/json" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllTimers();
  vi.useRealTimers();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

describe("请求终态观测指标（T-02）", () => {
  it("SearXNG 重复调用真实访问上游并保留真实最终条数、来源与有效上限", async () => {
    const stub = makeFetchStub((url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/config") {
        return json({ engines: [{ name: "mock", enabled: true }], categories: ["general"] });
      }
      return json({
        results: [
          { url: "https://repeat.example/a", title: "A", content: "a", engine: "mock", score: 0.9 },
          { url: "https://repeat.example/b", title: "B", content: "b", engine: "mock", score: 0.8 },
          { url: "https://repeat.example/c", title: "C", content: "c", engine: "mock", score: 0.7 },
        ],
      });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const metrics: SearchMetrics[] = [];
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        max_results: 5,
        max_results_cap: 2,
        routing: {
          categories: {
            general: { mode: "explicit", rotating: ["searxng"], fanout: 1 },
          },
        },
      },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      silentLogger,
      { metricsSink: (m) => metrics.push(m) },
    );
    const first = await svc.search({ query: "repeat metrics", numResults: 10 });
    expect(first.ok).toBe(true);
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({
      resultLimit: 2,
      finalCount: 2,
      resultSources: ["searxng"],
      outcome: "success",
      semanticStatus: "disabled",
      incomplete: false,
    });
    expect(metrics[0]?.requestId).toBeTruthy();
    expect(metrics[0]?.sourceMetrics?.find((s) => s.sourceId === "searxng")).toMatchObject({
      called: true,
      status: "success",
    });

    const second = await svc.search({ query: "repeat metrics", numResults: 10 });
    expect(second.ok).toBe(true);
    expect(metrics).toHaveLength(2);
    expect(metrics[1]).toMatchObject({
      resultLimit: 2,
      finalCount: 2,
      resultSources: ["searxng"],
      outcome: "success",
      semanticStatus: "disabled",
      incomplete: false,
    });
    expect(metrics[1]?.requestId).toBeTruthy();
    expect(metrics[1]?.sourceMetrics?.find((s) => s.sourceId === "searxng")).toMatchObject({
      called: true,
      status: "success",
    });
    expect(stub.calls.filter((call) => call.url.includes("/search"))).toHaveLength(2);
  });

  it("新调度器重复调用真实请求上游，参数错误产生完整终态记录", async () => {
    const stub = makeFetchStub((url) => {
      if (url.startsWith("https://api.exa.ai/search")) {
        return json({
          results: [{ url: "https://exa.example/a", title: "Exa A", highlights: ["hit"] }],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const metrics: SearchMetrics[] = [];
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        max_results: 5,
        max_results_cap: 3,
        exa: { enabled: true },
      },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets({ search: { exa: { api_key: "exa-key" } } })),
      domainFilter,
      silentLogger,
      { metricsSink: (m) => metrics.push(m) },
    );
    const first = await svc.search({ query: "scheduled repeat", categories: "general", numResults: 9 });
    expect(first.ok).toBe(true);
    const second = await svc.search({ query: "scheduled repeat", categories: "general", numResults: 9 });
    expect(second.ok).toBe(true);
    expect(metrics).toHaveLength(2);
    expect(metrics[1]).toMatchObject({
      outcome: "success",
      resultLimit: 3,
      finalCount: 1,
      resultSources: ["gateway.search:exa"],
      semanticStatus: "disabled",
      incomplete: false,
      category: "general",
    });
    expect(metrics[1]?.requestId).toBeTruthy();
    expect(metrics[0]?.sourceMetrics?.find((s) => s.sourceId === "gateway.search:exa")?.called).toBe(true);
    expect(metrics[1]?.sourceMetrics?.find((s) => s.sourceId === "gateway.search:exa")?.called).toBe(true);
    const exaCalls = () => stub.calls.filter((call) => call.url.startsWith("https://api.exa.ai/search"));
    expect(exaCalls()).toHaveLength(2);

    const invalid = await svc.search({ query: "   ", categories: "general", numResults: 9 });
    expect(invalid.ok).toBe(false);
    expect(invalid.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(metrics).toHaveLength(3);
    expect(metrics[2]).toMatchObject({
      outcome: "invalid",
      errorCode: ErrorCodes.SEARCH_INVALID,
      resultLimit: 3,
      totalBudgetMs: settings.search.request_timeout_ms,
      finalCount: 0,
      resultSources: [],
    });
    expect(metrics[2]?.requestId).toBeTruthy();
    expect(exaCalls()).toHaveLength(2);
  });
});
