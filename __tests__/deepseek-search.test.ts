import { afterEach, describe, expect, it, vi } from "vitest";
import {
  searchDeepSeekHarness,
  searchDeepSeekRaw,
  type DeepSeekHarnessOptions,
  type DeepSeekRawOptions,
} from "../src/search/deepseek.js";

/** 记录一次 fetch 调用（请求体已解析为对象）。 */
interface FetchCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** 用 vi.stubGlobal 覆盖 fetch，并记录 URL / headers / body。 */
function stubFetch(responder: (call: FetchCall) => Response | Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const headers = (init.headers ?? {}) as Record<string, string>;
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const call: FetchCall = { url, headers, body };
      calls.push(call);
      return responder(call);
    }),
  );
  return calls;
}

function stubReject(error: Error): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw error;
    }),
  );
}

function timeoutError(): Error {
  const err = new Error("The operation was aborted due to timeout");
  err.name = "TimeoutError";
  return err;
}

function rawOptions(overrides: Partial<DeepSeekRawOptions> = {}): DeepSeekRawOptions {
  return {
    baseUrl: "https://api.deepseek.test/v1/tools",
    apiKey: "test-key",
    timeoutMs: 1000,
    limit: 10,
    needContent: false,
    localization: "",
    ...overrides,
  };
}

function harnessOptions(overrides: Partial<DeepSeekHarnessOptions> = {}): DeepSeekHarnessOptions {
  return {
    baseUrl: "https://api.deepseek.test/anthropic/v1",
    apiKey: "test-key",
    timeoutMs: 1000,
    limit: 10,
    model: "deepseek-flash",
    maxTokens: 1024,
    apiVersion: "2023-06-01",
    ...overrides,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("searchDeepSeekRaw", () => {
  it("映射字段：summary 优先、score=rerank_score/3、标题回退、无分不伪造", async () => {
    stubFetch(() =>
      jsonResponse({
        results: [
          { url: "https://low.example/a", title: "Low", rerank_score: 0.3 },
          {
            url: "https://high.example/b",
            title: "High",
            summary: "summary text",
            snippet: "snippet text",
            content: "content text",
            rerank_score: 2.4,
            date: "2024-01-02",
            site_name: "HighSite",
          },
          {
            url: "https://mid.example/c",
            title: null,
            site_name: "MidSite",
            snippet: "snippet only",
            content: "content fallback",
            rerank_score: 1.5,
          },
          {
            url: "https://hostfallback.example/d",
            content: "body text",
          },
          // 空 URL：跳过
          { url: "", title: "No URL", rerank_score: 3 },
        ],
      }),
    );

    const res = await searchDeepSeekRaw("q", rawOptions());
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.results.map((r) => r.ref)).toEqual([
      "web@https://high.example/b",
      "web@https://mid.example/c",
      "web@https://hostfallback.example/d",
      "web@https://low.example/a",
    ]);

    const [high, mid, hostFallback, low] = res.results;
    const [highDisplay, midDisplay, hostFallbackDisplay, lowDisplay] = res.display?.items ?? [];
    expect(high.text).toBe("High summary text");
    expect(high.score).toBeCloseTo(0.8, 5);
    expect(highDisplay).toMatchObject({
      title: "High",
      content: "summary text",
      engines: ["deepseek"],
      publishedDate: "2024-01-02",
    });
    expect(highDisplay).not.toHaveProperty("url");

    // title 为空 → site_name
    expect(mid.text).toBe("MidSite snippet only");
    expect(mid.score).toBeCloseTo(0.5, 5);
    expect(midDisplay).toMatchObject({ title: "MidSite", content: "snippet only", engines: ["deepseek"] });

    // 无 title / site_name → URL host
    expect(hostFallback.text).toBe("hostfallback.example body text");
    expect(hostFallbackDisplay).toMatchObject({
      title: "hostfallback.example",
      content: "body text",
      engines: ["deepseek"],
    });
    // rerank_score 缺失：不伪造分数
    expect(hostFallback).not.toHaveProperty("score");

    expect(lowDisplay?.content ?? "").toBe("");
    expect(low.score).toBeCloseTo(0.1, 5);
  });

  it("need_content=true 时优先正文 content", async () => {
    stubFetch(() =>
      jsonResponse({
        results: [
          {
            url: "https://content.example/a",
            title: "Content",
            summary: "summary text",
            snippet: "snippet text",
            content: "full content text",
            rerank_score: 2.4,
          },
        ],
      }),
    );

    const res = await searchDeepSeekRaw("q", rawOptions({ needContent: true }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.display?.items?.[0]?.content).toBe("full content text");
    expect(res.results[0]?.text).toBe("Content full content text");
  });

  it("空 results 返回 ok:true 与空数组；非空与空结果的请求计量不同", async () => {
    stubFetch(() => jsonResponse({ results: [] }));
    const res = await searchDeepSeekRaw("q", rawOptions());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.results).toEqual([]);
    expect(res.billing).toEqual({ usage: [{ unit: "requests", amount: 0 }] });
  });

  it("成功非空 results 计 1 次请求；失败不计费", async () => {
    stubFetch(() =>
      jsonResponse({
        results: [{ url: "https://deepseek.example/a", title: "A", summary: "s", rerank_score: 2 }],
      }),
    );
    const ok = await searchDeepSeekRaw("q", rawOptions());
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.billing).toEqual({ usage: [{ unit: "requests", amount: 1 }] });

    stubFetch(() => jsonResponse({ error: { message: "boom" } }, 500));
    const failed = await searchDeepSeekRaw("q", rawOptions());
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.billing).toEqual({ usage: [{ unit: "requests", amount: 0 }] });
  });

  it("minScore 不在源内按 rerank_score 过滤，源结果与缺失分原样交给聚合层", async () => {
    stubFetch(() =>
      jsonResponse({
        results: [
          { url: "https://keep.example/a", title: "Keep", rerank_score: 2.4 },
          { url: "https://drop.example/b", title: "Drop", rerank_score: 0.6 },
          { url: "https://unscored.example/c", title: "No Score" },
        ],
      }),
    );
    const res = await searchDeepSeekRaw("q", rawOptions({ minScore: 0.5 }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.results.map((r) => r.ref)).toEqual([
      "web@https://keep.example/a",
      "web@https://unscored.example/c",
      "web@https://drop.example/b",
    ]);
    expect(res.results[1]?.score).toBeUndefined();
    expect(res.results[2]?.score).toBeCloseTo(0.2);
  });

  it("query 按码点截断到 128 字符", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));
    await searchDeepSeekRaw("😀".repeat(200), rawOptions());
    expect(Array.from(calls[0].body.query as string)).toHaveLength(128);
  });

  it("请求 URL / headers / body：count 上限 50、最少 1、localization 可选", async () => {
    const calls = stubFetch(() => jsonResponse({ results: [] }));

    await searchDeepSeekRaw("hello", rawOptions({ limit: 100, needContent: true, localization: "zh-CN" }));
    expect(calls[0].url).toBe("https://api.deepseek.test/v1/tools/search");
    expect(calls[0].headers.Authorization).toBe("Bearer test-key");
    expect(calls[0].headers["Content-Type"]).toBe("application/json");
    expect(calls[0].headers.Accept).toBe("application/json");
    expect(calls[0].body).toEqual({
      query: "hello",
      count: 50,
      need_content: true,
      localization: "zh-CN",
    });

    await searchDeepSeekRaw("x", rawOptions({ limit: 0 }));
    expect(calls[1].body.count).toBe(1);
    expect(calls[1].body).not.toHaveProperty("localization");
  });

  it("HTTP 401 / 403 → auth", async () => {
    for (const status of [401, 403]) {
      stubFetch(() => jsonResponse({ error: { message: "denied" } }, status));
      const res = await searchDeepSeekRaw("q", rawOptions());
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.error.kind).toBe("auth");
    }
  });

  it("HTTP 402 → api 且结构化标记余额不足，不计请求预算", async () => {
    stubFetch(() => jsonResponse({ error: { message: "insufficient balance" } }, 402));
    const res = await searchDeepSeekRaw("q", rawOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatchObject({
      kind: "api",
      status: 402,
      category: "quota_exhausted",
      quotaExhausted: true,
      retryable: false,
    });
    expect(res.error.message).toContain("余额不足");
    expect(res.billing).toEqual({ usage: [{ unit: "requests", amount: 0 }] });
  });

  it("HTTP 429 → api 限流并透传 Retry-After，不计请求预算", async () => {
    stubFetch(() => jsonResponse({ error: { message: "rate limit" } }, 429));
    const res = await searchDeepSeekRaw("q", rawOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatchObject({
      kind: "api",
      status: 429,
      category: "rate_limited",
      retryable: true,
    });
    expect(res.error.retryAfterMs).toBeUndefined();
    expect(res.error.message).toContain("限流");
    expect(res.billing).toEqual({ usage: [{ unit: "requests", amount: 0 }] });

    const withHeader = new Response(JSON.stringify({ error: { message: "rate limit" } }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "5" },
    });
    stubFetch(() => withHeader);
    const delayed = await searchDeepSeekRaw("q", rawOptions());
    expect(delayed.ok).toBe(false);
    if (delayed.ok) return;
    expect(delayed.error).toMatchObject({
      kind: "api",
      status: 429,
      category: "rate_limited",
      retryable: true,
      retryAfterMs: 5000,
    });
    expect(delayed.billing).toEqual({ usage: [{ unit: "requests", amount: 0 }] });
  });

  it("HTTP 500 → api 且带出响应 error.message", async () => {
    stubFetch(() => jsonResponse({ error: { message: "server exploded" } }, 500));
    const res = await searchDeepSeekRaw("q", rawOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("api");
    expect(res.error.message).toContain("500");
    expect(res.error.message).toContain("server exploded");
  });

  it("非 JSON → invalid", async () => {
    stubFetch(() => new Response("<html>not json</html>", { status: 200 }));
    const res = await searchDeepSeekRaw("q", rawOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("invalid");
  });

  it("TimeoutError → timeout 且不计费", async () => {
    stubReject(timeoutError());
    const res = await searchDeepSeekRaw("q", rawOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("timeout");
    expect(res.billing).toEqual({ usage: [{ unit: "requests", amount: 0 }] });
  });
});

describe("searchDeepSeekHarness", () => {
  it("请求 URL / headers / body：Messages + deepseek_web_search + thinking 关闭", async () => {
    const calls = stubFetch(() =>
      jsonResponse({ content: [{ type: "web_search_tool_result", content: [] }] }),
    );

    await searchDeepSeekHarness("hello world", harnessOptions());

    expect(calls[0].url).toBe("https://api.deepseek.test/anthropic/v1/messages");
    expect(calls[0].headers["x-api-key"]).toBe("test-key");
    expect(calls[0].headers.authorization).toBe("Bearer test-key");
    expect(calls[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(calls[0].headers["content-type"]).toBe("application/json");
    expect(calls[0].body).toMatchObject({
      model: "deepseek-flash",
      max_tokens: 1024,
      messages: [{ role: "user", content: "Perform a web search for the query: hello world" }],
      tools: [{ type: "deepseek_web_search", name: "deepseek_web_search" }],
      thinking: { type: "disabled" },
    });
    expect(calls[0].body).not.toHaveProperty("max_uses");
    expect(JSON.stringify(calls[0].body)).not.toContain("max_uses");
  });

  it("harness 服务端搜索不按 Search API 请求计费：成功也不扣请求预算", async () => {
    stubFetch(() =>
      jsonResponse({
        content: [
          {
            type: "web_search_tool_result",
            content: [
              {
                type: "web_search_result",
                url: "https://harness.example/a",
                title: "A",
                snippet: "s",
              },
            ],
          },
        ],
        usage: { server_tool_use: { web_search_requests: 1, tool_search: 1 } },
      }),
    );
    const res = await searchDeepSeekHarness("q", harnessOptions());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.billing).toEqual({ usage: [{ unit: "requests", amount: 0 }] });
  });

  it("harness HTTP 402 同样透传余额不足结构化错误且不计费", async () => {
    stubFetch(() => jsonResponse({ type: "error", error: { message: "insufficient balance" } }, 402));
    const res = await searchDeepSeekHarness("q", harnessOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toMatchObject({
      kind: "api",
      status: 402,
      category: "quota_exhausted",
      quotaExhausted: true,
      retryable: false,
    });
    expect(res.billing).toEqual({ usage: [{ unit: "requests", amount: 0 }] });
  });

  it("解析 web_search_result：字段映射、标题回退、多块按 URL 去重、citation 补 content", async () => {
    stubFetch(() =>
      jsonResponse({
        content: [
          {
            type: "text",
            text: "引用若干来源",
            citations: [
              // citation 的 URL 带跟踪参数：应按规范化 URL 匹配补全
              { url: "https://cited.example/a?utm_source=chat", cited_text: "cited text a" },
            ],
          },
          {
            type: "web_search_tool_result",
            content: [
              {
                type: "web_search_result",
                url: "https://harness.example/one",
                title: "Harness One",
                snippet: "snip one",
                page_age: "2024-03-04",
              },
              {
                type: "web_search_result",
                url: "https://cited.example/a",
                title: "",
                site_name: "Cited Site",
              },
              { type: "web_search_result", url: "", title: "No URL" },
            ],
          },
          {
            type: "web_search_tool_result",
            content: [
              // 同一 URL 的 utm 变体：规范化后应被去重
              {
                type: "web_search_result",
                url: "https://harness.example/one?utm_source=dup",
                title: "Duplicate Should Vanish",
              },
              {
                type: "web_search_result",
                url: "https://harness.example/two",
                title: null,
              },
            ],
          },
        ],
      }),
    );

    const res = await searchDeepSeekHarness("q", harnessOptions());
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.results.map((r) => r.ref)).toEqual([
      "web@https://harness.example/one",
      "web@https://cited.example/a",
      "web@https://harness.example/two",
    ]);

    const [one, cited, two] = res.results;
    const [oneDisplay, citedDisplay, twoDisplay] = res.display?.items ?? [];
    expect(one.text).toBe("Harness One snip one");
    expect(oneDisplay).toMatchObject({
      title: "Harness One",
      content: "snip one",
      publishedDate: "2024-03-04",
      engines: ["deepseek_harness"],
    });
    expect(oneDisplay).not.toHaveProperty("url");
    // harness 无原始分：不设置 score
    expect(one).not.toHaveProperty("score");

    // 标题为空 → site_name；snippet 缺失 → citations[].cited_text
    expect(cited.text).toBe("Cited Site cited text a");
    expect(citedDisplay).toMatchObject({
      title: "Cited Site",
      content: "cited text a",
      engines: ["deepseek_harness"],
    });
    expect(cited).not.toHaveProperty("score");

    // 无 title / site_name → URL host；无 snippet / citation → 空串
    expect(two.text).toBe("harness.example");
    expect(twoDisplay).toMatchObject({
      title: "harness.example",
      engines: ["deepseek_harness"],
    });
    expect(twoDisplay?.content ?? "").toBe("");
    expect(two).not.toHaveProperty("score");
  });

  it("没有任何 web_search_tool_result 块 → api", async () => {
    stubFetch(() => jsonResponse({ content: [{ type: "text", text: "直接回答" }] }));
    const res = await searchDeepSeekHarness("q", harnessOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("api");
    expect(res.error.message).toContain("web_search_tool_result");
  });

  it("web_search_tool_result_error → api", async () => {
    stubFetch(() =>
      jsonResponse({
        content: [
          {
            type: "web_search_tool_result",
            content: [{ type: "web_search_tool_result_error", error_code: "unavailable" }],
          },
        ],
      }),
    );
    const res = await searchDeepSeekHarness("q", harnessOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("api");
    expect(res.error.message).toContain("unavailable");
  });

  it("stop_reason=refusal → api", async () => {
    stubFetch(() => jsonResponse({ content: [], stop_reason: "refusal" }));
    const res = await searchDeepSeekHarness("q", harnessOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("api");
    expect(res.error.message).toContain("refusal");
  });

  it("HTTP 200 但 body 是 {type:'error'} → api", async () => {
    stubFetch(() => jsonResponse({ type: "error", error: { message: "model overloaded" } }));
    const res = await searchDeepSeekHarness("q", harnessOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("api");
    expect(res.error.message).toContain("model overloaded");
  });

  it("HTTP 401 → auth", async () => {
    stubFetch(() => jsonResponse({ error: { message: "unauthorized" } }, 401));
    const res = await searchDeepSeekHarness("q", harnessOptions());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("auth");
  });
});
