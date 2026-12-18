import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { webSearchResult } from "../src/engines/web.js";
import type { EngineProvider, EngineRuntime } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import {
  buildSourceCatalog,
  lookupSource,
} from "../src/engines/source-catalog.js";
import { Logger } from "../src/logger.js";
import {
  buildRoutePlan,
  validateCategoryPolicy,
} from "../src/search/routing.js";
import { createSearchService } from "../src/search/service.js";
import type { Settings } from "../src/settings/index.js";
import { ErrorCodes } from "../src/utils/errors.js";
import {
  configureWeb,
  deepMerge,
  makeSecrets,
  makeSettings,
  searchServiceDeps,
  type DeepPartial,
} from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };

function okResult(title: string) {
  return webSearchResult(
    [{ url: `https://fake.example/${title}`, title, content: `${title} content`, engine: "fake", score: 0.8 }],
    1,
  );
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}

function fakeProvider(
  name: string,
  opts: {
    aliases?: readonly string[];
    categories?: readonly string[];
    search?: EngineRuntime["search"];
  } = {},
): EngineProvider {
  const categories = opts.categories ?? ["general"];
  return {
    id: `gateway.search:${name}`,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName: `Fake ${name}`,
    ...(opts.aliases ? { aliases: opts.aliases } : {}),
    capabilities: () => categories.map((category) => ({ category, requiresQuery: true })),
    available: () => true,
    enabled: () => true,
    runtime: {
      kind: "search",
      search: opts.search ?? (async () => okResult(`Hit ${name}`)),
    },
  };
}

function buildCatalog(configSearch: Record<string, unknown> = {}) {
  return buildSourceCatalog({ config: { search: configSearch }, secrets: {} });
}

function makeSvc(
  overrides: DeepPartial<Settings> = {},
  secrets = makeSecrets(),
) {
  const base: DeepPartial<Settings> = {
    rerank: { enabled: false, engine_boost: {} },
    search: {
      max_concurrent: 2,
      request_timeout_ms: 500,
      sources: {
        searxng: { type: "searxng", url: "http://searxng.test", timeout_ms: 200 },
      },
    },
  };
  const settings = makeSettings(deepMerge(base, overrides));
  configureWeb(settings, "fallback");
  return createSearchService(searchServiceDeps(settings, secrets), domainFilter, silentLogger);
}

afterEach(() => {
  resetExternalEngineProvidersForTests();
  try {
    vi.restoreAllMocks();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

describe("P09 源标识解析：短名与别名统一消歧", () => {
  it("完整 id 精确匹配优先；短名与别名同源去重，不同源明确歧义", () => {
    setExternalEngineProviders([
      fakeProvider("alpha"),
      fakeProvider("beta", { aliases: ["alpha", "gateway.search:alpha"] }),
      fakeProvider("gamma", { aliases: ["gamma"] }),
    ]);
    const catalog = buildCatalog();

    expect(lookupSource(catalog, "gateway.search:alpha")).toMatchObject({
      ok: true,
      source: { id: "gateway.search:alpha" },
    });
    expect(lookupSource(catalog, "  gateway.search:alpha  ")).toMatchObject({
      ok: true,
      source: { id: "gateway.search:alpha" },
    });
    expect(lookupSource(catalog, "alpha")).toEqual({
      ok: false,
      reason: "ambiguous",
      matches: ["gateway.search:alpha", "gateway.search:beta"],
    });
    expect(lookupSource(catalog, "ALPHA")).toMatchObject({
      ok: false,
      reason: "ambiguous",
      matches: ["gateway.search:alpha", "gateway.search:beta"],
    });
    expect(lookupSource(catalog, "gamma")).toMatchObject({
      ok: true,
      source: { id: "gateway.search:gamma" },
    });
    expect(lookupSource(catalog, "missing")).toEqual({
      ok: false,
      reason: "unknown",
      matches: [],
    });
  });

  it("路由配置、类别策略校验与显式选源均报告歧义且不静默选首项", async () => {
    let alphaCalls = 0;
    let betaCalls = 0;
    setExternalEngineProviders([
      fakeProvider("alpha", {
        search: async () => {
          alphaCalls += 1;
          return okResult("Alpha Hit");
        },
      }),
      fakeProvider("beta", {
        aliases: ["alpha"],
        search: async () => {
          betaCalls += 1;
          return okResult("Beta Hit");
        },
      }),
    ]);
    const catalog = buildCatalog();
    const policy = { resident: ["alpha"] };
    const issues = validateCategoryPolicy("news", policy, catalog);
    expect(issues).toContainEqual(
      expect.objectContaining({
        path: "search.routing.categories.news.resident[0]",
        category: "news",
        source: "alpha",
        reason: "ambiguous_source",
      }),
    );
    expect(issues[0]!.message).toContain("gateway.search:alpha");
    expect(issues[0]!.message).toContain("gateway.search:beta");

    const plan = buildRoutePlan({
      categories: ["news"],
      query: "q",
      catalog,
      routing: { categories: { news: policy } },
      allowUnknownPassthrough: true,
    });
    expect(plan.issues.some((issue) => issue.reason === "ambiguous_source")).toBe(true);
    expect(plan.policy?.roles).toEqual({});

    const fetchCalls = vi.fn();
    vi.stubGlobal("fetch", fetchCalls);
    const svc = makeSvc();
    const ambiguous = await svc.search({ query: "explicit ambiguous", engines: "alpha" });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(ambiguous.text).toContain("有歧义");
    expect(ambiguous.text).toContain("gateway.search:alpha");
    expect(ambiguous.text).toContain("gateway.search:beta");
    expect(alphaCalls).toBe(0);
    expect(betaCalls).toBe(0);
    expect(fetchCalls).not.toHaveBeenCalled();

    const exact = await svc.search({ query: "explicit exact", engines: "gateway.search:alpha" });
    expect(exact.ok, exact.text).toBe(true);
    expect(exact.text).toContain("Alpha Hit");
    expect(alphaCalls).toBe(1);
    expect(betaCalls).toBe(0);
  });
});

describe("P08 插件自有类别所有权校验", () => {
  const configSearch = {
    sources: {
      searxng: { type: "searxng", url: "http://searxng.test", timeout_ms: 5000 },
    },
    routing: {
      categories: {
        news: { resident: ["searxng:google"] },
      },
    },
  };

  it("自有类别拒绝非所有者具名/虚拟源，保留合法原生与动态 SearXNG", () => {
    setExternalEngineProviders([fakeProvider("owned", { categories: ["custom_cat"] })]);
    const catalog = buildSourceCatalog({ config: { search: configSearch }, secrets: {} });

    for (const field of ["resident", "rotating", "fallback", "order"] as const) {
      const policy = { [field]: ["searxng:google"] };
      const issues = validateCategoryPolicy("custom_cat", policy, catalog);
      expect(issues, field).toContainEqual(
        expect.objectContaining({
          path: `search.routing.categories.custom_cat.${field}[0]`,
          category: "custom_cat",
          source: "searxng:google",
          reason: "unsupported_category",
        }),
      );
      expect(issues[0]!.message, field).toContain("custom_cat");
      expect(issues[0]!.message, field).toContain("gateway.search:owned");
      expect(issues[0]!.message, field).toContain("非所有者");
    }

    const virtualIssues = validateCategoryPolicy(
      "custom_cat",
      { resident: ["searxng"] },
      catalog,
    );
    expect(virtualIssues).toContainEqual(
      expect.objectContaining({
        path: "search.routing.categories.custom_cat.resident[0]",
        source: "searxng",
        reason: "unsupported_category",
      }),
    );
    expect(validateCategoryPolicy("custom_cat", { resident: ["gateway.search:owned"] }, catalog)).toEqual([]);

    // 原生类别与尚未在目录出现的动态类别仍允许具名 SearXNG 路由。
    expect(validateCategoryPolicy("news", { resident: ["searxng:google"] }, catalog)).toEqual([]);
    expect(validateCategoryPolicy("mystery", { resident: ["searxng:google"] }, catalog)).toEqual([]);
  });

  it("运行期计划报告自有类别配置位置与原因，不调用所有者或 SearXNG", async () => {
    let ownerCalls = 0;
    setExternalEngineProviders([
      fakeProvider("owned", {
        categories: ["custom_cat"],
        search: async () => {
          ownerCalls += 1;
          return okResult("Owned Hit");
        },
      }),
    ]);
    const fetchCalls = vi.fn();
    vi.stubGlobal("fetch", fetchCalls);
    const svc = makeSvc({
      search: {
        routing: {
          categories: {
            custom_cat: { resident: ["searxng:google"] },
          },
        },
      },
    });
    const result = await svc.search({ query: "owned policy", categories: "custom_cat" });
    expect(result.ok).toBe(false);
    expect(result.code).toBe(ErrorCodes.SEARCH_INVALID);
    expect(result.text).toContain("search.routing.categories.custom_cat.resident[0]");
    expect(result.text).toContain("custom_cat");
    expect(result.text).toContain("searxng:google");
    expect(result.text).toContain("gateway.search:owned");
    expect(ownerCalls).toBe(0);
    expect(fetchCalls).not.toHaveBeenCalled();
  });
});

describe("配置表读取仅接受显式自有属性", () => {
  it("动态 SearXNG 类别名为 constructor 时不误判超时配置无效，仍真实执行搜索", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url.startsWith("http://searxng.test/config")) {
        return jsonResponse({
          engines: [{ name: "mock", enabled: true }],
          categories: ["general"],
        });
      }
      if (url.startsWith("http://searxng.test/search")) {
        return jsonResponse({
          results: [
            {
              url: "https://searxng.example/constructor",
              title: "Dynamic Category Hit",
              content: "dynamic category",
              engine: "mock",
              score: 0.8,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const svc = makeSvc({
      search: {
        routing: {
          categories: {
            ["constructor"]: { mode: "auto" as const, resident: ["searxng"] },
          },
        },
      },
    });

    const result = await svc.search({ query: "dynamic category", categories: "constructor" });

    expect(result.ok, result.text).toBe(true);
    expect(result.text).toContain("Dynamic Category Hit");
    expect(fetchMock.mock.calls.some(([input]) => requestUrl(input).includes("/search?"))).toBe(true);
  });

  it("源名或账户为 constructor 时不把继承属性当作并发上限，真实搜索正常完成", async () => {
    vi.useFakeTimers();
    setExternalEngineProviders([
      fakeProvider("constructor"),
      { ...fakeProvider("account-ctor"), account: "constructor" },
    ]);
    const svc = makeSvc();

    const byName = svc.search({
      query: "name constructor",
      categories: "general",
      engines: "gateway.search:constructor",
    });
    const byAccount = svc.search({
      query: "account constructor",
      categories: "general",
      engines: "gateway.search:account-ctor",
    });
    const [nameResult, accountResult] = await Promise.all([byName, byAccount]);

    expect(nameResult.ok, nameResult.text).toBe(true);
    expect(nameResult.text).toContain("Hit constructor");
    expect(accountResult.ok, accountResult.text).toBe(true);
    expect(accountResult.text).toContain("Hit account-ctor");
    expect(vi.getTimerCount()).toBe(0);
  });
});
