import { createServer as createHttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { EngineProvider } from "../src/engines/provider.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import { webSearchResult } from "../src/engines/web.js";
import { restrictSearxngRequest } from "../src/engines/searxng-policy.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService } from "../src/search/service.js";
import type { SearchMetrics, SearchSettingsDeps } from "../src/search/service.js";
import type { Settings } from "../src/settings/index.js";
import { configureWeb, deepMerge, makeSecrets, makeSettings, searchServiceDeps, type DeepPartial } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };

const AVAILABLE_ENGINES = ["bing", "bilibili", "duckduckgo"];

/** 模拟官方 weibo 扩展注册的 gateway.search provider。 */
const fakeWeiboProvider: EngineProvider = {
  id: "gateway.search:weibo",
  group: "gateway.search",
  name: "weibo",
  kind: "gateway",
  displayName: "Weibo",
  capabilities: () => [
    { category: "weibo", requiresQuery: true },
    { category: "weibo_hot", own: true, requiresQuery: false },
  ],
  available: () => true,
  enabled: () => true,
  runtime: {
    kind: "search",
    search: async () =>
      webSearchResult(
        [
          {
            url: "https://weibo.example/hot",
            title: "Weibo Hit",
            content: "hot",
            engine: "weibo",
            score: 0.9,
          },
        ],
        1,
      ),
  },
};

let mockServer: ReturnType<typeof createHttpServer>;
let mockPort = 0;
/** `/config` 的 HTTP 状态：测试“配置取不到”时临时改 500。 */
let configStatus = 200;
/** `/config` 引擎声明形态：默认正常列表、全禁用、缺省引擎声明。 */
let configEnginesMode: "default" | "all-disabled" | "no-engines" = "default";
/** 测试内可临时追加到 `/config` 的启用引擎，用于证明不会回退 SearXNG。 */
let extraConfigEngines: string[] = [];
/** 记录每次 `/search` 收到的 engines / categories 参数。 */
let searchCalls: Array<{ engines: string; categories: string }> = [];
/** 记录 `/config` 探测次数。 */
let configCalls = 0;

function makeConfig(overrides: DeepPartial<Settings> = {}): SearchSettingsDeps {
  const base: DeepPartial<Settings> = {
    rerank: { enabled: false, engine_boost: {} },
    search: {
      sources: {
        searxng: { type: "searxng", url: `http://127.0.0.1:${mockPort}`, timeout_ms: 3000 },
      },
    },
  };
  const settings = makeSettings(deepMerge(base, overrides));
  configureWeb(settings, "fallback");
  return searchServiceDeps(settings, makeSecrets());
}

function configEnginesResponse(): Array<{ name: string; enabled: boolean }> | undefined {
  if (configEnginesMode === "no-engines") return undefined;
  if (configEnginesMode === "all-disabled") {
    return [
      { name: "google", enabled: false },
      { name: "bing", enabled: false },
    ];
  }
  return [
    { name: "google", enabled: false },
    ...[...AVAILABLE_ENGINES, ...extraConfigEngines].map((name) => ({ name, enabled: true })),
  ];
}

function sendConfigResponse(res: ServerResponse): void {
  configCalls += 1;
  if (configStatus !== 200) {
    res.statusCode = configStatus;
    res.end("{}");
    return;
  }
  const categories = ["general", "news", "images", "science", "it", "videos", "other"];
  const engines = configEnginesResponse();
  res.end(JSON.stringify({ categories, ...(engines ? { engines } : {}) }));
}

function sendSearchResponse(url: URL, res: ServerResponse): void {
  searchCalls.push({
    engines: url.searchParams.get("engines") ?? "",
    categories: url.searchParams.get("categories") ?? "",
  });
  const q = url.searchParams.get("q") ?? "";
  const results =
    q === "empty"
      ? []
      : [{ url: "https://ok.example/1", title: "Hit", content: "hit", engine: "bing", score: 0.9 }];
  res.end(JSON.stringify({ results, unresponsive_engines: [] }));
}

beforeAll(async () => {
  mockServer = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/config") {
      sendConfigResponse(res);
      return;
    }
    sendSearchResponse(url, res);
  });
  await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
  mockPort = (mockServer.address() as AddressInfo).port;
});

afterAll(() => {
  mockServer.close();
});

afterEach(() => {
  resetExternalEngineProvidersForTests();
  configStatus = 200;
  configEnginesMode = "default";
  extraConfigEngines = [];
  configCalls = 0;
});

describe("显式 engines 校验（复用 searxng /config）", () => {
  it("显式引擎全部不可用 → 参数错误且文案含请求名与可用引擎", async () => {
    searchCalls = [];
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "bad-engine", engines: "searxng:google" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SEARCH_INVALID");
    expect(r.text).toContain("指定引擎不可用");
    expect(r.text).toContain("google");
    expect(r.text).toContain("当前可用");
    expect(r.text).toContain("bing");
    // 未被认作可用 → 不应打到 /search
    expect(searchCalls).toHaveLength(0);
  });

  it("裸引擎名不再回退 SearXNG → SEARCH_INVALID 且零出站", async () => {
    searchCalls = [];
    configCalls = 0;
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "bare-engine", engines: "bing" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SEARCH_INVALID");
    expect(r.text).toContain("bing");
    expect(configCalls).toBe(0);
    expect(searchCalls).toHaveLength(0);
  });

  it("显式可用引擎 → 正常搜索（严格按该引擎）", async () => {
    searchCalls = [];
    configCalls = 0;
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "good-engine", engines: "searxng:bing", categories: "News" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Hit");
    // /config 成功时显式引擎只传 engines，不再同时传 categories 扩大引擎集合。
    expect(configCalls).toBe(1);
    expect(searchCalls).toEqual([{ engines: "bing", categories: "" }]);
  });

  it("显式有效与禁用引擎混合 → 只转发可用引擎且不附带 categories", async () => {
    searchCalls = [];
    configCalls = 0;
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "mixed-engine", engines: "searxng:bing,searxng:google", categories: "News" });
    expect(r.ok, r.text).toBe(true);
    expect(configCalls).toBe(1);
    expect(searchCalls).toEqual([{ engines: "bing", categories: "" }]);
  });

  it("显式引擎在 /config 已知全部禁用 → 参数错误且不发 /search", async () => {
    configEnginesMode = "all-disabled";
    searchCalls = [];
    configCalls = 0;
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "all-disabled", engines: "searxng:bing" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SEARCH_INVALID");
    expect(r.text).toContain("指定引擎不可用");
    expect(r.text).toContain("bing");
    expect(r.text).toContain("当前可用");
    expect(configCalls).toBe(1);
    expect(searchCalls).toHaveLength(0);
  });

  it("/config 已知引擎全部禁用且未显式指定 → 默认聚合也不发 /search", async () => {
    configEnginesMode = "all-disabled";
    searchCalls = [];
    configCalls = 0;
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "all-disabled-default" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("没有符合本次请求的非商业 SearXNG 引擎");
    expect(configCalls).toBe(1);
    expect(searchCalls).toHaveLength(0);
  });

  it("/config 没有引擎声明 → 保留显式参数透传与当次搜索", async () => {
    configEnginesMode = "no-engines";
    searchCalls = [];
    configCalls = 0;
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "no-engine-list", engines: "searxng:bing" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Hit");
    expect(configCalls).toBe(1);
    expect(searchCalls).toEqual([{ engines: "bing", categories: "" }]);
  });
});

describe("restrictSearxngRequest 参数边界", () => {
  const scope = (...engines: string[]) => ({ engines: new Set(engines) });

  it("无显式引擎时保留 categories 原样（含大小写）", () => {
    expect(restrictSearxngRequest(scope("bing"), undefined, "News")).toEqual({ categories: "News" });
    expect(restrictSearxngRequest(undefined, undefined, "News")).toEqual({ categories: "News" });
  });

  it("有显式引擎时只发 engines，避免与 categories 双传扩大集合", () => {
    expect(restrictSearxngRequest(scope("bing"), "bing", "News")).toEqual({ engines: "bing" });
    expect(restrictSearxngRequest(undefined, "bing", "News")).toEqual({ engines: "bing" });
  });

  it("空探测结果不武断过滤显式引擎，但探测已知集合时剔除禁用项", () => {
    expect(restrictSearxngRequest(scope(), "bing,google", "News")).toEqual({ engines: "bing,google" });
    expect(restrictSearxngRequest(scope("bing"), "bing,google", "News")).toEqual({ engines: "bing" });
    expect(restrictSearxngRequest(scope("bing"), "google", "News")).toBeUndefined();
    // 明确返回过引擎声明但全部 enabled:false → 视为已知全部禁用；
    // 未返回引擎声明 → 按当次可用信息透传。
    expect(restrictSearxngRequest({ engines: new Set(), hasEngineList: true }, "bing", "News")).toBeUndefined();
    expect(restrictSearxngRequest({ engines: new Set(), hasEngineList: false }, "bing", "News")).toEqual({
      engines: "bing",
    });
  });

  it("继续拒绝已退出商业引擎，并保留混合实例过滤", () => {
    expect(restrictSearxngRequest(scope("bing"), "tavily", "News")).toBeUndefined();
    const mixed = {
      engines: new Set(["exaapi", "bing", "pictures"]),
      engineCategories: new Map([
        ["bing", ["general"]],
        ["pictures", ["images"]],
      ]),
    };
    expect(restrictSearxngRequest(mixed, "bing,google", "News")).toEqual({ engines: "bing" });
    expect(restrictSearxngRequest(mixed, undefined, "Images")).toEqual({ engines: "pictures" });
    expect(restrictSearxngRequest(scope("exaapi"), undefined, "general")).toBeUndefined();
  });
});

describe("未知 categories 提示（复用 searxng /config）", () => {
  it("未知 category → 照常搜索，文末提示未被声明", async () => {
    searchCalls = [];
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "bad-category", categories: "bogus" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Hit");
    expect(r.text).toContain("bogus");
    expect(r.text).toContain("未被 searxng 声明");
    expect(searchCalls).toEqual([{ engines: "", categories: "bogus" }]);
  });

  it("已知 category（大小写变体）不提示，且实际发送值不被改写", async () => {
    searchCalls = [];
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "news-cat", categories: "News" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Hit");
    expect(r.text).not.toContain("未被 searxng 声明");
    // searxng 按字面匹配类别：只做校验比较，不改写请求
    expect(searchCalls).toEqual([{ engines: "", categories: "News" }]);
  });

  it("未注册 weibo 扩展 → categories=weibo_hot 提示安装扩展", async () => {
    searchCalls = [];
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "weibo-hot", categories: "weibo_hot" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("weibo_hot");
    expect(r.text).toContain("未被 searxng 声明");
  });

  it("注册 gateway.search provider 后，其 capabilities 声明的类别由该源处理且不再提示", async () => {
    setExternalEngineProviders([fakeWeiboProvider]);
    searchCalls = [];
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "weibo-hot-ok", categories: "weibo_hot" });
    expect(r.ok, r.text).toBe(true);
    expect(r.text).toContain("Weibo Hit");
    expect(r.text).not.toContain("未被 searxng 声明");
    expect(searchCalls).toEqual([]);
  });

  it("provider.capabilities 抛错 → 跳过该 provider，搜索不失败", async () => {
    setExternalEngineProviders([
      {
        ...fakeWeiboProvider,
        id: "gateway.search:broken",
        name: "broken",
        capabilities: () => {
          throw new Error("boom");
        },
      },
    ]);
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "capabilities-broken", categories: "general" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Hit");
  });

  it("显式裸名解析到已注册但禁用的源 → 报错且不回退 SearXNG", async () => {
    extraConfigEngines = ["bareoff"];
    setExternalEngineProviders([
      {
        id: "gateway.search:bareoff",
        group: "gateway.search",
        name: "bareoff",
        kind: "gateway",
        displayName: "Bare Off",
        capabilities: () => [{ category: "general", requiresQuery: true }],
        available: () => true,
        enabled: () => false,
        runtime: {
          kind: "search",
          search: async () =>
            webSearchResult(
              [{ url: "https://disabled.example/never", title: "Should Never Run", content: "x", engine: "bareoff" }],
              1,
            ),
        },
      },
    ]);
    searchCalls = [];
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "disabled-bare", categories: "general", engines: "bareoff" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("Bare Off");
    expect(r.text).toContain("已禁用");
    expect(searchCalls).toHaveLength(0);
  });

  it("search_by_image 按配置值放行（不写死）", async () => {
    // 关闭反向图搜能力（避免真打图源）：类别校验仍按配置值判断
    const svc = createSearchService(
      makeConfig({ search: { reverse_image: { enabled: false } } }),
      domainFilter,
      silentLogger,
    );
    const r = await svc.search({ query: "", categories: "search_by_image" });
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain("未被 searxng 声明");
  });

  it("自定义 reverse_image.category：新值放行、旧默认名变成未知", async () => {
    const cfg = makeConfig({ search: { reverse_image: { enabled: false, category: "image_search" } } });
    const ok = await createSearchService(cfg, domainFilter, silentLogger).search({
      query: "",
      categories: "image_search",
    });
    expect(ok.ok).toBe(true);
    expect(ok.text).not.toContain("未被 searxng 声明");

    const bad = await createSearchService(cfg, domainFilter, silentLogger).search({
      query: "",
      categories: "search_by_image",
    });
    expect(bad.ok).toBe(true);
    expect(bad.text).toContain("search_by_image");
    expect(bad.text).toContain("未被 searxng 声明");
  });
});

describe("类别源限定的缺失或未知源直接拒绝", () => {
  it.each([
    { categories: "gateway.search:weibo:", raw: "gateway.search:weibo:" },
    { categories: "searxng:", raw: "searxng:" },
    { categories: "searxng:unknown:news", raw: "searxng:unknown:news" },
    { categories: "news,gateway.search:weibo:", raw: "gateway.search:weibo:" },
    { categories: "general,searxng:unknown:news", raw: "searxng:unknown:news" },
  ])("$categories → SEARCH_INVALID 且零 /config、零 /search", async ({ categories, raw }) => {
    setExternalEngineProviders([fakeWeiboProvider]);
    searchCalls = [];
    configCalls = 0;
    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger, {
      metricsSink: (metric) => metrics.push(metric),
    });
    const r = await svc.search({ query: "invalid-qualifier", categories });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SEARCH_INVALID");
    expect(r.text).toContain(raw);
    expect(metrics.at(-1)).toMatchObject({ outcome: "invalid", errorCode: "SEARCH_INVALID" });
    expect(configCalls).toBe(0);
    expect(searchCalls).toHaveLength(0);
  });

  it("已注册源的非空限定仍正常调度该源", async () => {
    setExternalEngineProviders([fakeWeiboProvider]);
    searchCalls = [];
    configCalls = 0;
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "valid-qualifier", categories: "gateway.search:weibo:weibo" });
    expect(r.ok, r.text).toBe(true);
    expect(r.text).toContain("Weibo Hit");
    expect(configCalls).toBe(0);
    expect(searchCalls).toHaveLength(0);
  });

  it("无源前缀的未知长尾类别（含冒号）继续按现有逻辑透传", async () => {
    searchCalls = [];
    configCalls = 0;
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "longtail-category", categories: "unknown:news" });
    expect(r.ok, r.text).toBe(true);
    expect(r.text).toContain("Hit");
    expect(r.text).toContain("未被 searxng 声明");
    expect(searchCalls).toEqual([{ engines: "", categories: "unknown:news" }]);
  });
});

describe("/config 取不到时按当次可用信息处理", () => {
  it("配置失败 → 不因校验报错，显式参数仍只转发 engines", async () => {
    configStatus = 500;
    searchCalls = [];
    configCalls = 0;
    try {
      const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
      const r = await svc.search({ query: "config-down", engines: "searxng:google", categories: "bogus" });
      expect(r.ok).toBe(true);
      expect(r.text).toContain("Hit");
      expect(configCalls).toBe(1);
      expect(searchCalls).toEqual([{ engines: "google", categories: "" }]);
    } finally {
      configStatus = 200;
    }
  });

  it("配置失败且无显式引擎 → categories 按原大小写转发，搜索照常执行一次", async () => {
    configStatus = 500;
    searchCalls = [];
    configCalls = 0;
    try {
      const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
      const r = await svc.search({ query: "config-down-category", categories: "News" });
      expect(r.ok).toBe(true);
      expect(r.text).toContain("Hit");
      expect(configCalls).toBe(1);
      expect(searchCalls).toEqual([{ engines: "", categories: "News" }]);
    } finally {
      configStatus = 200;
    }
  });
});

describe("0 结果 + 显式过滤的提示", () => {
  it("显式 engines/categories 且 0 结果 → 文末追加过滤提示", async () => {
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "empty", engines: "searxng:bing", categories: "general" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("没有找到结果");
    expect(r.text).toContain("注：已按");
    expect(r.text).toContain("categories=general");
    expect(r.text).toContain("0 结果可能是该来源未启用或无匹配");
  });

  it("0 结果但未显式过滤 → 不追加提示（旧文案逐字不变）", async () => {
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "empty" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("没有找到结果");
    expect(r.text).not.toContain("注：已按");
  });
});

describe("网关侧搜索源失败的错误码", () => {
  function providerWith(kind: "auth" | "timeout" | "network", message: string): EngineProvider {
    return {
      ...fakeWeiboProvider,
      id: `gateway.search:fake-${kind}`,
      name: `fake-${kind}`,
      displayName: "FakeWeibo",
      authHint: kind === "auth" ? "在 Chrome 登录 weibo.com 后重试。" : undefined,
      runtime: {
        kind: "search",
        search: async () => ({ ok: false, error: { kind, message }, latencyMs: 1 }),
      },
    };
  }

  it("auth → SEARCH_AUTH_REQUIRED，且保留原始信息与处理提示", async () => {
    setExternalEngineProviders([providerWith("auth", "weibo post 失败：AUTH_REQUIRED")]);
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "未登录", categories: "weibo" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SEARCH_AUTH_REQUIRED");
    expect(r.text).toContain("[SEARCH_AUTH_REQUIRED]");
    expect(r.text).toContain("AUTH_REQUIRED");
    expect(r.text).toContain("处理：在 Chrome 登录 weibo.com 后重试。");
  });

  it("timeout 仍映射为 SEARCH_TIMEOUT", async () => {
    setExternalEngineProviders([providerWith("timeout", "命令超时")]);
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "超时", categories: "weibo" });
    expect(r.code).toBe("SEARCH_TIMEOUT");
    expect(r.text).toContain("[SEARCH_TIMEOUT]");
  });

  it("network 仍映射为 SEARCH_UPSTREAM", async () => {
    setExternalEngineProviders([providerWith("network", "连接失败")]);
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "断网", categories: "weibo" });
    expect(r.code).toBe("SEARCH_UPSTREAM");
  });
});
