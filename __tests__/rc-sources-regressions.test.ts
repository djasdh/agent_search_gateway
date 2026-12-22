import { afterEach, describe, expect, it, vi } from "vitest";
import { searchCapabilityCatalog } from "../src/capabilities/tool.js";
import type { EngineProvider } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { createSearchService } from "../src/search/service.js";
import type { SearchMetrics } from "../src/search/service.js";
import { createSourceState } from "../src/sources/state.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";
import { createSilentLogger } from "./helpers/logger.js";

const logger = createSilentLogger();
const domainFilter: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
});

describe("SearXNG 具名子源能力与类别校验", () => {
  it("离线能力目录不探测 /config，只列出显式配置的具名路由类别并标明未验证上游支持", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const settings = makeSettings({
      search: {
        sources: {
          web: { type: "searxng", url: "http://searxng.test", timeout_ms: 1000 },
        },
        routing: {
          categories: {
            general: { mode: "auto", resident: ["web:bilibili"] },
          },
        },
      },
    });
    const result = await searchCapabilityCatalog({
      settings,
      secrets: makeSecrets(),
      logger,
      sourceState: createSourceState(),
      tool: "search",
      limit: 50,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    const rows = result.structuredContent.results.filter(
      (item) => item.tool === "search" && item.sourceId === "web:bilibili",
    );
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.tool).toBe("search");
    if (row.tool !== "search") return;
    expect(row.capability.category).toBe("general");
    expect(row.capability.description ?? "").toContain("配置路由");
    expect(row.capability.description ?? "").toContain("未验证上游");
  });

  it("仅被路由排除或未配置路由类别的具名子源不在目录声称支持类别", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const settings = makeSettings({
      search: {
        sources: {
          web: { type: "searxng", url: "http://searxng.test", timeout_ms: 1000 },
        },
        routing: {
          categories: {
            general: { mode: "auto", exclude: ["web:bilibili"] },
          },
        },
      },
    });
    const result = await searchCapabilityCatalog({
      settings,
      secrets: makeSecrets(),
      logger,
      sourceState: createSourceState(),
      tool: "search",
      limit: 50,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    const rows = result.structuredContent.results.filter(
      (item) => item.tool === "search" && item.sourceId === "web:bilibili",
    );
    expect(rows).toEqual([]);
  });

  it("具名引擎未显式传类别时不把缺省 general 当作显式要求，仍可正常搜索", async () => {
    const searchCalls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("http://searxng.test/config")) {
        return jsonResponse({
          categories: ["videos"],
          engines: [{ name: "bilibili", enabled: true, categories: ["videos"] }],
        });
      }
      searchCalls.push(url);
      return jsonResponse({
        results: [
          {
            url: "https://bilibili.example/default",
            title: "Default Hit",
            content: "default",
            engine: "bilibili",
            score: 0.9,
          },
        ],
      });
    });
    const svc = createSearchService(
      searchServiceDeps(
        makeSettings({
          search: {
            sources: {
              web: { type: "searxng", url: "http://searxng.test", timeout_ms: 1000 },
            },
          },
        }),
        makeSecrets(),
      ),
      domainFilter,
      logger,
    );
    const outcome = await svc.search({
      query: "Python",
      engines: "web:bilibili",
      numResults: 3,
    });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain("Default Hit");
    expect(outcome.text).not.toContain("未被");
    expect(searchCalls).toHaveLength(1);
    const params = new URL(searchCalls[0]!).searchParams;
    expect(params.get("engines")).toBe("bilibili");
    expect(params.get("categories")).toBeNull();
  });

  it("具名引擎不支持显式请求类别时返回 SEARCH_INVALID 且不出站搜索", async () => {
    const searchCalls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("http://searxng.test/config")) {
        return jsonResponse({
          categories: ["general", "videos", "academic"],
          engines: [{ name: "bilibili", enabled: true, categories: ["videos"] }],
        });
      }
      searchCalls.push(url);
      return jsonResponse({
        results: [
          {
            url: "https://bilibili.example/video",
            title: "Video Hit",
            content: "video",
            engine: "bilibili",
            score: 0.9,
          },
        ],
      });
    });
    const settings = makeSettings({
      search: {
        sources: {
          web: { type: "searxng", url: "http://searxng.test", timeout_ms: 1000 },
        },
      },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      logger,
    );
    const rejected = await svc.search({
      query: "Python",
      engines: "web:bilibili",
      categories: "academic",
      numResults: 3,
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.code).toBe("SEARCH_INVALID");
    expect(rejected.text).toContain("academic");
    expect(searchCalls).toHaveLength(0);

    const allowed = await svc.search({
      query: "Python",
      engines: "web:bilibili",
      categories: "videos",
      numResults: 3,
    });
    expect(allowed.ok, allowed.text).toBe(true);
    expect(allowed.text).toContain("Video Hit");
    expect(searchCalls).toHaveLength(1);
    expect(new URL(searchCalls[0]!).searchParams.get("engines")).toBe("bilibili");
  });
});

describe("默认缺凭据跳过与显式缺凭据诊断", () => {
  it("默认搜索跳过缺凭据可选源：不算不完整、不提示未参与，但诊断指标保留 skipReason", async () => {
    const fetchUrls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchUrls.push(url);
      if (url.startsWith("http://searxng.test/config")) {
        return jsonResponse({
          categories: ["general"],
          engines: [{ name: "mock", enabled: true, categories: ["general"] }],
        });
      }
      if (url.startsWith("http://searxng.test/search")) {
        return jsonResponse({
          results: [
            {
              url: "https://ok.example/hit",
              title: "General Hit",
              content: "hit",
              engine: "mock",
              score: 0.9,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const settings = makeSettings({
      search: {
        sources: {
          web: { type: "searxng", url: "http://searxng.test", timeout_ms: 1000 },
        },
        firecrawl: { enabled: true },
      },
    });
    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      logger,
      { metricsSink: (metric) => metrics.push(metric) },
    );
    const outcome = await svc.search({ query: "default missing credentials", categories: "general" });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.text).toContain("General Hit");
    expect(outcome.text).not.toContain("本次结果不完整");
    expect(outcome.text).not.toContain("Firecrawl");
    expect(fetchUrls.some((url) => url.includes("firecrawl"))).toBe(false);
    const metric = metrics.at(-1)!;
    expect(metric.incomplete).toBe(false);
    expect(metric.outcome).toBe("success");
    expect(metric.sourceMetrics?.find((item) => item.sourceId === "gateway.search:firecrawl")).toMatchObject({
      called: false,
      status: "skipped",
      skipReason: "missing_credentials",
    });
  });

  it("显式指定缺凭据原生源：报 SEARCH_AUTH_REQUIRED 并列出凭据名，不建议稍后重试", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const settings = makeSettings({
      search: { firecrawl: { enabled: true } },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      domainFilter,
      logger,
    );
    const outcome = await svc.search({
      query: "explicit missing credentials",
      categories: "general",
      engines: "gateway.search:firecrawl",
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("SEARCH_AUTH_REQUIRED");
    expect(outcome.text).toContain("FIRECRAWL_API_KEY");
    expect(outcome.text).not.toContain("稍后重试");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("插件说明优先于通用类别说明", () => {
  it("插件能力未自带说明时，能力目录使用插件自身说明而非“通用网页搜索”", async () => {
    const pluginDescription = "按企业名称查询韩国企业的销售线索，返回可继续读取的 package 引用";
    const provider: EngineProvider = {
      id: "gateway.search:apick",
      group: "gateway.search",
      name: "apick",
      kind: "gateway",
      pluginId: "apick-b2b-356eb698",
      displayName: "APICK B2B 销售线索",
      description: pluginDescription,
      capabilities: () => [{ category: "general", requiresQuery: true }],
      available: () => true,
      enabled: () => true,
      runtime: {
        kind: "search",
        search: async () => ({ ok: true, results: [], latencyMs: 0 }),
      },
    };
    setExternalEngineProviders([provider]);
    const result = await searchCapabilityCatalog({
      settings: makeSettings(),
      secrets: makeSecrets(),
      logger,
      sourceState: createSourceState(),
      tool: "search",
      limit: 50,
    });
    const row = result.structuredContent.results.find(
      (item) => item.tool === "search" && item.sourceId === provider.id && item.capability.category === "general",
    );
    expect(row).toBeDefined();
    if (!row || row.tool !== "search") return;
    expect(row.description).toBe(pluginDescription);
    expect(row.capability.description).toBe(pluginDescription);
  });
});
