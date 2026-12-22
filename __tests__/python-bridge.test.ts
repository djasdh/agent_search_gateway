import { describe, expect, it, vi } from "vitest";
import type { CapabilitySearchResult } from "../src/capabilities/catalog.js";
import type { FetchOutcome, FetchResolveOutcome, FetchService } from "../src/fetch/service.js";
import type { CleanedResult } from "../src/search/clean.js";
import type { SearchOutcome, SearchService } from "../src/search/service-types.js";
import { createPythonBridge } from "../src/python/bridge.js";

const UNKNOWN_METHOD_CODE = "PYTHON_BRIDGE_UNKNOWN_METHOD";
const INVALID_PARAMS_CODE = "PYTHON_BRIDGE_INVALID_PARAMS";
const ABORTED_CODE = "PYTHON_BRIDGE_ABORTED";

type DiscoverParams = {
  query?: string;
  tool?: "search" | "fetch";
  match?: "regex" | "exact" | "fuzzy";
  limit?: number;
};

type DiscoverFn = (params: DiscoverParams) => Promise<CapabilitySearchResult>;
type PublishFn = (path: string, signal: AbortSignal) => Promise<unknown>;

function createBridge() {
  const search = vi.fn<SearchService["search"]>(async () => ({
    ok: true,
    text: "ok",
    results: [],
  }));
  const fetch = vi.fn<FetchService["fetch"]>(async () => ({ ok: true, text: "" }));
  const resolve = vi.fn<FetchService["resolve"]>(async (ref) => ({ ok: true, ref, text: "" }));
  const discover = vi.fn<DiscoverFn>(async () => ({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] }));
  const publish = vi.fn<PublishFn>(async () => ({ ok: true }));
  const bridge = createPythonBridge({ search, fetch, resolve, discover, publish });
  return { bridge, search, fetch, resolve, discover, publish };
}

describe("python bridge", () => {
  it("search 将显式选源和限制转为正式参数，并只返回公开候选字段", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;
    const internalResult = {
      ref: "web@https://example.com/article",
      text: "数据库事务正文",
      key: "article:1",
      version: "v1",
      score: 0.9,
      range: [0, 0],
      origins: [{ sourceId: "local_sx", rank: 1, ref: "web@https://example.com/article", engines: ["local_sx"] }],
      url: "https://example.com/article",
      display: { title: "标题", content: "摘要", publishedDate: "2024-01-02" },
      fusionScore: 0.8,
      rerankScore: 0.7,
      internalOnly: "不得透传",
    } as CleanedResult & { internalOnly: string };
    search.mockResolvedValue({
      ok: true,
      text: "渲染文本",
      results: [internalResult],
    });

    const result = await bridge(
      "search",
      {
        query: "数据库事务",
        engines: ["local_sx", "web:google"],
        categories: ["general", "news"],
        limit: 8,
      },
      signal,
    );

    expect(search).toHaveBeenCalledWith({
      query: "数据库事务",
      engines: "local_sx,web:google",
      categories: "general,news",
      numResults: 8,
      signal,
    });
    expect(result).toEqual([
      {
        ref: "web@https://example.com/article",
        title: "标题",
        url: "https://example.com/article",
        text: "摘要",
        sources: ["local_sx"],
        engines: ["local_sx"],
        score: 0.8,
        published_at: "2024-01-02",
        version: "v1",
        key: "article:1",
      },
    ]);
  });

  it("search 映射 language/safesearch/min_score/recall_limit/fanout 并接受边界值", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;
    const cases = [
      {
        input: { query: "下限", language: "zh-CN", safesearch: "0", min_score: 0, recall_limit: 1, fanout: 1 },
        expected: { query: "下限", language: "zh-CN", safeSearch: "0", minScore: 0, recallLimit: 1, fanout: 1, signal },
      },
      {
        input: { query: "上限", language: "", safesearch: "2", min_score: 1, recall_limit: 1000, fanout: 4 },
        expected: { query: "上限", language: "", safeSearch: "2", minScore: 1, recallLimit: 1000, fanout: 4, signal },
      },
    ];
    for (const item of cases) {
      await bridge("search", item.input, signal);
    }
    expect(search.mock.calls.map(([params]) => params)).toEqual(cases.map((item) => item.expected));
  });

  it("search 拒绝新参数的非法类型与边界且不调用后端", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;
    const bad = [
      { query: "q", language: 1 },
      { query: "q", language: null },
      { query: "q", language: ["zh"] },
      { query: "q", safesearch: "3" },
      { query: "q", safesearch: 1 },
      { query: "q", safesearch: null },
      { query: "q", min_score: -0.01 },
      { query: "q", min_score: 1.01 },
      { query: "q", min_score: "0.5" },
      { query: "q", min_score: true },
      { query: "q", recall_limit: 0 },
      { query: "q", recall_limit: 1001 },
      { query: "q", recall_limit: 1.5 },
      { query: "q", recall_limit: "5" },
      { query: "q", fanout: 0 },
      { query: "q", fanout: 5 },
      { query: "q", fanout: 1.5 },
      { query: "q", fanout: "2" },
    ];
    for (const params of bad) {
      await expect(bridge("search", params, signal)).rejects.toMatchObject({
        code: INVALID_PARAMS_CODE,
      });
    }
    expect(search).not.toHaveBeenCalled();
  });

  it("search 对旧 num_results 与字符串来源给出明确替代示例", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;
    await expect(
      bridge("search", { query: "q", num_results: 3 }, signal),
    ).rejects.toMatchObject({
      code: INVALID_PARAMS_CODE,
      message: expect.stringMatching(/num_results.*limit/),
    });
    await expect(
      bridge("search", { query: "q", engines: "exa" }, signal),
    ).rejects.toMatchObject({
      code: INVALID_PARAMS_CODE,
      message: expect.stringContaining('engines=["exa"]'),
    });
    await expect(
      bridge("search", { query: "q", categories: "general" }, signal),
    ).rejects.toMatchObject({
      code: INVALID_PARAMS_CODE,
      message: expect.stringContaining('categories=["general"]'),
    });
    expect(search).not.toHaveBeenCalled();
  });

  it("search 仅提供 query 时不注入多余参数", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;

    const result = await bridge("search", { query: "仅查询" }, signal);

    expect(search).toHaveBeenCalledWith({ query: "仅查询", signal });
    expect(result).toEqual([]);
  });

  it("search 翻页只转发 query 与 page，并在带分页元数据时投影当前页候选", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;
    search.mockResolvedValue({
      ok: true,
      text: "渲染文本",
      pagination: {
        search_id: "srch_abc",
        page: 2,
        page_size: 5,
        total: 12,
        total_pages: 3,
      },
      results: [
        {
          ref: "web@https://example.com/2",
          text: "第二页",
          key: "article:2",
          version: "v2",
          score: 0.8,
          range: [1, 2],
          origins: [{ sourceId: "local_sx", rank: 2, ref: "web@https://example.com/2", engines: ["local_sx"] }],
          internalOnly: "不得透传",
        } as CleanedResult & { internalOnly: string },
      ],
    });

    const result = await bridge("search", { query: "srch_abc", page: 2 }, signal);

    expect(search).toHaveBeenCalledWith({ query: "srch_abc", page: 2, signal });
    expect(result).toEqual({
      search_id: "srch_abc",
      page: 2,
      page_size: 5,
      total: 12,
      total_pages: 3,
      results: [
        {
          ref: "web@https://example.com/2",
          title: null,
          url: null,
          text: "第二页",
          sources: ["local_sx"],
          engines: ["local_sx"],
          score: 0.8,
          published_at: null,
          range: [1, 2],
          version: "v2",
          key: "article:2",
        },
      ],
    });
  });

  it("search 分页仅在非空 warnings 时返回字符串数组，空或无警告保持原样", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;
    const pagination = { search_id: "srch_warn", page: 1, page_size: 2, total: 2, total_pages: 1 };
    const warnings = [
      "本次结果不完整（部分源失败或未完成）。",
      "已执行 site: 主机名约束（example.com）。",
    ];

    search.mockResolvedValueOnce({
      ok: true,
      text: "",
      pagination,
      partial: true,
      warnings,
      results: [],
    });
    const withWarnings = await bridge("search", { query: "警告" }, signal);
    expect(withWarnings).toEqual({ ...pagination, partial: true, warnings, results: [] });

    search.mockResolvedValueOnce({
      ok: true,
      text: "",
      pagination,
      partial: false,
      warnings: [],
      results: [],
    });
    const emptyWarnings = await bridge("search", { query: "空警告" }, signal);
    expect(emptyWarnings).toEqual({ ...pagination, partial: false, results: [] });
    expect(emptyWarnings).not.toHaveProperty("warnings");

    search.mockResolvedValueOnce({ ok: true, text: "", pagination, results: [] });
    const noWarnings = await bridge("search", { query: "无警告" }, signal);
    expect(noWarnings).toEqual({ ...pagination, results: [] });
    expect(noWarnings).not.toHaveProperty("warnings");
  });

  it("search 显式 page 拒绝非法值和其它搜索参数且不调用后端", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;
    const bad = [
      { query: "srch_abc", page: 0 },
      { query: "srch_abc", page: -1 },
      { query: "srch_abc", page: 1.5 },
      { query: "srch_abc", page: "2" },
      { query: "srch_abc", page: true },
      { query: "srch_abc", page: 2, limit: 5 },
      { query: "srch_abc", page: 2, engines: ["local_sx"] },
      { query: "srch_abc", page: 2, categories: ["general"] },
      { query: "srch_abc", page: 2, language: "zh-CN" },
      { query: "srch_abc", page: 2, safesearch: "1" },
      { query: "srch_abc", page: 2, min_score: 0.5 },
      { query: "srch_abc", page: 2, recall_limit: 5 },
      { query: "srch_abc", page: 2, fanout: 2 },
      { query: "srch_abc", page: 2, match: "fuzzy" },
      { query: "srch_abc", page: 2, variants: ["q"] },
      { query: "srch_abc", page: 2, scope: { ref: "web@https://example.com/" } },
    ];
    for (const params of bad) {
      await expect(bridge("search", params, signal)).rejects.toMatchObject({
        code: INVALID_PARAMS_CODE,
      });
    }
    expect(search).not.toHaveBeenCalled();
  });

  it("search 失败时抛出后端稳定错误码", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;
    search.mockResolvedValue({
      ok: false,
      code: "SEARCH_AUTH_REQUIRED",
      text: "[SEARCH_AUTH_REQUIRED] 需要登录",
    });

    await expect(bridge("search", { query: "失败" }, signal)).rejects.toMatchObject({
      code: "SEARCH_AUTH_REQUIRED",
    });
  });

  it("fetch 转发 URL 与取消信号并返回对象", async () => {
    const { bridge, fetch } = createBridge();
    const signal = new AbortController().signal;
    const outcome: FetchOutcome = { ok: true, text: "正文" };
    fetch.mockResolvedValue(outcome);

    const result = await bridge("fetch", { url: "https://example.com/a" }, signal);

    expect(fetch).toHaveBeenCalledWith({ url: "https://example.com/a", signal });
    expect(result).toEqual(outcome);
  });

  it("fetch 转发 offset / max_chars / render 并保留续读结果字段", async () => {
    const { bridge, fetch } = createBridge();
    const signal = new AbortController().signal;
    const outcome = {
      ok: true,
      text: "第二段",
      source: "builtin:web",
      url: "https://example.com/a",
      offset: 650,
      next_offset: 1300,
      truncated: true,
    };
    fetch.mockResolvedValue(outcome as FetchOutcome & Record<string, unknown>);

    const result = await bridge(
      "fetch",
      { url: "https://example.com/a", offset: 650, max_chars: 650, render: "never" },
      signal,
    );

    expect(fetch).toHaveBeenCalledWith({
      url: "https://example.com/a",
      offset: 650,
      maxChars: 650,
      render: "never",
      signal,
    });
    expect(result).toEqual(outcome);
  });

  it("fetch 拒绝非法 offset / max_chars / render 且不调用后端", async () => {
    const { bridge, fetch } = createBridge();
    const signal = new AbortController().signal;
    const url = "https://example.org/";
    const invalid = [
      { offset: -1 },
      { offset: 1.5 },
      { offset: Number.MAX_SAFE_INTEGER + 1 },
      { offset: "1" },
      { offset: null },
      { offset: true },
      { max_chars: 0 },
      { max_chars: -1 },
      { max_chars: 200001 },
      { max_chars: 1.5 },
      { max_chars: "10" },
      { max_chars: null },
      { max_chars: true },
      { render: "sometimes" },
      { render: "AUTO" },
      { render: "" },
      { render: null },
      { render: true },
      { render: 1 },
    ];
    for (const params of invalid) {
      await expect(bridge("fetch", { url, ...params }, signal)).rejects.toMatchObject({
        code: "PYTHON_BRIDGE_INVALID_PARAMS",
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fetch 只接受非空的来源 ID，拒绝未投影的记录与多余字段", async () => {
    const { bridge, fetch } = createBridge();
    const signal = new AbortController().signal;
    const url = "https://example.org/";
    for (const params of [{ source: null }, { source: " " }, { source: { sourceId: "x" } }, { extra: 1 }]) {
      await expect(bridge("fetch", { url, ...params }, signal)).rejects.toMatchObject({
        code: "PYTHON_BRIDGE_INVALID_PARAMS",
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fetch 失败时抛出后端稳定错误码", async () => {
    const { bridge, fetch } = createBridge();
    const signal = new AbortController().signal;
    fetch.mockResolvedValue({
      ok: false,
      code: "FETCH_BLOCKED",
      text: "[FETCH_BLOCKED] 目标被阻止",
    });

    await expect(bridge("fetch", { url: "https://example.com/a" }, signal)).rejects.toMatchObject({
      code: "FETCH_BLOCKED",
    });
  });

  it("resolve 转发 ref、可选 version 与取消信号并返回对象", async () => {
    const { bridge, resolve } = createBridge();
    const signal = new AbortController().signal;
    const outcome: FetchResolveOutcome = {
      ok: true,
      ref: "web@https://example.com/article",
      type: "web.page",
      data: { title: "标题" },
      version: "v2",
      text: "正文",
    };
    resolve.mockResolvedValue(outcome);

    const withoutVersion = await bridge(
      "resolve",
      { ref: "web@https://example.com/article" },
      signal,
    );
    const withVersion = await bridge(
      "resolve",
      { ref: "web@https://example.com/article", version: "v2" },
      signal,
    );

    expect(resolve).toHaveBeenNthCalledWith(1, "web@https://example.com/article", { signal });
    expect(resolve).toHaveBeenNthCalledWith(2, "web@https://example.com/article", {
      version: "v2",
      signal,
    });
    expect(withoutVersion).toEqual(outcome);
    expect(withVersion).toEqual(outcome);
  });

  it("resolve 转发 web@ 的 offset / max_chars 并透传来源与续读字段", async () => {
    const { bridge, resolve } = createBridge();
    const signal = new AbortController().signal;
    const outcome = {
      ok: true,
      ref: "web@https://example.com/article",
      type: "web.page",
      version: "v2",
      source: "builtin:web",
      url: "https://example.com/article",
      offset: 650,
      next_offset: 1300,
      truncated: true,
      data: { title: "标题" },
      text: "第二段正文",
    };
    resolve.mockResolvedValue(outcome as FetchResolveOutcome);

    const result = await bridge(
      "resolve",
      {
        ref: "web@https://example.com/article",
        version: "v2",
        offset: 650,
        max_chars: 650,
      },
      signal,
    );

    expect(resolve).toHaveBeenCalledWith("web@https://example.com/article", {
      version: "v2",
      offset: 650,
      maxChars: 650,
      signal,
    });
    expect(result).toEqual(outcome);
    expect((result as { data?: Record<string, unknown> }).data?.text).toBeUndefined();
  });

  it("resolve 拒绝非法续读参数与 source 覆盖，search scope 不接受续读字段", async () => {
    const { bridge, resolve, search } = createBridge();
    const signal = new AbortController().signal;
    const ref = "web@https://example.com/article";
    const invalid = [
      { ref, offset: -1 },
      { ref, offset: 1.5 },
      { ref, offset: "1" },
      { ref, max_chars: 0 },
      { ref, max_chars: 200001 },
      { ref, max_chars: null },
      { ref, source: "builtin:web" },
      { ref, render: "never" },
      { ref: "book@123", offset: 0 },
      { ref: "book@123", max_chars: 10 },
      { query: "q", scope: { ref, offset: 0 } },
    ];
    for (const params of invalid) {
      const method = "query" in params ? "search" : "resolve";
      await expect(bridge(method, params, signal)).rejects.toMatchObject({
        code: INVALID_PARAMS_CODE,
      });
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it("resolve 失败时抛出后端稳定错误码", async () => {
    const { bridge, resolve } = createBridge();
    const signal = new AbortController().signal;
    resolve.mockResolvedValue({
      ok: false,
      ref: "web@https://example.com/missing",
      code: "OBJECT_NOT_FOUND",
      text: "[OBJECT_NOT_FOUND] 对象不存在",
    });

    await expect(
      bridge("resolve", { ref: "web@https://example.com/missing" }, signal),
    ).rejects.toMatchObject({ code: "OBJECT_NOT_FOUND" });
  });

  it("discover 转发允许的参数并返回分页结果对象", async () => {
    const { bridge, discover } = createBridge();
    const signal = new AbortController().signal;
    const results: CapabilitySearchResult["results"] = [
      {
        tool: "search",
        sourceId: "local_sx",
        displayName: "本地搜索",
        available: true,
        capability: { category: "general", requiresQuery: true },
      },
    ];
    discover.mockResolvedValue({ page: 1, page_size: 5, total: 3, total_pages: 1, results });

    const result = await bridge(
      "discover",
      { query: "热榜", tool: "search", match: "exact", limit: 5 },
      signal,
    );

    expect(discover).toHaveBeenCalledWith({
      query: "热榜",
      tool: "search",
      match: "exact",
      limit: 5,
    });
    expect(result).toEqual({ page: 1, page_size: 5, total: 3, total_pages: 1, results });
  });

  it("publish 转发路径与取消信号并返回结果", async () => {
    const { bridge, publish } = createBridge();
    const signal = new AbortController().signal;
    const published = { url: "https://img.example/uploaded.png" };
    publish.mockResolvedValue(published);

    const result = await bridge("publish", { path: "/tmp/image.png" }, signal);

    expect(publish).toHaveBeenCalledWith("/tmp/image.png", signal);
    expect(result).toEqual(published);
  });

  it("拒绝未知方法调用且不触碰任何后端", async () => {
    const { bridge, search, fetch } = createBridge();
    const signal = new AbortController().signal;

    await expect(bridge("unknown", {}, signal)).rejects.toMatchObject({
      code: UNKNOWN_METHOD_CODE,
    });
    expect(search).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("拒绝非法参数 imagePath 且不触碰搜索后端", async () => {
    const { bridge, search } = createBridge();
    const signal = new AbortController().signal;

    await expect(
      bridge("search", { query: "查询", imagePath: "/etc/passwd" }, signal),
    ).rejects.toMatchObject({ code: INVALID_PARAMS_CODE });
    expect(search).not.toHaveBeenCalled();
  });

  it("已取消信号立即拒绝并抛出稳定码，不触碰后端", async () => {
    const controller = new AbortController();
    controller.abort();
    const { bridge, search, fetch, resolve, publish } = createBridge();

    await expect(
      bridge("search", { query: "查询" }, controller.signal),
    ).rejects.toMatchObject({ code: ABORTED_CODE });
    await expect(
      bridge("fetch", { url: "https://example.com/a" }, controller.signal),
    ).rejects.toMatchObject({ code: ABORTED_CODE });
    await expect(
      bridge("resolve", { ref: "web@https://example.com/a" }, controller.signal),
    ).rejects.toMatchObject({ code: ABORTED_CODE });
    await expect(
      bridge("publish", { path: "/tmp/image.png" }, controller.signal),
    ).rejects.toMatchObject({ code: ABORTED_CODE });
    expect(search).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});
