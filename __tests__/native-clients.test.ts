import { afterEach, describe, expect, it, vi } from "vitest";
import {
  nativeSearch,
  type NativeSearchError,
  type NativeSearchOptions,
  type NativeSearchSource,
} from "../src/engines/native-clients.js";
import type { GatewaySearchResult } from "../src/engines/provider.js";
import {
  delayWithSignal,
  hangUntilAbort,
  makeFetchStub,
  responseWithStream,
  type FetchCall,
} from "./helpers/network.js";

function installFetchStub(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const stub = makeFetchStub(handler);
  vi.stubGlobal("fetch", stub.fetch);
  return stub;
}

function headersOf(call: FetchCall): Record<string, string> {
  const headers: Record<string, string> = {};
  const raw = (call.init.headers ?? {}) as Record<string, string>;
  for (const [key, value] of Object.entries(raw)) headers[key.toLowerCase()] = String(value);
  return headers;
}

function bodyOf(call: FetchCall): Record<string, unknown> {
  return call.init.body ? (JSON.parse(String(call.init.body)) as Record<string, unknown>) : {};
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function options(overrides: Partial<NativeSearchOptions> = {}): NativeSearchOptions {
  const controller = new AbortController();
  return {
    category: "general",
    limit: 5,
    apiKey: "test-secret-key",
    signal: controller.signal,
    ...overrides,
  };
}

function expectFailure(result: GatewaySearchResult): NativeSearchError {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("期望失败结果");
  return result.error as NativeSearchError;
}

function expectSuccess(result: GatewaySearchResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`期望成功结果，实际：${result.error.message}`);
  return result;
}

function authHeader(call: FetchCall): string | undefined {
  return headersOf(call).authorization;
}

type SearchSuccess = Extract<GatewaySearchResult, { ok: true }>;

function displayItem(res: SearchSuccess, index: number) {
  return res.display?.items?.[index];
}

function expectExaParsedResults(res: SearchSuccess): void {
  expect(res.results).toHaveLength(2);
  expect(res.results[0]).toMatchObject({
    ref: "web@https://a.example/one",
    text: "One 片段一 片段二",
  });
  expect(res.results[1]).toMatchObject({
    ref: "web@https://b.example/two",
    text: "b.example 仅摘要",
  });
}

function expectExaDisplayItems(res: SearchSuccess): void {
  expect(displayItem(res, 0)).toMatchObject({
    title: "One",
    engines: ["exa"],
    publishedDate: "2026-01-02T03:04:05.000Z",
  });
  expect(displayItem(res, 0)?.content).toContain("片段一");
  expect(displayItem(res, 0)?.content).toContain("片段二");
  expect(displayItem(res, 0)).not.toHaveProperty("url");
  expect(displayItem(res, 1)).toMatchObject({
    title: "b.example",
    content: "仅摘要",
    engines: ["exa"],
  });
}

function expectTavilyParsedResults(res: SearchSuccess): void {
  expect(res.results).toHaveLength(2);
  expect(res.results[0]).toMatchObject({
    ref: "web@https://t.example/1",
    text: "T1 content 1",
    score: 0.81,
  });
  expect(res.results[1]).toMatchObject({
    ref: "web@https://t.example/2",
    text: "t.example raw fallback",
  });
  expect(res.results[1]).not.toHaveProperty("score");
  expect(displayItem(res, 0)).toMatchObject({
    title: "T1",
    content: "content 1",
    engines: ["tavily"],
    publishedDate: "Tue, 11 Mar 2025 17:00:00 GMT",
  });
  expect(displayItem(res, 0)).not.toHaveProperty("url");
  expect(displayItem(res, 1)).toMatchObject({
    title: "t.example",
    content: "raw fallback",
    engines: ["tavily"],
  });
}

function expectFirecrawlWebResults(res: SearchSuccess): void {
  expect(res.results).toHaveLength(2);
  expect(res.results[0]).toMatchObject({
    ref: "web@https://w.example/1",
    text: "Web 1 web desc",
  });
  expect(res.results[1]).toMatchObject({
    ref: "web@https://w.example/2",
    text: "w.example # fallback markdown",
  });
  expect(displayItem(res, 0)).toMatchObject({
    title: "Web 1",
    content: "web desc",
    engines: ["firecrawl"],
  });
  expect(displayItem(res, 1)).toMatchObject({
    title: "w.example",
    content: "# fallback markdown",
  });
}

function expectFirecrawlNewsResults(res: SearchSuccess): void {
  expect(res.results[0]).toMatchObject({
    ref: "web@https://n.example/1",
    text: "News 1 news snippet",
  });
  expect(displayItem(res, 0)).toMatchObject({
    title: "News 1",
    content: "news snippet",
    publishedDate: "3 months ago",
    engines: ["firecrawl"],
  });
  expect(displayItem(res, 0)).not.toHaveProperty("url");
}

function expectZhihuParsedResults(res: SearchSuccess): void {
  expect(res.results).toHaveLength(2);
  expect(res.results[0]).toMatchObject({
    ref: "web@https://www.zhihu.com/question/1/answer/2?x=1",
    text: "标题 & 说明 正文 内容",
  });
  expect(res.results[1].ref).toBe("web@https://www.zhihu.com/question/3");
  expect(displayItem(res, 0)).toMatchObject({
    title: "标题 & 说明",
    content: "正文 内容",
    engines: ["zhihu"],
    publishedDate: "2026-01-02T03:04:05.000Z",
  });
  expect(displayItem(res, 0)).not.toHaveProperty("url");
  expect(displayItem(res, 1)?.title).toBe("https://www.zhihu.com/question/3");
  expect(displayItem(res, 1)?.content).toHaveLength(501);
  expect(displayItem(res, 1)?.content?.endsWith("…")).toBe(true);
  expect(displayItem(res, 1)).not.toHaveProperty("publishedDate");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Exa 官方协议契约", () => {
  it("general 请求：POST /search、x-api-key、official body 与 limit 上限", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ results: [] }));
    const res = await nativeSearch("exa", "hello world", options({ limit: 150 }));
    expectSuccess(res);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.init.method).toBe("POST");
    expect(call.url).toBe("https://api.exa.ai/search");
    expect(call.init.redirect).toBe("error");
    expect(headersOf(call)["x-api-key"]).toBe("test-secret-key");
    expect(headersOf(call)["content-type"]).toBe("application/json");
    expect(bodyOf(call)).toMatchObject({
      query: "hello world",
      type: "auto",
      numResults: 100,
      contents: { highlights: true },
    });
    expect(bodyOf(call)).not.toHaveProperty("category");
  });

  it("news 使用 category=news，finance 使用官方 category=financial report", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ results: [] }));
    await nativeSearch("exa", "election", options({ category: "news", limit: 3 }));
    await nativeSearch("exa", "NVDA earnings", options({ category: "finance", limit: 4 }));

    expect(bodyOf(calls[0])).toMatchObject({ category: "news", numResults: 3 });
    expect(bodyOf(calls[1])).toMatchObject({ category: "financial report", numResults: 4 });
    expect(bodyOf(calls[0])?.query).toBe("election");
    expect(bodyOf(calls[1])?.query).toBe("NVDA earnings");
  });

  it("safeSearch 映射官方 moderation，未知类别不发起请求", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ results: [] }));
    await nativeSearch("exa", "q", options({ safeSearch: "2" }));
    expect(bodyOf(calls[0])).toMatchObject({ moderation: true });

    const res = await nativeSearch("exa", "q", options({ category: "images" }));
    expect(expectFailure(res).kind).toBe("invalid");
    expect(calls).toHaveLength(1);
  });

  it("解析 results：highlights/summary/text 回退、标题回退、跳过无 URL 项并截断", async () => {
    installFetchStub(() =>
      jsonResponse({
        results: [
          {
            url: "https://a.example/one",
            title: "One",
            publishedDate: "2026-01-02T03:04:05.000Z",
            highlights: ["片段一", "片段二"],
            summary: "摘要",
            text: "全文",
          },
          {
            url: "https://b.example/two",
            summary: "仅摘要",
            publishedDate: "2026-01-03T00:00:00.000Z",
          },
          { url: "https://c.example/three", text: "仅正文" },
          { url: "", title: "无 URL" },
        ],
      }),
    );

    const res = expectSuccess(await nativeSearch("exa", "q", options({ category: "news", limit: 2 })));
    expectExaParsedResults(res);
    expectExaDisplayItems(res);
  });

  it("空 results 成功；非 JSON 与畸形结构为 invalid", async () => {
    installFetchStub(() => jsonResponse({ results: [] }));
    const empty = expectSuccess(await nativeSearch("exa", "q", options()));
    expect(empty.results).toEqual([]);
    expect(empty.display?.items).toEqual([]);

    installFetchStub(() => new Response("<html>not json</html>", { status: 200 }));
    expect(expectFailure(await nativeSearch("exa", "q", options())).kind).toBe("invalid");

    installFetchStub(() => jsonResponse({ results: "oops" }));
    expect(expectFailure(await nativeSearch("exa", "q", options())).kind).toBe("invalid");
  });
});

describe("Tavily 官方协议契约", () => {
  it("general/news/finance 使用官方 topic 与 max_results 上限", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ results: [] }));
    await nativeSearch("tavily", "hello", options({ category: "general", limit: 1 }));
    await nativeSearch("tavily", "latest", options({ category: "news", limit: 99 }));
    await nativeSearch("tavily", "stocks", options({ category: "finance", limit: 7 }));

    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url).toBe("https://api.tavily.com/search");
    expect(calls[0].init.redirect).toBe("error");
    expect(authHeader(calls[0])).toBe("Bearer test-secret-key");
    expect(headersOf(calls[0])["content-type"]).toBe("application/json");
    expect(bodyOf(calls[0])).toMatchObject({
      query: "hello",
      topic: "general",
      max_results: 1,
      search_depth: "basic",
    });
    expect(bodyOf(calls[1])).toMatchObject({ topic: "news", max_results: 20 });
    expect(bodyOf(calls[2])).toMatchObject({ topic: "finance", max_results: 7 });
    // 密钥只在 Authorization 头，不进入 body/URL。
    expect(JSON.stringify(bodyOf(calls[0]))).not.toContain("test-secret-key");
    expect(calls[0].url).not.toContain("test-secret-key");
  });

  it("language / safeSearch 映射官方参数，query 不做拼接", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ results: [] }));
    await nativeSearch(
      "tavily",
      "univers",
      options({ language: "zh-CN", safeSearch: "1" }),
    );
    expect(bodyOf(calls[0])).toMatchObject({
      query: "univers",
      language: "zh-CN",
      safe_search: true,
    });
    expect(String(bodyOf(calls[0])?.query)).not.toContain("新闻");

    await nativeSearch("tavily", "q", options({ safeSearch: "0" }));
    expect(bodyOf(calls[1])).toMatchObject({ safe_search: false });
    await nativeSearch("tavily", "q", options({ language: "all" }));
    expect(bodyOf(calls[2])).not.toHaveProperty("language");
  });

  it("解析 results：字段映射、score、published_date、空结果", async () => {
    installFetchStub(() =>
      jsonResponse({
        results: [
          {
            title: "T1",
            url: "https://t.example/1",
            content: "content 1",
            score: 0.81,
            published_date: "Tue, 11 Mar 2025 17:00:00 GMT",
            raw_content: "raw",
          },
          {
            url: "https://t.example/2",
            title: "",
            raw_content: "raw fallback",
          },
          { url: "" },
        ],
      }),
    );
    const res = expectSuccess(await nativeSearch("tavily", "q", options({ category: "news" })));
    expectTavilyParsedResults(res);

    installFetchStub(() => jsonResponse({ results: [] }));
    const empty = expectSuccess(await nativeSearch("tavily", "q", options()));
    expect(empty.results).toEqual([]);
    expect(empty.display?.items).toEqual([]);
  });

  it("错误体 detail.error 与校验错误 detail[] 可解析", async () => {
    installFetchStub(() => jsonResponse({ detail: { error: "Invalid topic" } }, 400));
    const first = expectFailure(await nativeSearch("tavily", "q", options()));
    expect(first).toMatchObject({ kind: "api", status: 400, retryable: false });
    expect(first.message).toContain("Invalid topic");

    installFetchStub(() =>
      jsonResponse({ detail: [{ loc: ["body", "query"], msg: "Input should be a valid string" }] }, 422),
    );
    const second = expectFailure(await nativeSearch("tavily", "q", options()));
    expect(second).toMatchObject({ kind: "api", status: 422, retryable: false });
    expect(second.message).toContain("Input should be a valid string");
  });
});

describe("Firecrawl 官方协议契约", () => {
  it("general 使用 sources=['web']，news 使用 sources=['news']，limit 上限 100", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ success: true, data: { web: [], news: [] } }));
    await nativeSearch("firecrawl", "hello", options({ category: "general", limit: 200 }));
    await nativeSearch("firecrawl", "breaking", options({ category: "news", limit: 4 }));

    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url).toBe("https://api.firecrawl.dev/v2/search");
    expect(calls[0].init.redirect).toBe("error");
    expect(authHeader(calls[0])).toBe("Bearer test-secret-key");
    expect(headersOf(calls[0])["content-type"]).toBe("application/json");
    expect(bodyOf(calls[0])).toMatchObject({
      query: "hello",
      limit: 100,
      sources: ["web"],
    });
    expect(bodyOf(calls[1])).toMatchObject({
      query: "breaking",
      limit: 4,
      sources: ["news"],
    });
  });

  it("finance 官方无原生能力：返回 invalid 且不发起请求", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ success: true, data: {} }));
    const res = await nativeSearch("firecrawl", "stocks", options({ category: "finance" }));
    expect(expectFailure(res).kind).toBe("invalid");
    expect(calls).toHaveLength(0);
  });

  it("safe 映射 safeSearch", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ success: true, data: { web: [] } }));
    await nativeSearch("firecrawl", "q", options({ safeSearch: "2" }));
    expect(bodyOf(calls[0])).toMatchObject({ safe: true });
    await nativeSearch("firecrawl", "q", options({ safeSearch: "0" }));
    expect(bodyOf(calls[1])).toMatchObject({ safe: false });
  });

  it("解析 data.web 与 data.news，保留日期等官方字段", async () => {
    installFetchStub(() =>
      jsonResponse({
        success: true,
        data: {
          web: [
            {
              title: "Web 1",
              url: "https://w.example/1",
              description: "web desc",
              position: 1,
            },
            {
              url: "https://w.example/2",
              markdown: "# fallback markdown",
            },
          ],
        },
      }),
    );
    const web = expectSuccess(await nativeSearch("firecrawl", "q", options({ category: "general" })));
    expectFirecrawlWebResults(web);

    installFetchStub(() =>
      jsonResponse({
        success: true,
        data: {
          news: [
            {
              title: "News 1",
              url: "https://n.example/1",
              snippet: "news snippet",
              date: "3 months ago",
              position: 1,
            },
          ],
        },
      }),
    );
    const news = expectSuccess(await nativeSearch("firecrawl", "q", options({ category: "news" })));
    expectFirecrawlNewsResults(news);
  });

  it("success=false 与 HTTP 错误、非 JSON 结构", async () => {
    installFetchStub(() =>
      jsonResponse({ success: false, code: "UNKNOWN_ERROR", error: "server exploded" }, 500),
    );
    const failed = expectFailure(await nativeSearch("firecrawl", "q", options()));
    expect(failed).toMatchObject({
      kind: "api",
      status: 500,
      upstreamCode: "UNKNOWN_ERROR",
      retryable: true,
    });
    expect(failed.message).toContain("server exploded");

    installFetchStub(() => jsonResponse({ success: false, code: "BAD_REQUEST", error: "bad query" }, 200));
    const bodyFailed = expectFailure(await nativeSearch("firecrawl", "q", options()));
    expect(bodyFailed).toMatchObject({ kind: "api", status: 200, upstreamCode: "BAD_REQUEST" });
    expect(bodyFailed.message).toContain("bad query");

    installFetchStub(() => jsonResponse({ success: true, data: "oops" }));
    expect(expectFailure(await nativeSearch("firecrawl", "q", options())).kind).toBe("invalid");

    installFetchStub(() => new Response("not json", { status: 200 }));
    expect(expectFailure(await nativeSearch("firecrawl", "q", options())).kind).toBe("invalid");
  });
});

describe("知乎站内与全网官方协议契约", () => {
  it("zhihu 站内：GET zhihu_search、Bearer + 秒级时间戳、Count 上限 10、无 SearchDB", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    const { calls } = installFetchStub(() => jsonResponse({ Code: 0, Data: { Items: [] } }));

    const res = await nativeSearch("zhihu", "RAG 评测", options({ limit: 50 }));
    expectSuccess(res);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.init.method).toBe("GET");
    expect(call.init.redirect).toBe("error");
    expect(authHeader(call)).toBe("Bearer test-secret-key");
    expect(headersOf(call)["x-request-timestamp"]).toBe("1767323045");
    expect(headersOf(call)["content-type"]).toBe("application/json");
    const url = new URL(call.url);
    expect(url.origin + url.pathname).toBe("https://developer.zhihu.com/api/v1/content/zhihu_search");
    expect(url.searchParams.get("Query")).toBe("RAG 评测");
    expect(url.searchParams.get("Count")).toBe("10");
    expect(url.searchParams.has("SearchDB")).toBe(false);
  });

  it("zhihu-web 全网：GET global_search、SearchDB=all、Count 上限 20", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ Code: 0, Data: { Items: [] } }));
    const res = await nativeSearch("zhihu-web", "人工智能", options({ limit: 99 }));
    expectSuccess(res);

    const url = new URL(calls[0].url);
    expect(calls[0].init.method).toBe("GET");
    expect(url.origin + url.pathname).toBe("https://developer.zhihu.com/api/v1/content/global_search");
    expect(url.searchParams.get("Query")).toBe("人工智能");
    expect(url.searchParams.get("Count")).toBe("20");
    expect(url.searchParams.get("SearchDB")).toBe("all");
  });

  it("知乎只支持 general；news/finance 不发起请求", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ Code: 0, Data: { Items: [] } }));
    for (const source of ["zhihu", "zhihu-web"] as const) {
      for (const category of ["news", "finance"]) {
        const res = await nativeSearch(source, "q", options({ category }));
        expect(expectFailure(res).kind).toBe("invalid");
      }
    }
    expect(calls).toHaveLength(0);
  });

  it("解析 Items：去 utm、HTML 转文本、EditTime ISO、500 字截断与空 URL 过滤", async () => {
    const longText = `<p>${"字".repeat(600)}</p>`;
    installFetchStub(() =>
      jsonResponse({
        Code: 0,
        Data: {
          Items: [
            {
              Url: "https://www.zhihu.com/question/1/answer/2?utm_medium=openapi_platform&utm_source=hash&x=1",
              Title: "<b>标题</b> &amp; 说明",
              ContentText: "<p>正文 <em>内容</em></p>",
              EditTime: 1767323045,
            },
            {
              Url: "https://www.zhihu.com/question/3",
              Title: "",
              ContentText: longText,
              EditTime: "not-a-time",
            },
            { Url: "", Title: "无链接" },
          ],
        },
      }),
    );
    const res = expectSuccess(await nativeSearch("zhihu", "q", options()));
    expectZhihuParsedResults(res);

    installFetchStub(() => jsonResponse({ Code: 0, Data: { Items: [] } }));
    expect(expectSuccess(await nativeSearch("zhihu-web", "q", options())).results).toEqual([]);
  });

  it("知乎业务错误码：20001 auth、30001 限流、30002 额度耗尽、10001 参数错误", async () => {
    installFetchStub(() => jsonResponse({ Code: 20001, Message: "Authentication failed" }, 200));
    expect(expectFailure(await nativeSearch("zhihu", "q", options()))).toMatchObject({
      kind: "auth",
      status: 200,
      upstreamCode: "20001",
      retryable: false,
    });

    installFetchStub(() => jsonResponse({ Code: 30001, Message: "too many requests" }, 200));
    expect(expectFailure(await nativeSearch("zhihu", "q", options()))).toMatchObject({
      kind: "api",
      upstreamCode: "30001",
      retryable: true,
    });

    installFetchStub(() => jsonResponse({ Code: 30002, Message: "quota exhausted" }, 200));
    expect(expectFailure(await nativeSearch("zhihu", "q", options()))).toMatchObject({
      kind: "api",
      upstreamCode: "30002",
      quotaExhausted: true,
      retryable: false,
    });

    installFetchStub(() => jsonResponse({ Code: 10001, Message: "bad params" }, 200));
    expect(expectFailure(await nativeSearch("zhihu", "q", options()))).toMatchObject({
      kind: "invalid",
      upstreamCode: "10001",
      retryable: false,
    });
  });

  it("知乎未知异常 Code 不被对象原型属性误判", async () => {
    for (const code of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      installFetchStub(() => jsonResponse({ Code: code, Message: "unexpected code" }, 200));
      const bodyFailure = expectFailure(await nativeSearch("zhihu", "q", options()));
      expect(bodyFailure).toMatchObject({
        kind: "api",
        status: 200,
        upstreamCode: code,
        retryable: false,
      });
      expect(bodyFailure.message).toContain(`返回错误（Code ${code}）`);

      installFetchStub(() => jsonResponse({ Code: code }, 400));
      const httpFailure = expectFailure(await nativeSearch("zhihu", "q", options()));
      expect(httpFailure).toMatchObject({
        kind: "api",
        status: 400,
        upstreamCode: code,
        retryable: false,
      });
      expect(httpFailure.message).toContain(`返回错误（Code ${code}）`);
    }
  });
});

describe("通用错误、限流、超时、取消与安全脱敏", () => {
  it("缺少 apiKey → auth；空 query / 非法 limit → invalid，均不发请求", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ results: [] }));
    expect(expectFailure(await nativeSearch("exa", "q", options({ apiKey: "   " }))).kind).toBe("auth");
    expect(expectFailure(await nativeSearch("exa", "  ", options())).kind).toBe("invalid");
    expect(expectFailure(await nativeSearch("exa", "q", options({ limit: 0 }))).kind).toBe("invalid");
    expect(expectFailure(await nativeSearch("exa", "q", options({ limit: Number.NaN }))).kind).toBe("invalid");
    expect(calls).toHaveLength(0);
  });

  it("不读取环境变量中的密钥", async () => {
    const { calls } = installFetchStub(() => jsonResponse({ results: [] }));
    const old = process.env.EXA_API_KEY;
    process.env.EXA_API_KEY = "env-secret-should-not-be-used";
    try {
      const res = await nativeSearch("exa", "q", options({ apiKey: "" }));
      expect(expectFailure(res).kind).toBe("auth");
      expect(calls).toHaveLength(0);
    } finally {
      if (old === undefined) delete process.env.EXA_API_KEY;
      else process.env.EXA_API_KEY = old;
    }
  });

  it("HTTP 401/403 → auth，status/retryable 字段兼容", async () => {
    for (const status of [401, 403]) {
      installFetchStub(() => jsonResponse({ error: "denied", tag: "INVALID_API_KEY" }, status));
      const err = expectFailure(await nativeSearch("exa", "q", options()));
      expect(err).toMatchObject({
        kind: "auth",
        category: status === 401 ? "authentication" : "permission_denied",
        status,
        retryable: false,
        upstreamCode: "INVALID_API_KEY",
        source: "exa",
      });
    }
  });

  it("429 → api 限流，解析 Retry-After 秒数且不推断 quotaExhausted", async () => {
    installFetchStub(() =>
      jsonResponse({ error: "rate limited", tag: "RATE_LIMIT_EXCEEDED" }, 429, {
        "Retry-After": "5",
      }),
    );
    const err = expectFailure(await nativeSearch("exa", "q", options()));
    expect(err).toMatchObject({
      kind: "api",
      category: "rate_limited",
      status: 429,
      retryAfterMs: 5000,
      retryable: true,
    });
    expect(err.quotaExhausted).not.toBe(true);
    expect(err.message).toContain("限流");

    installFetchStub(() =>
      jsonResponse({ detail: { error: "Your request has been blocked due to excessive requests." } }, 429, {
        "Retry-After": "2",
      }),
    );
    const tavily = expectFailure(await nativeSearch("tavily", "q", options()));
    expect(tavily).toMatchObject({
      kind: "api",
      category: "rate_limited",
      status: 429,
      retryAfterMs: 2000,
      retryable: true,
    });
    expect(tavily.quotaExhausted).not.toBe(true);

    installFetchStub(() =>
      jsonResponse({ success: false, code: "RATE_LIMITED", error: "too many requests" }, 429, {
        "Retry-After": "7",
      }),
    );
    const firecrawl = expectFailure(await nativeSearch("firecrawl", "q", options()));
    expect(firecrawl).toMatchObject({
      kind: "api",
      category: "rate_limited",
      status: 429,
      retryAfterMs: 7000,
      retryable: true,
      upstreamCode: "RATE_LIMITED",
    });
    expect(firecrawl.quotaExhausted).not.toBe(true);
  });

  it("Retry-After 支持 HTTP-date", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    const retryAt = new Date(Date.now() + 3000).toUTCString();
    installFetchStub(() => jsonResponse({ error: "slow down" }, 429, { "Retry-After": retryAt }));
    const err = expectFailure(await nativeSearch("exa", "q", options()));
    expect(err.retryAfterMs).toBe(3000);
  });

  it("明确额度/支付耗尽 → quotaExhausted（Exa 明确 tag / Tavily 432 / Firecrawl 真实错误码）", async () => {
    for (const tag of ["NO_MORE_CREDITS", "API_KEY_BUDGET_EXCEEDED", "TEAM_BUDGET_EXCEEDED"]) {
      installFetchStub(() => jsonResponse({ error: "budget exceeded", tag }, 402));
      expect(expectFailure(await nativeSearch("exa", "q", options()))).toMatchObject({
        kind: "api",
        category: "quota_exhausted",
        status: 402,
        upstreamCode: tag,
        quotaExhausted: true,
        retryable: false,
      });
    }

    installFetchStub(() => jsonResponse({ detail: { error: "plan usage limit exceeded" } }, 432));
    expect(expectFailure(await nativeSearch("tavily", "q", options()))).toMatchObject({
      kind: "api",
      category: "quota_exhausted",
      status: 432,
      quotaExhausted: true,
      retryable: false,
    });

    installFetchStub(() =>
      jsonResponse({ success: false, code: "insufficient_credits", error: "Insufficient credits" }, 402),
    );
    expect(expectFailure(await nativeSearch("firecrawl", "q", options()))).toMatchObject({
      kind: "api",
      category: "quota_exhausted",
      status: 402,
      upstreamCode: "insufficient_credits",
      quotaExhausted: true,
      retryable: false,
    });
  });

  it("无关支付/策略失败错误码不判为 quotaExhausted", async () => {
    for (const [status, tag] of [
      [402, "X402_PAYMENT_REQUIRED"],
      [402, "X402_VERIFICATION_FAILED"],
      [402, "MPP_VERIFICATION_FAILED"],
      [403, "PROHIBITED_CONTENT"],
      [403, "TEAM_BLOCKED"],
      [403, "FEATURE_DISABLED"],
    ] as const) {
      installFetchStub(() => jsonResponse({ error: "rejected", tag }, status));
      const err = expectFailure(await nativeSearch("exa", "q", options()));
      expect(err.status).toBe(status);
      expect(err.upstreamCode).toBe(tag);
      expect(err.category).not.toBe("quota_exhausted");
      expect(err.quotaExhausted).not.toBe(true);
    }

    for (const [status, code] of [
      [402, "billing_unavailable"],
      [403, "paid_plan_required"],
      [403, "PROHIBITED_CONTENT"],
      [400, "payment_policy_denied"],
    ] as const) {
      installFetchStub(() => jsonResponse({ success: false, code, error: "rejected" }, status));
      const err = expectFailure(await nativeSearch("firecrawl", "q", options()));
      expect(err.status).toBe(status);
      expect(err.upstreamCode).toBe(code);
      expect(err.category).not.toBe("quota_exhausted");
      expect(err.quotaExhausted).not.toBe(true);
    }
  });

  it("402 无明确协议额度证据：仅有响应关键词时不推断 quotaExhausted", async () => {
    const cases: Array<{ source: NativeSearchSource; body: unknown; upstreamCode?: string }> = [
      { source: "exa", body: { error: "quota exhausted: insufficient credits" } },
      { source: "tavily", body: { detail: { error: "quota exhausted: No more credits" } } },
      {
        source: "firecrawl",
        body: { success: false, code: "BAD_REQUEST", error: "quota exhausted: no credits" },
        upstreamCode: "BAD_REQUEST",
      },
      { source: "zhihu", body: { Message: "quota exhausted: No more credits" } },
    ];
    for (const item of cases) {
      installFetchStub(() => jsonResponse(item.body, 402));
      const err = expectFailure(await nativeSearch(item.source, "q", options()));
      expect(err).toMatchObject({
        kind: "api",
        category: "unknown",
        status: 402,
        retryable: false,
        source: item.source,
      });
      expect(err.quotaExhausted).not.toBe(true);
      expect(err.message).toContain("quota exhausted");
      if (item.upstreamCode !== undefined) expect(err.upstreamCode).toBe(item.upstreamCode);
    }
  });

  it("超时：虚拟时钟推进到边界前挂起，到点返回 timeout 且释放计时器", async () => {
    vi.useFakeTimers();
    const { calls } = installFetchStub((_url, init) => hangUntilAbort(init.signal));
    const pending = nativeSearch("exa", "q", options({ timeoutMs: 100 }));
    expect(calls).toHaveLength(1);

    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const err = expectFailure(await pending);
    expect(err).toMatchObject({ kind: "timeout", category: "timeout", retryable: true });
    expect(err.message).toContain("超时");
    expect(calls).toHaveLength(1);
    expect(calls[0].init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("调用方取消：虚拟时钟下立即返回取消，已取消信号不再发请求且清理计时器", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { calls } = installFetchStub((_url, init) =>
      delayWithSignal(10_000, () => jsonResponse({ results: [] }), init.signal),
    );
    const pending = nativeSearch(
      "tavily",
      "q",
      options({ signal: controller.signal, timeoutMs: 5000 }),
    );
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5);
    controller.abort();

    const err = expectFailure(await pending);
    expect(err).toMatchObject({
      kind: "timeout",
      category: "cancelled",
      retryable: false,
      source: "tavily",
    });
    expect(err.status).toBeUndefined();
    expect(err.quotaExhausted).not.toBe(true);
    expect(err.message).toContain("取消");
    expect(calls[0].init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // 已取消的信号不应再发起新请求。
    const aborted = new AbortController();
    aborted.abort();
    const before = calls.length;
    const err2 = expectFailure(
      await nativeSearch("tavily", "q2", options({ signal: aborted.signal })),
    );
    expect(err2).toMatchObject({
      kind: "timeout",
      category: "cancelled",
      retryable: false,
      source: "tavily",
    });
    expect(calls).toHaveLength(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("头后取消正文读取 → cancelled；响应体断流 → 可重试 network 而非 protocol_error", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { calls } = installFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        headers: { "Content-Type": "application/json" },
        chunks: [{ text: '{"results":[' }],
        hang: true,
      }),
    );
    const pending = nativeSearch(
      "exa",
      "q",
      options({ signal: controller.signal, timeoutMs: 5000 }),
    );
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    const cancelled = expectFailure(await pending);
    expect(cancelled).toMatchObject({
      kind: "timeout",
      category: "cancelled",
      retryable: false,
      source: "exa",
    });
    expect(cancelled.status).toBeUndefined();
    expect(cancelled.quotaExhausted).not.toBe(true);
    expect(calls[0].init.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const streamStub = installFetchStub(() =>
      responseWithStream(null, {
        status: 200,
        headers: { "Content-Type": "application/json" },
        chunks: [{ text: '{"results":[' }],
        error: { delayMs: 1, error: new TypeError("terminated") },
      }),
    );
    const streaming = nativeSearch("tavily", "q", options({ timeoutMs: 5000 }));
    await vi.advanceTimersByTimeAsync(1);
    const broken = expectFailure(await streaming);
    expect(broken).toMatchObject({
      kind: "network",
      category: "network",
      retryable: true,
      source: "tavily",
    });
    expect(broken.status).toBeUndefined();
    expect(broken.message).toContain("terminated");
    expect(broken.quotaExhausted).not.toBe(true);
    expect(streamStub.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("非 JSON 的 401 仍为 auth，200 为 protocol_error；网络异常保留 network 事实", async () => {
    installFetchStub(() => {
      throw new TypeError("fetch failed: ECONNRESET");
    });
    const network = expectFailure(await nativeSearch("exa", "q", options()));
    expect(network).toMatchObject({
      kind: "network",
      category: "network",
      retryable: true,
      source: "exa",
    });
    expect(network.status).toBeUndefined();
    expect(network.message).toContain("ECONNRESET");

    const sources: NativeSearchSource[] = ["exa", "tavily", "firecrawl", "zhihu", "zhihu-web"];
    for (const source of sources) {
      installFetchStub(() => new Response("Unauthorized: quota exhausted", {
        status: 401,
        headers: { "Content-Type": "text/plain" },
      }));
      const unauthorized = expectFailure(await nativeSearch(source, "q", options()));
      expect(unauthorized).toMatchObject({
        kind: "auth",
        category: "authentication",
        status: 401,
        retryable: false,
        source,
      });
      expect(unauthorized.quotaExhausted).not.toBe(true);
      expect(unauthorized.upstreamCode).toBeUndefined();
      expect(unauthorized.message).toContain("Unauthorized");

      installFetchStub(() => new Response("<html>not json</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }));
      const malformed = expectFailure(await nativeSearch(source, "q", options()));
      expect(malformed).toMatchObject({
        kind: "invalid",
        category: "protocol_error",
        status: 200,
        retryable: false,
        source,
      });
      expect(malformed.quotaExhausted).not.toBe(true);
      expect(malformed.message).toContain("非 JSON");
    }
  });

  it("安全脱敏：上游错误体或网络异常中回显的密钥不会泄露", async () => {
    const secret = "tvly-super-secret-key-123";
    installFetchStub(() =>
      jsonResponse(
        {
          detail: {
            error: `invalid token Bearer ${secret} authorization failed`,
          },
        },
        401,
      ),
    );
    const res = await nativeSearch("tavily", "q", options({ apiKey: secret }));
    const err = expectFailure(res);
    expect(err.kind).toBe("auth");
    expect(JSON.stringify(res)).not.toContain(secret);
    expect(err.message).toContain("[REDACTED]");

    installFetchStub(() => {
      throw new Error(`network with key ${secret}`);
    });
    const netRes = await nativeSearch("exa", "q", options({ apiKey: secret }));
    const netErr = expectFailure(netRes);
    expect(netErr.kind).toBe("network");
    expect(JSON.stringify(netRes)).not.toContain(secret);
  });

  it("成功结果带非负 latencyMs；知乎 HTTP 429 仍解析 Retry-After", async () => {
    installFetchStub(() => jsonResponse({ results: [] }));
    const ok = expectSuccess(await nativeSearch("exa", "q", options()));
    expect(ok.latencyMs).toBeGreaterThanOrEqual(0);
    expect(typeof ok.latencyMs).toBe("number");

    installFetchStub(() => jsonResponse({ Code: 30001 }, 429, { "Retry-After": "3" }));
    const err = expectFailure(await nativeSearch("zhihu", "q", options()));
    expect(err).toMatchObject({
      kind: "api",
      category: "rate_limited",
      status: 429,
      retryAfterMs: 3000,
      retryable: true,
      upstreamCode: "30001",
    });
    expect(err.quotaExhausted).not.toBe(true);

    for (const source of ["exa", "tavily", "firecrawl", "zhihu", "zhihu-web"] as NativeSearchSource[]) {
      expect(typeof source).toBe("string");
    }
  });
});
