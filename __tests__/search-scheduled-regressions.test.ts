import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import type { EngineProvider } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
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
  resetExternalEngineProvidersForTests();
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

function fakeProvider(
  name: string,
  search: NonNullable<Extract<EngineProvider["runtime"], { kind: "search" }>>["search"],
  options: { account?: string } = {},
): EngineProvider {
  return {
    id: `gateway.search:${name}`,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName: `Fake ${name}`,
    ...(options.account ? { account: options.account } : {}),
    routing: () => ["general"],
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    enabled: () => true,
    runtime: {
      kind: "search",
      plan: (categories) => (String(categories ?? "").includes("general") ? { hot: false } : undefined),
      search,
    },
  };
}

describe("新调度器独立贡献统计（T-03/T-09）", () => {
  it("共享候选按正式 URL 归一化去重，未产出源贡献记 0", async () => {
    setExternalEngineProviders([
      fakeProvider("urlA", async () => ({
        ok: true,
        latencyMs: 1,
        results: [
          {
            url: "https://Example.COM/a?utm_source=x&b=1#frag",
            title: "Shared A",
            content: "a",
            engine: "urlA",
            score: 0.9,
          },
        ],
      })),
      fakeProvider("urlB", async () => ({
        ok: true,
        latencyMs: 1,
        results: [
          {
            url: "https://example.com/a?b=1",
            title: "Shared B",
            content: "b",
            engine: "urlB",
            score: 0.8,
          },
        ],
      })),
      fakeProvider("emptyC", async () => ({ ok: true, latencyMs: 1, results: [] })),
    ]);
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        quota_enabled: false,
        cache_ttl_ms: 60_000,
        routing: {
          categories: {
            general: {
              mode: "explicit",
              rotating: ["gateway.search:urlA", "gateway.search:urlB", "gateway.search:emptyC"],
              fanout: 3,
            },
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
    const res = await svc.search({ query: "contribution", categories: "general" });
    expect(res.ok).toBe(true);
    const sourceMetrics = metrics.at(-1)?.sourceMetrics ?? [];
    const a = sourceMetrics.find((item) => item.sourceId === "gateway.search:urlA");
    const b = sourceMetrics.find((item) => item.sourceId === "gateway.search:urlB");
    const c = sourceMetrics.find((item) => item.sourceId === "gateway.search:emptyC");
    expect(a).toMatchObject({ status: "success", independentContribution: 0, sharedCandidates: 1 });
    expect(b).toMatchObject({ status: "success", independentContribution: 0, sharedCandidates: 1 });
    expect(c).toMatchObject({ status: "empty", called: true, independentContribution: 0, sharedCandidates: 0 });
  });
});

describe("源级并发上限按账户覆盖共享（S-06/P-06）", () => {
  it("source_concurrency 使用共享账户键时，同账户多入口合计不超过上限", async () => {
    let active = 0;
    let maxActive = 0;
    const slow = (title: string) => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return {
        ok: true as const,
        latencyMs: 20,
        results: [
          {
            url: `https://share.example/${title}`,
            title,
            content: title,
            engine: "fake",
            score: 0.8,
          },
        ],
      };
    };
    setExternalEngineProviders([
      fakeProvider("accountA", slow("Account A"), { account: "shared-acct" }),
      fakeProvider("accountB", slow("Account B"), { account: "shared-acct" }),
    ]);
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        quota_enabled: false,
        cache_ttl_ms: 60_000,
        max_concurrent: 4,
        source_concurrency: { "shared-acct": 1 },
        routing: {
          categories: {
            general: {
              mode: "explicit",
              rotating: ["gateway.search:accountA", "gateway.search:accountB"],
              fanout: 2,
            },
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
    const res = await svc.search({ query: "account concurrency", categories: "general" });
    expect(res.ok).toBe(true);
    expect(maxActive).toBe(1);
    const sourceMetrics = metrics.at(-1)?.sourceMetrics ?? [];
    expect(sourceMetrics.filter((item) => item.called)).toHaveLength(2);
    expect(Math.max(...sourceMetrics.map((item) => item.queueMs ?? 0))).toBeGreaterThan(0);
  });
});

describe("源组件边界结果校验（E-02）", () => {
  it("插件返回畸形结果转换为结构化上游错误且后续仍可恢复", async () => {
    let mode: "malformed-error" | "malformed-ok" | "good" = "malformed-error";
    setExternalEngineProviders([
      fakeProvider("malformed", async () => {
        if (mode === "malformed-error") return { ok: false } as never;
        if (mode === "malformed-ok") return { ok: true } as never;
        return {
          ok: true,
          latencyMs: 1,
          results: [
            { url: "https://malformed.example/good", title: "Recovered Hit", content: "ok", engine: "malformed" },
          ],
        };
      }),
    ]);
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: { quota_enabled: false, cache_ttl_ms: 60_000 },
    });
    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      silentLogger,
      { metricsSink: (m) => metrics.push(m) },
    );
    for (const next of ["malformed-error", "malformed-ok"] as const) {
      mode = next;
      const res = await svc.search({ query: `bad ${next}`, categories: "general" });
      expect(res.ok).toBe(false);
      expect(res.code).toBe("SEARCH_UPSTREAM");
      expect(res.text).not.toContain("exception");
      const sourceMetric = metrics
        .at(-1)
        ?.sourceMetrics?.find((item) => item.sourceId === "gateway.search:malformed");
      expect(sourceMetric).toMatchObject({ called: true, status: "failed" });
      expect(sourceMetric?.error?.kind).toBe("invalid");
    }
    mode = "good";
    const recovered = await svc.search({ query: "recovered", categories: "general" });
    expect(recovered.ok).toBe(true);
    expect(recovered.text).toContain("Recovered Hit");
  });
});
