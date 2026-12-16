import { afterEach, describe, expect, it, vi } from "vitest";
import {
  nativeSearch,
  type NativeSearchError,
  type NativeSearchOptions,
  type NativeSearchSource,
} from "../src/engines/native-clients.js";
import type { GatewaySearchResult } from "../src/engines/provider.js";
import { delayWithSignal } from "./helpers/network.js";

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
  signal?: AbortSignal | null;
  redirect?: RequestRedirect;
}

function stubFetch(
  responder: (call: FetchCall) => Response | Promise<Response>,
): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const rawHeaders = (init.headers ?? {}) as Record<string, string>;
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = String(value);
      const body =
        typeof init.body === "string" && init.body.length > 0
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      const call: FetchCall = {
        url,
        method: init.method ?? "GET",
        headers,
        body,
        signal: init.signal,
        redirect: init.redirect,
      };
      calls.push(call);
      return await responder(call);
    }),
  );
  return calls;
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
  return call.headers.authorization;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Exa 官方协议契约", () => {
  it("general 请求：POST /search、x-api-key、official body 与 limit 上限", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));
    const res = await nativeSearch("exa", "hello world", options({ limit: 150 }));
    expectSuccess(res);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe("POST");
    expect(call.url).toBe("https://api.exa.ai/search");
    expect(call.redirect).toBe("error");
    expect(call.headers["x-api-key"]).toBe("test-secret-key");
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.body).toMatchObject({
      query: "hello world",
      type: "auto",
      numResults: 100,
      contents: { highlights: true },
    });
    expect(call.body).not.toHaveProperty("category");
  });

  it("news 使用 category=news，finance 使用官方 category=financial report", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));
    await nativeSearch("exa", "election", options({ category: "news", limit: 3 }));
    await nativeSearch("exa", "NVDA earnings", options({ category: "finance", limit: 4 }));

    expect(calls[0].body).toMatchObject({ category: "news", numResults: 3 });
    expect(calls[1].body).toMatchObject({ category: "financial report", numResults: 4 });
    expect(calls[0].body?.query).toBe("election");
    expect(calls[1].body?.query).toBe("NVDA earnings");
  });

  it("safeSearch 映射官方 moderation，未知类别不发起请求", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));
    await nativeSearch("exa", "q", options({ safeSearch: "2" }));
    expect(calls[0].body).toMatchObject({ moderation: true });

    const res = await nativeSearch("exa", "q", options({ category: "images" }));
    expect(expectFailure(res).kind).toBe("invalid");
    expect(calls).toHaveLength(1);
  });

  it("解析 results：highlights/summary/text 回退、标题回退、跳过无 URL 项并截断", async () => {
    stubFetch(() =>
      jsonResponse({
        results: [
          {
            url: "https://a.example/one",
            title: "One",
            publishedDate: "2026-01-02T03:04:05.000Z",
            author: "Alice",
            favicon: "https://a.example/favicon.ico",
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
    expect(res.results).toHaveLength(2);
    expect(res.results[0]).toMatchObject({
      url: "https://a.example/one",
      title: "One",
      content: "片段一\n片段二",
      publishedDate: "2026-01-02T03:04:05.000Z",
      author: "Alice",
      engine: "exa",
      category: "news",
    });
    expect(res.results[1]).toMatchObject({
      url: "https://b.example/two",
      title: "b.example",
     content: "仅摘要",
    });
  });

  it("空 results 成功；非 JSON 与畸形结构为 invalid", async () => {
    stubFetch(() => jsonResponse({ results: [] }));
    const empty = expectSuccess(await nativeSearch("exa", "q", options()));
    expect(empty.results).toEqual([]);

    stubFetch(() => new Response("<html>not json</html>", { status: 200 }));
    expect(expectFailure(await nativeSearch("exa", "q", options())).kind).toBe("invalid");

    stubFetch(() => jsonResponse({ results: "oops" }));
    expect(expectFailure(await nativeSearch("exa", "q", options())).kind).toBe("invalid");
  });
});

describe("Tavily 官方协议契约", () => {
  it("general/news/finance 使用官方 topic 与 max_results 上限", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));
    await nativeSearch("tavily", "hello", options({ category: "general", limit: 1 }));
    await nativeSearch("tavily", "latest", options({ category: "news", limit: 99 }));
    await nativeSearch("tavily", "stocks", options({ category: "finance", limit: 7 }));

    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("https://api.tavily.com/search");
    expect(calls[0].redirect).toBe("error");
    expect(authHeader(calls[0])).toBe("Bearer test-secret-key");
    expect(calls[0].headers["content-type"]).toBe("application/json");
    expect(calls[0].body).toMatchObject({
      query: "hello",
      topic: "general",
      max_results: 1,
      search_depth: "basic",
    });
    expect(calls[1].body).toMatchObject({ topic: "news", max_results: 20 });
    expect(calls[2].body).toMatchObject({ topic: "finance", max_results: 7 });
    // 密钥只在 Authorization 头，不进入 body/URL。
    expect(JSON.stringify(calls[0].body)).not.toContain("test-secret-key");
    expect(calls[0].url).not.toContain("test-secret-key");
  });

  it("language / safeSearch 映射官方参数，query 不做拼接", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));
    await nativeSearch(
      "tavily",
      "univers",
      options({ language: "zh-CN", safeSearch: "1" }),
    );
    expect(calls[0].body).toMatchObject({
      query: "univers",
      language: "zh-CN",
      safe_search: true,
    });
    expect(String(calls[0].body?.query)).not.toContain("新闻");

    await nativeSearch("tavily", "q", options({ safeSearch: "0" }));
    expect(calls[1].body).toMatchObject({ safe_search: false });
    await nativeSearch("tavily", "q", options({ language: "all" }));
    expect(calls[2].body).not.toHaveProperty("language");
  });

  it("解析 results：字段映射、score、published_date、favicon、空结果", async () => {
    stubFetch(() =>
      jsonResponse({
        results: [
          {
            title: "T1",
            url: "https://t.example/1",
            content: "content 1",
            score: 0.81,
            published_date: "Tue, 11 Mar 2025 17:00:00 GMT",
            favicon: "https://t.example/favicon.png",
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
    expect(res.results).toHaveLength(2);
    expect(res.results[0]).toMatchObject({
      url: "https://t.example/1",
      title: "T1",
      content: "content 1",
      score: 0.81,
      publishedDate: "Tue, 11 Mar 2025 17:00:00 GMT",
      favicon: "https://t.example/favicon.png",
      engine: "tavily",
      category: "news",
    });
    expect(res.results[1]).toMatchObject({
      url: "https://t.example/2",
      title: "t.example",
      content: "raw fallback",
    });

    stubFetch(() => jsonResponse({ results: [] }));
    expect(expectSuccess(await nativeSearch("tavily", "q", options())).results).toEqual([]);
  });

  it("错误体 detail.error 与校验错误 detail[] 可解析", async () => {
    stubFetch(() => jsonResponse({ detail: { error: "Invalid topic" } }, 400));
    const first = expectFailure(await nativeSearch("tavily", "q", options()));
    expect(first).toMatchObject({ kind: "api", status: 400, retryable: false });
    expect(first.message).toContain("Invalid topic");

    stubFetch(() =>
      jsonResponse({ detail: [{ loc: ["body", "query"], msg: "Input should be a valid string" }] }, 422),
    );
    const second = expectFailure(await nativeSearch("tavily", "q", options()));
    expect(second).toMatchObject({ kind: "api", status: 422, retryable: false });
    expect(second.message).toContain("Input should be a valid string");
  });
});

describe("Firecrawl 官方协议契约", () => {
  it("general 使用 sources=['web']，news 使用 sources=['news']，limit 上限 100", async () => {
    const calls = stubFetch(() => jsonResponse({ success: true, data: { web: [], news: [] } }));
    await nativeSearch("firecrawl", "hello", options({ category: "general", limit: 200 }));
    await nativeSearch("firecrawl", "breaking", options({ category: "news", limit: 4 }));

    expect(calls[0].method).toBe("POST");
    expect(calls[0].url).toBe("https://api.firecrawl.dev/v2/search");
    expect(calls[0].redirect).toBe("error");
    expect(authHeader(calls[0])).toBe("Bearer test-secret-key");
    expect(calls[0].headers["content-type"]).toBe("application/json");
    expect(calls[0].body).toMatchObject({
      query: "hello",
      limit: 100,
      sources: ["web"],
    });
    expect(calls[1].body).toMatchObject({
      query: "breaking",
      limit: 4,
      sources: ["news"],
    });
  });

  it("finance 官方无原生能力：返回 invalid 且不发起请求", async () => {
    const calls = stubFetch(() => jsonResponse({ success: true, data: {} }));
    const res = await nativeSearch("firecrawl", "stocks", options({ category: "finance" }));
    expect(expectFailure(res).kind).toBe("invalid");
    expect(calls).toHaveLength(0);
  });

  it("safe 映射 safeSearch", async () => {
    const calls = stubFetch(() => jsonResponse({ success: true, data: { web: [] } }));
    await nativeSearch("firecrawl", "q", options({ safeSearch: "2" }));
    expect(calls[0].body).toMatchObject({ safe: true });
    await nativeSearch("firecrawl", "q", options({ safeSearch: "0" }));
    expect(calls[1].body).toMatchObject({ safe: false });
  });

  it("解析 data.web 与 data.news，保留日期/图片等官方字段", async () => {
    stubFetch(() =>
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
    expect(web.results).toHaveLength(2);
    expect(web.results[0]).toMatchObject({
      url: "https://w.example/1",
      title: "Web 1",
      content: "web desc",
      engine: "firecrawl",
      category: "general",
    });
    expect(web.results[1]).toMatchObject({
      url: "https://w.example/2",
      title: "w.example",
      content: "# fallback markdown",
    });

    stubFetch(() =>
      jsonResponse({
        success: true,
        data: {
          news: [
            {
              title: "News 1",
              url: "https://n.example/1",
              snippet: "news snippet",
              date: "3 months ago",
              imageUrl: "https://n.example/img.png",
              position: 1,
            },
          ],
        },
      }),
    );
    const news = expectSuccess(await nativeSearch("firecrawl", "q", options({ category: "news" })));
    expect(news.results[0]).toMatchObject({
      url: "https://n.example/1",
      title: "News 1",
      content: "news snippet",
      publishedDate: "3 months ago",
      imageUrl: "https://n.example/img.png",
      engine: "firecrawl",
      category: "news",
    });
  });

  it("success=false 与 HTTP 错误、非 JSON 结构", async () => {
    stubFetch(() =>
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

    stubFetch(() => jsonResponse({ success: false, code: "BAD_REQUEST", error: "bad query" }, 200));
    const bodyFailed = expectFailure(await nativeSearch("firecrawl", "q", options()));
    expect(bodyFailed).toMatchObject({ kind: "api", status: 200, upstreamCode: "BAD_REQUEST" });
    expect(bodyFailed.message).toContain("bad query");

    stubFetch(() => jsonResponse({ success: true, data: "oops" }));
    expect(expectFailure(await nativeSearch("firecrawl", "q", options())).kind).toBe("invalid");

    stubFetch(() => new Response("not json", { status: 200 }));
    expect(expectFailure(await nativeSearch("firecrawl", "q", options())).kind).toBe("invalid");
  });
});

describe("知乎站内与全网官方协议契约", () => {
  it("zhihu 站内：GET zhihu_search、Bearer + 秒级时间戳、Count 上限 10、无 SearchDB", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    const calls = stubFetch(() => jsonResponse({ Code: 0, Data: { Items: [] } }));

    const res = await nativeSearch("zhihu", "RAG 评测", options({ limit: 50 }));
    expectSuccess(res);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe("GET");
    expect(call.redirect).toBe("error");
    expect(authHeader(call)).toBe("Bearer test-secret-key");
    expect(call.headers["x-request-timestamp"]).toBe("1767323045");
    expect(call.headers["content-type"]).toBe("application/json");
    const url = new URL(call.url);
    expect(url.origin + url.pathname).toBe("https://developer.zhihu.com/api/v1/content/zhihu_search");
    expect(url.searchParams.get("Query")).toBe("RAG 评测");
    expect(url.searchParams.get("Count")).toBe("10");
    expect(url.searchParams.has("SearchDB")).toBe(false);
  });

  it("zhihu-web 全网：GET global_search、SearchDB=all、Count 上限 20", async () => {
    const calls = stubFetch(() => jsonResponse({ Code: 0, Data: { Items: [] } }));
    const res = await nativeSearch("zhihu-web", "人工智能", options({ limit: 99 }));
    expectSuccess(res);

    const url = new URL(calls[0].url);
    expect(calls[0].method).toBe("GET");
    expect(url.origin + url.pathname).toBe("https://developer.zhihu.com/api/v1/content/global_search");
    expect(url.searchParams.get("Query")).toBe("人工智能");
    expect(url.searchParams.get("Count")).toBe("20");
    expect(url.searchParams.get("SearchDB")).toBe("all");
  });

  it("知乎只支持 general；news/finance 不发起请求", async () => {
    const calls = stubFetch(() => jsonResponse({ Code: 0, Data: { Items: [] } }));
    for (const source of ["zhihu", "zhihu-web"] as const) {
      for (const category of ["news", "finance"]) {
        const res = await nativeSearch(source, "q", options({ category }));
        expect(expectFailure(res).kind).toBe("invalid");
      }
    }
    expect(calls).toHaveLength(0);
  });

  it("解析 Items：去 utm、HTML 转文本、EditTime ISO、作者、500 字截断与空 URL 过滤", async () => {
    const longText = `<p>${"字".repeat(600)}</p>`;
    stubFetch(() =>
      jsonResponse({
        Code: 0,
        Data: {
          Items: [
            {
              Url: "https://www.zhihu.com/question/1/answer/2?utm_medium=openapi_platform&utm_source=hash&x=1",
              Title: "<b>标题</b> &amp; 说明",
              ContentText: "<p>正文 <em>内容</em></p>",
              AuthorName: "作者甲",
              EditTime: 1767323045,
            },
            {
              Url: "https://www.zhihu.com/question/3",
              Title: "",
              ContentText: longText,
              AuthorName: "",
              EditTime: "not-a-time",
            },
            { Url: "", Title: "无链接" },
          ],
        },
      }),
    );
    const res = expectSuccess(await nativeSearch("zhihu", "q", options()));
    expect(res.results).toHaveLength(2);
    expect(res.results[0]).toMatchObject({
      url: "https://www.zhihu.com/question/1/answer/2?x=1",
      title: "标题 & 说明",
      content: "正文 内容",
      author: "作者甲",
      publishedDate: "2026-01-02T03:04:05.000Z",
      engine: "zhihu",
      category: "general",
    });
    expect(res.results[1].url).toBe("https://www.zhihu.com/question/3");
    expect(res.results[1].title).toBe("https://www.zhihu.com/question/3");
    expect(res.results[1].content).toHaveLength(501);
    expect(res.results[1].content?.endsWith("…")).toBe(true);
    expect(res.results[1]).not.toHaveProperty("publishedDate");

    stubFetch(() => jsonResponse({ Code: 0, Data: { Items: [] } }));
    expect(expectSuccess(await nativeSearch("zhihu-web", "q", options())).results).toEqual([]);
  });

  it("知乎业务错误码：20001 auth、30001 限流、30002 额度耗尽、10001 参数错误", async () => {
    stubFetch(() => jsonResponse({ Code: 20001, Message: "Authentication failed" }, 200));
    expect(expectFailure(await nativeSearch("zhihu", "q", options()))).toMatchObject({
      kind: "auth",
      status: 200,
      upstreamCode: "20001",
      retryable: false,
    });

    stubFetch(() => jsonResponse({ Code: 30001, Message: "too many requests" }, 200));
    expect(expectFailure(await nativeSearch("zhihu", "q", options()))).toMatchObject({
      kind: "api",
      upstreamCode: "30001",
      retryable: true,
    });

    stubFetch(() => jsonResponse({ Code: 30002, Message: "quota exhausted" }, 200));
    expect(expectFailure(await nativeSearch("zhihu", "q", options()))).toMatchObject({
      kind: "api",
      upstreamCode: "30002",
      quotaExhausted: true,
      retryable: false,
    });

    stubFetch(() => jsonResponse({ Code: 10001, Message: "bad params" }, 200));
    expect(expectFailure(await nativeSearch("zhihu", "q", options()))).toMatchObject({
      kind: "invalid",
      upstreamCode: "10001",
      retryable: false,
    });
  });
});

describe("通用错误、限流、超时、取消与安全脱敏", () => {
  it("缺少 apiKey → auth；空 query / 非法 limit → invalid，均不发请求", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));
    expect(expectFailure(await nativeSearch("exa", "q", options({ apiKey: "   " }))).kind).toBe("auth");
    expect(expectFailure(await nativeSearch("exa", "  ", options())).kind).toBe("invalid");
    expect(expectFailure(await nativeSearch("exa", "q", options({ limit: 0 }))).kind).toBe("invalid");
    expect(expectFailure(await nativeSearch("exa", "q", options({ limit: Number.NaN }))).kind).toBe("invalid");
    expect(calls).toHaveLength(0);
  });

  it("不读取环境变量中的密钥", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));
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
      stubFetch(() => jsonResponse({ error: "denied", tag: "INVALID_API_KEY" }, status));
      const err = expectFailure(await nativeSearch("exa", "q", options()));
      expect(err).toMatchObject({
        kind: "auth",
        status,
        retryable: false,
        upstreamCode: "INVALID_API_KEY",
        source: "exa",
      });
    }
  });

  it("429 → api 限流，解析 Retry-After 秒数且不推断 quotaExhausted", async () => {
    stubFetch(() =>
      jsonResponse({ error: "rate limited", tag: "RATE_LIMIT_EXCEEDED" }, 429, {
        "Retry-After": "5",
      }),
    );
    const err = expectFailure(await nativeSearch("exa", "q", options()));
    expect(err).toMatchObject({
      kind: "api",
      status: 429,
      retryAfterMs: 5000,
      retryable: true,
    });
    expect(err.quotaExhausted).not.toBe(true);
    expect(err.message).toContain("限流");

    stubFetch(() =>
      jsonResponse({ detail: { error: "Your request has been blocked due to excessive requests." } }, 429, {
        "Retry-After": "2",
      }),
    );
    const tavily = expectFailure(await nativeSearch("tavily", "q", options()));
    expect(tavily).toMatchObject({
      kind: "api",
      status: 429,
      retryAfterMs: 2000,
      retryable: true,
    });
    expect(tavily.quotaExhausted).not.toBe(true);
  });

  it("Retry-After 支持 HTTP-date", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    const retryAt = new Date(Date.now() + 3000).toUTCString();
    stubFetch(() => jsonResponse({ error: "slow down" }, 429, { "Retry-After": retryAt }));
    const err = expectFailure(await nativeSearch("exa", "q", options()));
    expect(err.retryAfterMs).toBe(3000);
  });

  it("明确额度/支付耗尽 → quotaExhausted（Exa 402 / Tavily 432 / Firecrawl 402）", async () => {
    stubFetch(() =>
      jsonResponse({ error: "No more credits", tag: "NO_MORE_CREDITS" }, 402),
    );
    expect(expectFailure(await nativeSearch("exa", "q", options()))).toMatchObject({
      kind: "api",
      status: 402,
      upstreamCode: "NO_MORE_CREDITS",
      quotaExhausted: true,
      retryable: false,
    });

    stubFetch(() => jsonResponse({ detail: { error: "plan usage limit exceeded" } }, 432));
    expect(expectFailure(await nativeSearch("tavily", "q", options()))).toMatchObject({
      kind: "api",
      status: 432,
      quotaExhausted: true,
      retryable: false,
    });

    stubFetch(() => jsonResponse({ success: false, code: "INSUFFICIENT_CREDITS", error: "no credits" }, 402));
    expect(expectFailure(await nativeSearch("firecrawl", "q", options()))).toMatchObject({
      kind: "api",
      status: 402,
      upstreamCode: "INSUFFICIENT_CREDITS",
      quotaExhausted: true,
      retryable: false,
    });
  });

  it("超时：内部超时返回 timeout 且释放计时器/取消监听", async () => {
    const calls = stubFetch((call) => delayWithSignal(10_000, () => jsonResponse({ results: [] }), call.signal));
    const res = await nativeSearch("exa", "q", options({ timeoutMs: 20 }));
    const err = expectFailure(res);
    expect(err.kind).toBe("timeout");
    expect(err.retryable).toBe(true);
    expect(err.message).toContain("超时");
    expect(calls).toHaveLength(1);
    expect(calls[0].signal?.aborted).toBe(true);
  });

  it("调用方取消：立即以 timeout 结构返回取消，且不再等待上游", async () => {
    const controller = new AbortController();
    const calls = stubFetch((call) => delayWithSignal(10_000, () => jsonResponse({ results: [] }), call.signal));
    const pending = nativeSearch("tavily", "q", options({ signal: controller.signal }));
    setTimeout(() => controller.abort(), 5);
    const err = expectFailure(await pending);
    expect(err.kind).toBe("timeout");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain("取消");
    expect(calls[0].signal?.aborted).toBe(true);

    // 已取消的信号不应再发起新请求。
    const aborted = new AbortController();
    aborted.abort();
    const before = calls.length;
    const err2 = expectFailure(
      await nativeSearch("tavily", "q2", options({ signal: aborted.signal })),
    );
    expect(err2.kind).toBe("timeout");
    expect(calls).toHaveLength(before);
  });

  it("网络异常 → network，非 JSON → invalid", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed: ECONNRESET");
      }),
    );
    const network = expectFailure(await nativeSearch("exa", "q", options()));
    expect(network).toMatchObject({ kind: "network", retryable: true });
    expect(network.message).toContain("ECONNRESET");

    stubFetch(() => new Response("oops", { status: 200 }));
    expect(expectFailure(await nativeSearch("tavily", "q", options())).kind).toBe("invalid");
  });

  it("安全脱敏：上游错误体或网络异常中回显的密钥不会泄露", async () => {
    const secret = "tvly-super-secret-key-123";
    stubFetch(() =>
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

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(`network with key ${secret}`);
      }),
    );
    const netRes = await nativeSearch("exa", "q", options({ apiKey: secret }));
    const netErr = expectFailure(netRes);
    expect(netErr.kind).toBe("network");
    expect(JSON.stringify(netRes)).not.toContain(secret);
  });

  it("成功结果带非负 latencyMs；知乎 HTTP 429 仍解析 Retry-After", async () => {
    stubFetch(() => jsonResponse({ results: [] }));
    const ok = expectSuccess(await nativeSearch("exa", "q", options()));
    expect(ok.latencyMs).toBeGreaterThanOrEqual(0);
    expect(typeof ok.latencyMs).toBe("number");

    stubFetch(() => jsonResponse({ Code: 30001 }, 429, { "Retry-After": "3" }));
    const err = expectFailure(await nativeSearch("zhihu", "q", options()));
    expect(err).toMatchObject({
      kind: "api",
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
