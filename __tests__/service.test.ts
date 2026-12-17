import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchMetrics } from "../src/search/service.js";
import type { SearchSettingsDeps } from "../src/search/service.js";
import type { Settings } from "../src/settings/index.js";
import { deepMerge, makeSettings, searchServiceDeps, type DeepPartial } from "./helpers/settings.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";

const silentLogger = new Logger("error");
silentLogger.error = () => {};

// mock searxng：返回固定 JSON，记录收到的 query
let mockServer: ReturnType<typeof createHttpServer>;
let searxngPort = 0;
let lastQuery = "";
let requestCount = 0;
let repeatResponseIndex = 0;

beforeAll(async () => {
  mockServer = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/config") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          engines: [{ name: "mock", enabled: true }],
          categories: ["general", "images"],
        }),
      );
      return;
    }
    requestCount++;
    lastQuery = url.searchParams.get("q") ?? "";
    if (lastQuery.startsWith("img:")) {
      const body = {
        query: lastQuery,
        results: [
          {
            url: "https://photo.example/a",
            title: "Cat A",
            content: "",
            engine: "bing images",
            engines: ["bing images"],
            category: "images",
            img_src: "https://img.example/a.jpg",
            resolution: "800 x 600",
            img_format: "jpg",
            score: 2,
          },
          {
            url: "https://photo.example/b",
            title: "Cat B",
            content: "",
            engine: "duckduckgo images",
            engines: ["duckduckgo images"],
            category: "images",
            img_src: "https://img.example/b.jpg",
            score: 1,
          },
        ],
        answers: [],
        corrections: [],
        suggestions: [],
        infoboxes: [],
        unresponsive_engines: [],
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    if (lastQuery === "repeat query") {
      repeatResponseIndex++;
      const fresh = repeatResponseIndex > 1;
      const body = {
        query: url.searchParams.get("q") ?? "",
        results: [
          {
            url: `https://repeat.example/${fresh ? "new" : "old"}`,
            title: fresh ? "History New" : "History Old",
            content: fresh ? "new content" : "old content",
            engine: "ddg",
            score: 0.9,
          },
        ],
        answers: [],
        corrections: [],
        suggestions: [],
        infoboxes: [],
        unresponsive_engines: [],
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    if (lastQuery.startsWith("semantic-")) {
      const body = {
        query: lastQuery,
        results: [
          { url: "https://semantic.example/low", title: "zzzzzzzz", content: "", engine: "ddg", score: 0.9 },
          { url: "https://semantic.example/high", title: lastQuery, content: "", engine: "ddg", score: 0.1 },
        ],
        answers: [],
        corrections: [],
        suggestions: [],
        infoboxes: [],
        unresponsive_engines: [],
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    const body = {
      query: url.searchParams.get("q") ?? "",
      results: [
        { url: "https://good.com/a", title: "Good A", content: "content a", engine: "ddg", score: 0.9 },
        { url: "https://spam.com/x", title: "Spam X", content: "content x", engine: "ddg", score: 0.5 },
        { url: "https://good.com/b", title: "Good B", content: "content b", engine: "google", score: 0.7 },
        { url: "https://good.com/b?utm_source=x", title: "Good B dup", content: "content b dup", engine: "google", score: 0.6 },
      ],
      answers: ["direct answer here"],
      corrections: [],
      suggestions: ["sug1"],
      infoboxes: [],
      unresponsive_engines: [["brave", "too many requests"]],
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
  searxngPort = (mockServer.address() as AddressInfo).port;
});

afterAll(() => {
  mockServer.close();
});

function makeConfig(overrides: DeepPartial<Settings> = {}): SearchSettingsDeps {
  const base: DeepPartial<Settings> = {
    searxng: { url: `http://127.0.0.1:${searxngPort}`, timeout_ms: 3000 },
  };
  return searchServiceDeps(makeSettings(deepMerge(base, overrides)));
}

// 广告过滤：block spam.com
const domainFilter: DomainFilter = {
  enabled: true,
  blocked: new Set(["spam.com"]),
  allowlist: new Set(),
  count: 1,
};

describe("createSearchService", () => {
  it("全链路：调 searxng + 广告过滤 + 去重 + md 渲染", async () => {
    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger, {
      metricsSink: (m) => metrics.push(m),
    });
    const r = await svc.search({ query: "test query" });
    expect(r.ok).toBe(true);
    const text = r.text;

    // 请求构造
    expect(lastQuery).toBe("test query");

    // 广告过滤：spam.com 被过滤
    expect(text).not.toContain("Spam X");
    // 去重：utm 变体合并（保留第一个 Good B，丢弃 Good B dup）
    expect(text).toContain("Good A");
    expect(text).toContain("Good B");
    expect(text).not.toContain("Good B dup");
    // 元数据置顶
    expect(text).toContain("direct answer here");
    expect(text).toContain("sug1");
    // 抑制不可用引擎提示（静默降级，对用户隐藏）
    expect(text).not.toContain("brave");
    expect(text).not.toContain("部分引擎暂不可用");

    // sourceMetrics 保留当次调用与清洗计数。
    const m = await svc.search({ query: "metrics query" });
    expect(m.ok).toBe(true);
    expect(metrics.at(-1)?.sourceMetrics?.find((item) => item.sourceId === "searxng")).toMatchObject({
      called: true,
      status: "success",
    });
  });

  it("重复查询每次都重新出站，且不混入历史结果", async () => {
    repeatResponseIndex = 0;
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const before = requestCount;
    const r1 = await svc.search({ query: "repeat query" });
    const r2 = await svc.search({ query: "repeat query" });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(requestCount - before).toBe(2);
    expect(r1.text).toContain("History Old");
    expect(r2.text).toContain("History New");
    expect(r2.text).not.toContain("History Old");
  });

  it("域过滤器 getter：每次搜索现取，刷新后无需重建服务即可生效", async () => {
    let current: DomainFilter = domainFilter;
    let calls = 0;
    const svc = createSearchService(
      makeConfig(),
      () => {
        calls++;
        return current;
      },
      silentLogger,
    );

    const r1 = await svc.search({ query: "filter-before" });
    expect(r1.ok).toBe(true);
    expect(r1.text).not.toContain("Spam X");
    expect(calls).toBe(1);

    // 模拟 adlist 刷新：只替换过滤器引用，不重建 searchService
    current = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };
    const r2 = await svc.search({ query: "filter-after" });
    expect(r2.ok).toBe(true);
    expect(r2.text).toContain("Spam X");
    expect(calls).toBe(2);
  });

  it("searxng 失败返回结构化错误文本而非崩溃", async () => {
    // 指向一个不存在的端口
    const cfg = makeConfig({ searxng: { url: "http://127.0.0.1:1" } });
    const svc = createSearchService(cfg, domainFilter, silentLogger);
    const r = await svc.search({ query: "x" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("搜索失败");
  });

  it("上游失败时不返回本地语料兜底结果", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const cfg = makeConfig({ searxng: { url: "http://127.0.0.1:1" } });
    const svc = createSearchService(cfg, domainFilter, silentLogger, { embeddingProvider: provider });
    const r = await svc.search({ query: "x" });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("搜索失败");
    expect(r.text).not.toContain("本地语料");
    expect(r.text).not.toContain("本地缓存");
    expect(r.text).not.toContain("## 结果");
  });
});

describe("createSearchService + 结果上限/截断说明", () => {
  // mock searxng 返回 4 条：spam.com 被广告过滤、utm 变体被去重 → 2 条有效候选
  it("num_results 超系统上限：截到上限并在末尾说明", async () => {
    const svc = createSearchService(makeConfig({ search: { max_results_cap: 2 } }), domainFilter, silentLogger);
    const r = await svc.search({ query: "cap query", numResults: 10 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toContain("已按 2 条处理");
    }
  });

  it("候选多于请求条数：说明已显示 X/Y", async () => {
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "more query", numResults: 1 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toContain("已显示 1/2 条");
    }
  });

  it("未截断时不出现任何截断说明", async () => {
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    const r = await svc.search({ query: "full query", numResults: 10 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).not.toContain("已显示");
      expect(r.text).not.toContain("系统上限");
    }
  });
});

describe("createSearchService + 当次语义与无历史语料召回", () => {
  it("当次候选参与语义重排，只嵌入当前请求结果且无历史混入", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger, {
      embeddingProvider: provider,
    });
    const r = await svc.search({ query: "semantic-match" });
    expect(r.ok).toBe(true);
    expect(r.text.indexOf("https://semantic.example/high")).toBeLessThan(
      r.text.indexOf("https://semantic.example/low"),
    );
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]).toEqual(["semantic-match"]);
    expect(provider.calls[1]).toHaveLength(2);
    expect(provider.calls[1]?.join("\n")).toContain("semantic-match");
    expect(provider.calls[1]?.join("\n")).toContain("zzzzzzzz");
  });

  it("当次向量失败回退融合排序并标记 degraded", async () => {
    const provider = new FakeEmbeddingProvider(4, true);
    const metrics: SearchMetrics[] = [];
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger, {
      embeddingProvider: provider,
      metricsSink: (m) => metrics.push(m),
    });
    const r = await svc.search({ query: "failure fallback query" });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("Good A");
    expect(r.text).toContain("Good B");
    expect(r.text.indexOf("Good A")).toBeLessThan(r.text.indexOf("Good B"));
    const m = metrics.at(-1)!;
    expect(m.degraded).toBe(true);
    expect(m.semanticStatus).toBe("degraded");
  });

  it("图片类别：渲染图片直链，且不 embedding / 不混文本召回", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger, {
      embeddingProvider: provider,
    });
    const r = await svc.search({ query: "img:cat", categories: "images" });
    expect(r.ok).toBe(true);
    // 图片直链以 markdown 图片给出
    expect(r.text).toContain("![Cat A](https://img.example/a.jpg)");
    expect(r.text).toContain("[来源页](https://photo.example/a)");
    expect(r.text).toContain("800 x 600");
    // 不 embedding（连 query 向量都不发起）
    expect(provider.calls).toHaveLength(0);
    expect(r.text).not.toContain("本地缓存");
  });
});

describe("空白 query（C-02）", () => {
  it("纯空白 query 返回 SEARCH_INVALID 且不发起上游请求", async () => {
    const svc = createSearchService(makeConfig(), domainFilter, silentLogger);
    requestCount = 0;
    const r = await svc.search({ query: "   " });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("SEARCH_INVALID");
    expect(r.text).toContain("搜索需要一个关键词");
    expect(requestCount).toBe(0);
  });
});
