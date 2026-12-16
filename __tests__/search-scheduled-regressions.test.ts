import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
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
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

describe("新调度器结果处理回归", () => {
  it("单源成功时仍按 rerank.engine_boost 排序（与 legacy 一致）", async () => {
    const stub = makeFetchStub((url) => {
      if (url.startsWith("http://searxng.test/search")) {
        return json({
          results: [
            { url: "https://searx.example/mock", title: "Mock First", content: "m", engine: "mock", score: 0.9 },
            { url: "https://searx.example/bing", title: "Bing Boosted", content: "b", engine: "bing", score: 0.4 },
          ],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: true, engine_boost: { bing: 3 } },
      search: {
        quota_enabled: false,
        cache_ttl_ms: 60_000,
        routing: {
          categories: {
            general: { mode: "auto", fallback: ["searxng"] },
          },
        },
      },
    });
    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      silentLogger,
      { metricsSink: (m) => metrics.push(m) },
    );
    const res = await svc.search({ query: "boost single", categories: "general" });
    expect(res.ok).toBe(true);
    expect(res.text.indexOf("Bing Boosted")).toBeGreaterThan(0);
    expect(res.text.indexOf("Bing Boosted")).toBeLessThan(res.text.indexOf("Mock First"));
    expect(metrics.at(-1)?.resultSources).toEqual(["searxng"]);
  });
});
