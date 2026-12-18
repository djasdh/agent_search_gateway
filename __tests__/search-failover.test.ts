import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService } from "../src/search/service.js";
import type { SearchSettingsDeps } from "../src/search/service.js";
import type { Settings } from "../src/settings/index.js";
import { configureWeb, deepMerge, makeSecrets, makeSettings, searchServiceDeps, type DeepPartial } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };

// 记录每次 /search 收到的 engines 参数；新调度器按源调用，每次只点名一个免费 SearXNG 引擎
let engineParams: string[] = [];
let configCalls = 0;
let configMode: "ok" | "http500" = "ok";

function makeConfig(port: number, overrides: DeepPartial<Settings> = {}): SearchSettingsDeps {
  const base: DeepPartial<Settings> = {
    search: {
      fanout_default: 1,
      sources: {
        searxng: { type: "searxng", url: `http://127.0.0.1:${port}`, timeout_ms: 3000 },
      },
      routing: {
        categories: {
          general: {
            mode: "explicit",
            rotating: ["searxng:bing", "searxng:bilibili"],
            order: ["searxng:bing", "searxng:bilibili"],
            fanout: 1,
          },
        },
      },
    },
    rerank: { enabled: false, engine_boost: {} },
  };
  const settings = makeSettings(deepMerge(base, overrides));
  configureWeb(settings, "fallback");
  return searchServiceDeps(settings, makeSecrets());
}

// mock searxng：bing 返回空；bilibili 返回一条结果 + unresponsive 噪声；
// duckduckgo 作为常驻源始终贡献结果
let mockServer: ReturnType<typeof createHttpServer>;
let mockPort = 0;

beforeAll(async () => {
  mockServer = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/config") {
      configCalls++;
      if (configMode === "http500") {
        res.statusCode = 500;
        res.end("{}");
        return;
      }
      res.end(
        JSON.stringify({
          engines: [
            { name: "bilibili", enabled: true },
            { name: "bing", enabled: true },
            { name: "duckduckgo", enabled: true },
          ],
          categories: ["general"],
        }),
      );
      return;
    }
    const engines = url.searchParams.get("engines") ?? "";
    engineParams.push(engines);
    const results: Array<Record<string, unknown>> = [];
    if (engines.includes("duckduckgo")) {
      results.push({
        url: "https://resident.example/q",
        title: "Resident DuckDuckGo Hit",
        content: "resident",
        engine: "duckduckgo",
        score: 0.9,
      });
    }
    if (engines.includes("bilibili")) {
      results.push({
        url: "https://ok.example/x",
        title: "Bilibili Free Hit",
        content: "hit",
        engine: "bilibili",
        score: 0.8,
      });
    }
    res.end(JSON.stringify({ results, unresponsive_engines: [["bing", "engine timeout"]] }));
  });
  await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
  mockPort = (mockServer.address() as AddressInfo).port;
});

afterAll(() => {
  mockServer.close();
});

afterEach(() => {
  configMode = "ok";
  configCalls = 0;
});

describe("createSearchService 新类别路由引擎选择 + 静默降级", () => {
  it("首个轮换源空结果时静默换下一批；每个源只调用一次，降级噪声不暴露", async () => {
    engineParams = [];
    const svc = createSearchService(makeConfig(mockPort), domainFilter, silentLogger);
    const r = await svc.search({ query: "failover" });
    expect(r.ok).toBe(true);
    // 轮换批次：bing 空 → 换 bilibili；不重复调用
    expect(engineParams).toEqual(["bing", "bilibili"]);
    expect(r.text).toContain("Bilibili Free Hit");
    // 降级过程与 unresponsive 噪声都不暴露
    expect(r.text).not.toContain("部分引擎暂不可用");
    expect(r.text).not.toContain("不可用");
  });

  it("显式 engines 采用具名源 → 严格按该集合，不降级到集合外", async () => {
    engineParams = [];
    const svc = createSearchService(makeConfig(mockPort), domainFilter, silentLogger);
    const r = await svc.search({ query: "strict", engines: "searxng:bing" });
    expect(r.ok).toBe(true);
    expect(engineParams).toEqual(["bing"]);
    expect(r.text).toContain("没有找到结果");
  });

  it("裸引擎名不再回退到 SearXNG → SEARCH_INVALID 且零出站", async () => {
    engineParams = [];
    configCalls = 0;
    const svc = createSearchService(makeConfig(mockPort), domainFilter, silentLogger);
    const r = await svc.search({ query: "bare engine", engines: "bing" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SEARCH_INVALID");
    expect(engineParams).toEqual([]);
    expect(configCalls).toBe(0);
  });

  it("fanout=2 → 按源并发调用两家（各一次），不合并成重复批次", async () => {
    engineParams = [];
    const svc = createSearchService(makeConfig(mockPort), domainFilter, silentLogger);
    const r = await svc.search({ query: "fanout", fanout: 2 });
    expect(r.ok).toBe(true);
    expect(engineParams).toHaveLength(2);
    expect([...engineParams].sort()).toEqual(["bilibili", "bing"]);
    expect(r.text).toContain("Bilibili Free Hit");
  });

  it("相同请求重复调用会真实再次访问上游，不重放缓存", async () => {
    engineParams = [];
    const svc = createSearchService(makeConfig(mockPort), domainFilter, silentLogger);
    const r1 = await svc.search({ query: "repeatable", fanout: 1 });
    const r2 = await svc.search({ query: "repeatable", fanout: 1 });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r1.text).toContain("Bilibili Free Hit");
    expect(r2.text).toContain("Bilibili Free Hit");
    expect(engineParams).toEqual(["bing", "bilibili", "bing", "bilibili"]);
  });

  it("常驻源有结果但首批轮换空 → 仍换下一个轮换候选，且常驻源只调用一次", async () => {
    engineParams = [];
    const cfg = makeConfig(mockPort, {
      search: {
        routing: {
          categories: {
            general: {
              mode: "explicit",
              resident: ["searxng:duckduckgo"],
              rotating: ["searxng:bing", "searxng:bilibili"],
              order: ["searxng:duckduckgo", "searxng:bing", "searxng:bilibili"],
              fanout: 1,
            },
          },
        },
      },
    });
    const svc = createSearchService(cfg, domainFilter, silentLogger);
    const r = await svc.search({ query: "resident-masks-rotating" });
    expect(r.ok).toBe(true);
    // 首批 resident=duckduckgo 与 rotating=bing 并发；bing 空 → 次批 bilibili 贡献
    expect([...engineParams].sort()).toEqual(["bilibili", "bing", "duckduckgo"]);
    expect(engineParams.filter((name) => name === "duckduckgo")).toHaveLength(1);
    expect(r.text).toContain("Bilibili Free Hit");
    expect(r.text).toContain("Resident DuckDuckGo Hit");
  });

  it("常驻源有结果但全部轮换候选都空 → 仍返回常驻源结果（不报错）", async () => {
    engineParams = [];
    const cfg = makeConfig(mockPort, {
      search: {
        routing: {
          categories: {
            general: {
              mode: "explicit",
              resident: ["searxng:duckduckgo"],
              rotating: ["searxng:bing"], // 无 bilibili → 轮换永不贡献
              order: ["searxng:duckduckgo", "searxng:bing"],
              fanout: 1,
            },
          },
        },
      },
    });
    const svc = createSearchService(cfg, domainFilter, silentLogger);
    const r = await svc.search({ query: "resident-only" });
    expect(r.ok).toBe(true);
    expect([...engineParams].sort()).toEqual(["bing", "duckduckgo"]);
    expect(r.text).toContain("Resident DuckDuckGo Hit");
  });

  it("配置探测失败不写入跨请求缓存：下一次请求重新探测并恢复显式校验", async () => {
    engineParams = [];
    configCalls = 0;
    configMode = "http500";
    const svc = createSearchService(makeConfig(mockPort), domainFilter, silentLogger);
    const first = await svc.search({ query: "probe-fail", engines: "searxng:ghost" });
    // 当次探测失败按既有语义跳过校验，且显式校验与调度源共用这一次失败探测。
    expect(first.ok).toBe(true);
    expect(configCalls).toBe(1);
    expect(engineParams).toEqual(["ghost"]);

    configMode = "ok";
    const second = await svc.search({ query: "probe-recover", engines: "searxng:ghost" });
    expect(second.ok).toBe(false);
    expect(second.code).toBe("SEARCH_INVALID");
    expect(configCalls).toBe(2);
    expect(engineParams).toEqual(["ghost"]);
  });

  it("同次多个具名引擎共用一次 /config 探测（探测失败也不重复请求）", async () => {
    engineParams = [];
    configCalls = 0;
    configMode = "http500";
    const svc = createSearchService(makeConfig(mockPort), domainFilter, silentLogger);
    const r = await svc.search({ query: "multi-named-probe" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Bilibili Free Hit");
    expect(configCalls).toBe(1);
    expect(engineParams).toEqual(["bing", "bilibili"]);
  });
});
