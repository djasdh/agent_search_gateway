import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchMetrics, type SearchParams, type SearchSettingsDeps } from "../src/search/service.js";
import type { Settings } from "../src/settings/index.js";
import { configureWeb, deepMerge, makeSecrets, makeSettings, searchServiceDeps, type DeepPartial } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };

const DEEPSEEK_ID = "gateway.upstream:deepseek";

interface MockState {
  searxngResults: Array<Record<string, unknown>>;
  searxngStatus: number;
  rawResults: Array<Record<string, unknown>>;
  rawStatus: number;
  rawDelayMs: number;
  harnessContent: unknown[];
  harnessStatus: number;
  searxngRequests: number;
  rawRequests: number;
  harnessRequests: number;
  configRequests: number;
  lastSearxngQuery?: string;
  /** 两边请求到达 mock 的时间，用于确认并发发起。 */
  searxngStartedAt?: number;
  rawStartedAt?: number;
  lastRawBody?: Record<string, unknown>;
  lastRawHeaders?: IncomingMessage["headers"];
  lastHarnessBody?: Record<string, unknown>;
  lastHarnessHeaders?: IncomingMessage["headers"];
}

const mock: MockState = {
  searxngResults: [],
  searxngStatus: 200,
  rawResults: [],
  rawStatus: 200,
  rawDelayMs: 0,
  harnessContent: [],
  harnessStatus: 200,
  searxngRequests: 0,
  rawRequests: 0,
  harnessRequests: 0,
  configRequests: 0,
};

/** 每个测试独立清理 mock 状态（服务实例的缓存另行用新 service 隔离）。 */
function resetMock(): void {
  mock.searxngResults = [];
  mock.searxngStatus = 200;
  mock.rawResults = [];
  mock.rawStatus = 200;
  mock.rawDelayMs = 0;
  mock.harnessContent = [];
  mock.harnessStatus = 200;
  mock.searxngRequests = 0;
  mock.rawRequests = 0;
  mock.harnessRequests = 0;
  mock.configRequests = 0;
  mock.lastSearxngQuery = undefined;
  mock.searxngStartedAt = undefined;
  mock.rawStartedAt = undefined;
  mock.lastRawBody = undefined;
  mock.lastRawHeaders = undefined;
  mock.lastHarnessBody = undefined;
  mock.lastHarnessHeaders = undefined;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJson(res: ServerResponse, body: unknown, status = 200): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function searchResult(
  url: string,
  title: string,
  options: { content?: string; score?: number } = {},
): Record<string, unknown> {
  return {
    url,
    title,
    content: options.content ?? `${title} content`,
    engine: "mock",
    score: options.score ?? 0.5,
  };
}

function handleConfigRequest(res: ServerResponse): void {
  mock.configRequests++;
  sendJson(res, {
    engines: [{ name: "mock", enabled: true }],
    categories: ["general"],
  });
}

function handleSearxngSearch(url: URL, res: ServerResponse): void {
  mock.searxngRequests++;
  mock.searxngStartedAt = Date.now();
  mock.lastSearxngQuery = url.searchParams.get("q") ?? "";
  if (mock.searxngStatus !== 200) {
    res.statusCode = mock.searxngStatus;
    res.end("searxng mock failure");
    return;
  }
  sendJson(res, { query: mock.lastSearxngQuery, results: mock.searxngResults });
}

async function handleRawSearch(req: IncomingMessage, res: ServerResponse): Promise<void> {
  mock.rawRequests++;
  mock.rawStartedAt = Date.now();
  mock.lastRawBody = JSON.parse(await readBody(req)) as Record<string, unknown>;
  mock.lastRawHeaders = req.headers;
  if (mock.rawDelayMs > 0) await delay(mock.rawDelayMs);
  if (mock.rawStatus !== 200) {
    sendJson(res, { error: { message: "raw upstream boom" } }, mock.rawStatus);
    return;
  }
  sendJson(res, { results: mock.rawResults });
}

async function handleHarness(req: IncomingMessage, res: ServerResponse): Promise<void> {
  mock.harnessRequests++;
  mock.lastHarnessBody = JSON.parse(await readBody(req)) as Record<string, unknown>;
  mock.lastHarnessHeaders = req.headers;
  if (mock.harnessStatus !== 200) {
    sendJson(res, { type: "error", error: { message: "harness upstream boom" } }, mock.harnessStatus);
    return;
  }
  sendJson(res, { content: mock.harnessContent });
}

function routeGet(req: IncomingMessage, url: URL, res: ServerResponse): boolean {
  if (req.method !== "GET") return false;
  if (url.pathname === "/config") {
    handleConfigRequest(res);
    return true;
  }
  if (url.pathname === "/search") {
    handleSearxngSearch(url, res);
    return true;
  }
  return false;
}

async function routePost(req: IncomingMessage, url: URL, res: ServerResponse): Promise<boolean> {
  if (req.method !== "POST") return false;
  if (url.pathname === "/v1/tools/search") {
    await handleRawSearch(req, res);
    return true;
  }
  if (url.pathname === "/anthropic/v1/messages") {
    await handleHarness(req, res);
    return true;
  }
  return false;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (routeGet(req, url, res)) return;
  if (await routePost(req, url, res)) return;
  res.statusCode = 404;
  res.end("not found");
}

let mockServer: ReturnType<typeof createHttpServer>;
let baseUrl = "";

beforeAll(async () => {
  mockServer = createHttpServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  mockServer.close();
});

beforeEach(() => {
  resetMock();
});

function makeDeps(
  overrides: DeepPartial<Settings> = {},
  secrets = makeSecrets({ search: { deepseek: { api_key: "test-key" } } }),
): SearchSettingsDeps {
  const base: DeepPartial<Settings> = {
    search: {
      sources: {
        searxng: { type: "searxng", url: baseUrl, timeout_ms: 3000 },
      },
      routing: { categories: { general: { resident: ["searxng", "gateway.upstream:deepseek"], order: ["searxng", "gateway.upstream:deepseek"] } } },
      deepseek: {
        enabled: true,
        mode: "raw",
        limit: 10,
        api: { base_url: `${baseUrl}/v1/tools`, timeout_ms: 3000 },
        harness: { base_url: `${baseUrl}/anthropic/v1`, timeout_ms: 3000 },
      },
    },
    rerank: { enabled: false, engine_boost: {} },
  };
  const settings = makeSettings(deepMerge(base, overrides));
  configureWeb(settings, "fallback");
  return searchServiceDeps(settings, secrets);
}

function harnessBlock(results: Array<Record<string, unknown>>): Record<string, unknown> {
  return { type: "web_search_tool_result", content: results };
}

function harnessResult(
  url: string,
  title: string,
  options: { snippet?: string; page_age?: string } = {},
): Record<string, unknown> {
  return {
    type: "web_search_result",
    url,
    title,
    snippet: options.snippet,
    page_age: options.page_age,
  };
}

/** 找到包含指定文本的渲染行（用于断言该条目的 score 标注与相对顺序）。 */
function lineWith(text: string, needle: string): string {
  const line = text.split("\n").find((l) => l.includes(needle));
  expect(line).toBeDefined();
  return line ?? "";
}

describe("searxng + DeepSeek 通用上游融合", () => {
  it("general 查询并发调用 searxng 与 DeepSeek，输出同时包含两边结果", async () => {
    mock.searxngResults = [
      searchResult("https://searxng.example/1", "Searxng One", { score: 0.9 }),
      searchResult("https://searxng.example/2", "Searxng Two", { score: 0.5 }),
    ];
    mock.rawResults = [
      { url: "https://deepseek.example/1", title: "DeepSeek One", summary: "d1", rerank_score: 2.4 },
      { url: "https://deepseek.example/2", title: "DeepSeek Two", summary: "d2", rerank_score: 1.5 },
    ];

    const svc = createSearchService(makeDeps(), domainFilter, silentLogger);
    const r = await svc.search({ query: "concurrent" });

    expect(r.ok).toBe(true);
    expect(mock.searxngRequests).toBe(1);
    expect(mock.rawRequests).toBe(1);
    expect(mock.configRequests).toBe(1);
    // 两边是并发发起的（顺序等待会串行到毫秒级之后；这里只做宽松窗口断言）
    expect(mock.searxngStartedAt).toBeDefined();
    expect(mock.rawStartedAt).toBeDefined();
    expect(Math.abs((mock.searxngStartedAt ?? 0) - (mock.rawStartedAt ?? 0))).toBeLessThan(200);
    expect(mock.lastSearxngQuery).toBe("concurrent");
    expect(mock.lastRawBody).toMatchObject({ query: "concurrent", count: 10, need_content: false });
    expect(mock.lastRawHeaders?.authorization).toBe("Bearer test-key");
    expect(r.text).toContain("Searxng One");
    expect(r.text).toContain("Searxng Two");
    expect(r.text).toContain("DeepSeek One");
    expect(r.text).toContain("DeepSeek Two");
  });

  it("两个源的第一名都得到名次分 1.00", async () => {
    mock.searxngResults = [
      searchResult("https://searxng.example/a", "Searxng First", { score: 0.9 }),
      searchResult("https://searxng.example/b", "Searxng Second", { score: 0.4 }),
    ];
    mock.rawResults = [
      { url: "https://deepseek.example/a", title: "DeepSeek First", summary: "d1", rerank_score: 2.7 },
      { url: "https://deepseek.example/b", title: "DeepSeek Second", summary: "d2", rerank_score: 1.2 },
    ];

    const svc = createSearchService(makeDeps(), domainFilter, silentLogger);
    const r = await svc.search({ query: "both first" });
    expect(r.ok).toBe(true);

    expect(lineWith(r.text, "Searxng First")).toContain("score 1.00");
    expect(lineWith(r.text, "DeepSeek First")).toContain("score 1.00");
    // 两个源的第二名都是 1/2
    expect(lineWith(r.text, "Searxng Second")).toContain("score 0.50");
    expect(lineWith(r.text, "DeepSeek Second")).toContain("score 0.50");
  });

  it("重复 URL 只出现一次，engines 取并集且空字段互补", async () => {
    mock.searxngResults = [
      searchResult("https://dup.example/page?utm_source=searxng", "Dup Searxng", { content: "", score: 0.9 }),
    ];
    mock.rawResults = [
      { url: "https://dup.example/page", title: "Dup DeepSeek", summary: "deepseek content", rerank_score: 2.4 },
    ];

    const svc = createSearchService(makeDeps(), domainFilter, silentLogger);
    const r = await svc.search({ query: "duplicate" });
    expect(r.ok).toBe(true);

    // 规范化 URL 合并为单一单元，原始来源引用全部保留。
    const results = r.results ?? [];
    expect(results).toHaveLength(1);
    expect(results[0]!.origins.map((origin) => origin.ref)).toEqual(expect.arrayContaining([
      "web@https://dup.example/page?utm_source=searxng",
      "web@https://dup.example/page",
    ]));
    expect(results[0]!.origins).toHaveLength(2);
    // 仅 1 条 Markdown 标题链接与 1 条 locator，不再按 URL 出现次数计数。
    const lines = r.text.split(/\r?\n/);
    const titleLines = lines.filter((line) => /^\d+\. \[Dup Searxng\]\(https:\/\/dup\.example\/page/.test(line));
    const locatorLines = lines.filter((line) =>
      line.includes("`web@https://dup.example/page?utm_source=searxng` · 0–0"),
    );
    expect(titleLines).toHaveLength(1);
    expect(locatorLines).toHaveLength(1);
    // engines 并集（searxng 的 mock + deepseek）。
    const dupLine = titleLines[0]!;
    expect(dupLine.includes("mock/deepseek") || dupLine.includes("deepseek/mock")).toBe(true);
    // 空 content 由另一源补齐，作为附加展示保留原始命中。
    expect(r.text).toContain("Dup Searxng");
    expect(r.text).toContain("deepseek content");
  });

  it("harness 结果（无 score）按名次归一化，不被垫底或误杀", async () => {
    mock.searxngResults = [
      searchResult("https://searxng.example/a", "Searxng First", { score: 0.9 }),
      searchResult("https://searxng.example/b", "Searxng Second", { score: 0.4 }),
    ];
    mock.harnessContent = [
      harnessBlock([
        harnessResult("https://harness.example/top", "Harness Top", { snippet: "h1" }),
        harnessResult("https://harness.example/next", "Harness Next", { snippet: "h2" }),
      ]),
    ];

    const deps = makeDeps({ search: { deepseek: { mode: "harness" } } });
    const svc = createSearchService(deps, domainFilter, silentLogger);
    const r = await svc.search({ query: "harness rank" });
    expect(r.ok).toBe(true);

    // harness 请求走 Messages 端点
    expect(mock.harnessRequests).toBe(1);
    expect(mock.rawRequests).toBe(0);

    // 第一名拿到 1.00，且排在 searxng 第二名（0.50）之前
    expect(lineWith(r.text, "Harness Top")).toContain("score 1.00");
    expect(r.text.indexOf("Harness Top")).toBeLessThan(r.text.indexOf("Searxng Second"));
  });

  it("min_score 按聚合后的展示融合分过滤（含阈值边界），缺失分不伪造", async () => {
    mock.searxngResults = [
      searchResult("https://searxng.example/keep", "Searxng Kept", { score: 0.9 }),
      searchResult("https://searxng.example/drop", "Searxng Dropped", { score: 0.3 }),
    ];
    mock.rawResults = [
      { url: "https://deepseek.example/keep", title: "Raw Kept", summary: "k", rerank_score: 2.4 },
      { url: "https://deepseek.example/drop", title: "Raw Dropped", summary: "d", rerank_score: 0.6 },
    ];

    const rawService = createSearchService(makeDeps(), domainFilter, silentLogger);
    // 多源各 2 条：展示融合分为 1.00, 1.00, 0.50, 0.50；min_score=0.5 含边界全部保留。
    const boundary = await rawService.search({ query: "min score raw", minScore: 0.5 });
    expect(boundary.ok).toBe(true);
    expect(boundary.text).toContain("Searxng Kept");
    expect(boundary.text).toContain("Searxng Dropped");
    expect(boundary.text).toContain("Raw Kept");
    expect(boundary.text).toContain("Raw Dropped");
    expect(lineWith(boundary.text, "Searxng Dropped")).toContain("score 0.50");
    expect(lineWith(boundary.text, "Raw Dropped")).toContain("score 0.50");

    const aboveService = createSearchService(makeDeps(), domainFilter, silentLogger);
    const above = await aboveService.search({ query: "min score raw", minScore: 0.51 });
    expect(above.ok).toBe(true);
    expect(above.text).toContain("Searxng Kept");
    expect(above.text).toContain("Raw Kept");
    expect(above.text).not.toContain("Searxng Dropped");
    expect(above.text).not.toContain("Raw Dropped");

    // harness 无原始分：多源展示为名次融合分 1.00，不伪造原始分也不误杀。
    resetMock();
    mock.searxngResults = [searchResult("https://searxng.example/keep", "Searxng Kept", { score: 0.9 })];
    mock.harnessContent = [harnessBlock([harnessResult("https://harness.example/low", "Harness Unscored")])];
    const harnessService = createSearchService(
      makeDeps({ search: { deepseek: { mode: "harness" } } }),
      domainFilter,
      silentLogger,
    );
    const harnessOutcome = await harnessService.search({ query: "min score harness", minScore: 0.5 });
    expect(harnessOutcome.ok).toBe(true);
    expect(harnessOutcome.text).toContain("Harness Unscored");
    expect(lineWith(harnessOutcome.text, "Harness Unscored")).toContain("score 1.00");
  });

  it.each([
    { label: "开启", enabled: true, first: "DeepSeek First", second: "Searxng First" },
    { label: "关闭", enabled: false, first: "Searxng First", second: "DeepSeek First" },
  ])("engine_boost 影响最终顺序（$label：开启 DeepSeek 置顶，关闭同分按计划顺序）", async ({
    enabled,
    first,
    second,
  }) => {
    mock.searxngResults = [
      searchResult("https://searxng.example/first", "Searxng First", { score: 0.9 }),
      searchResult("https://searxng.example/second", "Searxng Second", { score: 0.5 }),
    ];
    mock.rawResults = [
      { url: "https://deepseek.example/first", title: "DeepSeek First", summary: "d", rerank_score: 2.4 },
      { url: "https://deepseek.example/second", title: "DeepSeek Second", summary: "d", rerank_score: 1.2 },
    ];

    const deps = makeDeps({ rerank: { enabled, engine_boost: { deepseek: 2 } } });
    const svc = createSearchService(deps, domainFilter, silentLogger);
    const r = await svc.search({ query: "boosted" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain(first);
    expect(r.text).toContain(second);
    expect(r.text.indexOf(first)).toBeLessThan(r.text.indexOf(second));
  });

  it("DeepSeek HTTP 500 → searxng 结果正常 + 降级提示 + 标记结果不完整", async () => {
    mock.rawStatus = 500;
    mock.searxngResults = [searchResult("https://searxng.example/ok", "Searxng Survives", { score: 0.9 })];

    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(makeDeps(), domainFilter, silentLogger, {
      metricsSink: (m) => metrics.push(m),
    });
    const r = await svc.search({ query: "deepseek 500" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Searxng Survives");
    expect(r.text).toContain("DeepSeek 上游不可用");
    expect(r.text).toContain("以下结果不含 DeepSeek");
    const m = metrics.at(-1)!;
    expect(m.incomplete).toBe(true);
    expect(m.sourceMetrics?.find((item) => item.sourceId === DEEPSEEK_ID)).toMatchObject({
      called: true,
      status: "failed",
    });
  });

  it("DeepSeek 超时 → searxng 结果正常 + timeout 提示", async () => {
    mock.rawDelayMs = 300;
    mock.searxngResults = [searchResult("https://searxng.example/ok", "Searxng Survives", { score: 0.9 })];

    const deps = makeDeps({ search: { deepseek: { api: { timeout_ms: 50 } } } });
    const svc = createSearchService(deps, domainFilter, silentLogger);
    const r = await svc.search({ query: "deepseek timeout" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Searxng Survives");
    expect(r.text).toContain("DeepSeek 上游不可用（timeout）");
  });

  it("searxng HTTP 500 但 DeepSeek 成功 → 不计为未返回结果，标记不完整与失败源 unavailable", async () => {
    mock.searxngStatus = 500;
    mock.rawResults = [
      { url: "https://deepseek.example/only", title: "DeepSeek Only", summary: "only", rerank_score: 2.4 },
    ];

    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(makeDeps(), domainFilter, silentLogger, {
      metricsSink: (metric) => metrics.push(metric),
    });
    const r = await svc.search({ query: "searxng down" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("DeepSeek Only");
    expect(r.text).toContain("本次结果不完整");
    expect(r.text).toContain("SearXNG (searxng)");
    expect(r.text).toContain("unavailable");
    expect(r.text).not.toContain("未返回结果");
    const metric = metrics.at(-1)!;
    expect(metric.incomplete).toBe(true);
    expect(metric.sourceMetrics?.find((item) => item.sourceId === "searxng")).toMatchObject({
      called: true,
      status: "failed",
      error: { category: "unavailable", status: 500 },
    });
  });

  it("两边都失败 → ok:false，错误文本包含双方原因", async () => {
    mock.searxngStatus = 500;
    mock.rawStatus = 500;

    const svc = createSearchService(makeDeps(), domainFilter, silentLogger);
    const r = await svc.search({ query: "all down" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("搜索失败");
    expect(r.text).toContain("searxng");
    expect(r.text).toContain("DeepSeek");
  });
});

describe("DeepSeek 通用上游参与条件", () => {
  async function expectSkipped(params: SearchParams, overrides: DeepPartial<Settings> = {}): Promise<void> {
    resetMock();
    mock.searxngResults = [searchResult("https://searxng.example/only", "Searxng Only", { score: 0.9 })];
    const svc = createSearchService(makeDeps(overrides), domainFilter, silentLogger);
    const r = await svc.search(params);
    expect(r.ok).toBe(true);
    expect(mock.rawRequests).toBe(0);
    expect(mock.harnessRequests).toBe(0);
  }

  it("categories=news 不调用 DeepSeek", async () => {
    await expectSkipped({ query: "news", categories: "news" });
  });

  it("显式 engines=mock 不调用 DeepSeek", async () => {
    await expectSkipped({ query: "explicit", engines: "searxng:mock" });
  });

  it("空 query 按 C-02 拒绝且不产生任何出站请求", async () => {
    resetMock();
    const svc = createSearchService(makeDeps(), domainFilter, silentLogger);
    const r = await svc.search({ query: "" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SEARCH_INVALID");
    expect(r.text).toContain("搜索需要一个关键词");
    expect(mock.searxngRequests).toBe(0);
    expect(mock.configRequests).toBe(0);
    expect(mock.rawRequests).toBe(0);
    expect(mock.harnessRequests).toBe(0);
  });

  it("启用但缺凭据的 DeepSeek 默认跳过，不写入普通结果提示", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    try {
      const deps = makeDeps({}, makeSecrets());
      mock.searxngResults = [searchResult("https://searxng.example/only", "Searxng Only", { score: 0.9 })];
      const svc = createSearchService(deps, domainFilter, silentLogger);

      const general = await svc.search({ query: "general unavailable upstream" });
      expect(general.ok).toBe(true);
      expect(general.text).not.toContain("DeepSeek 上游已启用但不可用");
      expect(general.text).not.toContain("本次结果不完整");

      resetMock();
      mock.searxngResults = [searchResult("https://searxng.example/image", "Searxng Image", { score: 0.9 })];
      const images = await svc.search({ query: "images unavailable upstream", categories: "images" });
      expect(images.ok).toBe(true);
      expect(images.text).not.toContain("DeepSeek 上游已启用但不可用");

      resetMock();
      mock.searxngResults = [searchResult("https://searxng.example/mock", "Searxng Explicit", { score: 0.9 })];
      const explicit = await svc.search({ query: "explicit unavailable upstream", engines: "searxng:mock" });
      expect(explicit.ok).toBe(true);
      expect(explicit.text).not.toContain("DeepSeek 上游已启用但不可用");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("search.deepseek.enabled=false 不调用 DeepSeek", async () => {
    await expectSkipped({ query: "disabled" }, { search: { deepseek: { enabled: false } } });
  });
});

describe("DeepSeek 通用上游重复请求、指标与部分失败", () => {
  it("同一查询每次都重新出站，且不混入历史结果", async () => {
    mock.searxngResults = [searchResult("https://searxng.example/a", "Searxng Hit", { score: 0.9 })];
    mock.rawResults = [{ url: "https://deepseek.example/a", title: "DeepSeek Old", summary: "old", rerank_score: 2.4 }];

    const svc = createSearchService(makeDeps(), domainFilter, silentLogger);
    const r1 = await svc.search({ query: "repeat me" });
    expect(r1.ok).toBe(true);
    expect(r1.text).toContain("DeepSeek Old");

    mock.searxngResults = [searchResult("https://searxng.example/b", "Searxng New", { score: 0.9 })];
    mock.rawResults = [{ url: "https://deepseek.example/b", title: "DeepSeek New", summary: "new", rerank_score: 2.4 }];
    const r2 = await svc.search({ query: "repeat me" });
    expect(r2.ok).toBe(true);
    expect(r2.text).toContain("DeepSeek New");
    expect(r2.text).not.toContain("DeepSeek Old");
    expect(r2.text).not.toContain("Searxng Hit");
    expect(mock.searxngRequests).toBe(2);
    expect(mock.rawRequests).toBe(2);
  });

  it("DeepSeek 失败后再次查询重新出站并恢复，不保留降级历史", async () => {
    mock.searxngResults = [searchResult("https://searxng.example/a", "Searxng Hit", { score: 0.9 })];
    mock.rawStatus = 500;

    const svc = createSearchService(makeDeps(), domainFilter, silentLogger);
    const r1 = await svc.search({ query: "degraded retry" });
    expect(r1.ok).toBe(true);
    expect(r1.text).toContain("DeepSeek 上游不可用");

    mock.rawStatus = 200;
    mock.rawResults = [
      { url: "https://deepseek.example/recovered", title: "DeepSeek Recovered", summary: "ok", rerank_score: 2.4 },
    ];
    const r2 = await svc.search({ query: "degraded retry" });
    expect(r2.ok).toBe(true);
    expect(r2.text).toContain("DeepSeek Recovered");
    expect(r2.text).not.toContain("DeepSeek 上游不可用");
    expect(mock.searxngRequests).toBe(2);
    expect(mock.rawRequests).toBe(2);
  });

  it("metrics 捕获通用上游 sourceMetrics（called / status / 原始与清洗条数）", async () => {
    mock.searxngResults = [searchResult("https://searxng.example/a", "Searxng Hit", { score: 0.9 })];
    mock.rawResults = [
      { url: "https://deepseek.example/a", title: "DeepSeek A", summary: "a", rerank_score: 2.4 },
      { url: "https://deepseek.example/b", title: "DeepSeek B", summary: "b", rerank_score: 1.5 },
    ];

    const captured: SearchMetrics[] = [];
    const svc = createSearchService(makeDeps(), domainFilter, silentLogger, {
      metricsSink: (metrics) => captured.push(metrics),
    });
    await svc.search({ query: "metrics q" });

    expect(captured).toHaveLength(1);
    const upstream = captured[0].sourceMetrics?.find((item) => item.sourceId === DEEPSEEK_ID);
    expect(upstream).toMatchObject({
      called: true,
      status: "success",
      rawCount: 2,
      cleanedCount: 2,
    });
    expect(upstream?.billing).toEqual({ usage: [{ unit: "requests", amount: 1 }] });
    expect(captured[0].billing?.coverage).toMatchObject({
      knownSources: 1,
      complete: false,
    });
    expect(captured[0].incomplete).toBe(false);
  });

  it("DeepSeek 关闭时输出不含 deepseek，行为与单上游一致", async () => {
    mock.searxngResults = [searchResult("https://searxng.example/only", "Searxng Only", { score: 0.9 })];

    const svc = createSearchService(
      makeDeps({ search: { deepseek: { enabled: false } } }),
      domainFilter,
      silentLogger,
    );
    const r = await svc.search({ query: "single upstream" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Searxng Only");
    expect(r.text.toLowerCase()).not.toContain("deepseek");
    expect(mock.rawRequests).toBe(0);
  });
});
