import { afterEach, describe, expect, it, vi } from "vitest";
import { deepseekProvider } from "../src/engines/providers/deepseek.js";
import {
  exaProvider,
  firecrawlProvider,
  tavilyProvider,
  zhihuProvider,
  zhihuWebProvider,
} from "../src/engines/providers/native.js";
import type {
  EngineProvider,
  EngineProviderContext,
  SourceSearchOptions,
} from "../src/engines/provider.js";
import { makeFetchStub, type FetchCall } from "./helpers/network.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const stub = makeFetchStub(handler);
  vi.stubGlobal("fetch", stub.fetch);
  return stub;
}

function bodyOf(call: FetchCall): Record<string, unknown> {
  return call.init.body ? (JSON.parse(String(call.init.body)) as Record<string, unknown>) : {};
}

function queryCountOf(call: FetchCall): number {
  return Number(new URL(call.url).searchParams.get("Count"));
}

function nativeCtx(
  source: "exa" | "tavily" | "firecrawl" | "zhihu" | "zhihu-web",
  limit: number,
): EngineProviderContext {
  const search: Record<string, unknown> = {};
  if (source === "zhihu" || source === "zhihu-web") {
    search.zhihu = {
      timeout_ms: 1000,
      // 保留既有 recall 断言：显式不限额度，跳过在线免费额度校验。
      quota: { limit: -1 },
      site: { enabled: source === "zhihu", limit: source === "zhihu" ? limit : 1 },
      web: { enabled: source === "zhihu-web", limit: source === "zhihu-web" ? limit : 1 },
    };
  } else {
    search[source] = { enabled: true, limit, timeout_ms: 1000 };
  }
  return {
    config: { search },
    secrets: { search: { [source === "zhihu-web" ? "zhihu" : source]: { api_key: "test-key" } } },
  };
}

function searchProvider(
  provider: EngineProvider,
  query: string,
  options: SourceSearchOptions,
  ctx: EngineProviderContext,
) {
  if (!provider.runtime) throw new Error(`${provider.id} 缺少 runtime`);
  return provider.runtime.search(query, options, ctx);
}

function searchNative(
  provider: EngineProvider,
  ctx: EngineProviderContext,
  recall: number,
  category = "general",
) {
  const options: SourceSearchOptions = {
    categories: [category],
    recallLimit: recall,
    signal: new AbortController().signal,
  };
  return searchProvider(provider, "recall query", options, ctx);
}

interface NativeCase {
  name: string;
  source: "exa" | "tavily" | "firecrawl" | "zhihu" | "zhihu-web";
  provider: EngineProvider;
  hardMax: number;
  response(count: number): unknown;
  outboundLimit(call: FetchCall): number;
}

function itemCount(count: number, prefix: string): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    url: `https://${prefix}.example/${i}`,
    title: `${prefix} ${i}`,
  }));
}

const NATIVE_CASES: readonly NativeCase[] = [
  {
    name: "Exa",
    source: "exa",
    provider: exaProvider,
    hardMax: 100,
    response: (count) => ({ results: itemCount(count, "exa") }),
    outboundLimit: (call) => Number(bodyOf(call).numResults),
  },
  {
    name: "Tavily",
    source: "tavily",
    provider: tavilyProvider,
    hardMax: 20,
    response: (count) => ({ results: itemCount(count, "tavily") }),
    outboundLimit: (call) => Number(bodyOf(call).max_results),
  },
  {
    name: "Firecrawl",
    source: "firecrawl",
    provider: firecrawlProvider,
    hardMax: 100,
    response: (count) => ({ success: true, data: { web: itemCount(count, "firecrawl") } }),
    outboundLimit: (call) => Number(bodyOf(call).limit),
  },
  {
    name: "知乎站内",
    source: "zhihu",
    provider: zhihuProvider,
    hardMax: 10,
    response: (count) => ({
      Code: 0,
      Data: {
        Items: itemCount(count, "zhihu").map((item) => ({
          Url: item.url,
          Title: item.title,
          ContentText: "content",
        })),
      },
    }),
    outboundLimit: queryCountOf,
  },
  {
    name: "知乎全网",
    source: "zhihu-web",
    provider: zhihuWebProvider,
    hardMax: 20,
    response: (count) => ({
      Code: 0,
      Data: {
        Items: itemCount(count, "zhihu-web").map((item) => ({
          Url: item.url,
          Title: item.title,
          ContentText: "content",
        })),
      },
    }),
    outboundLimit: queryCountOf,
  },
];

function deepseekCtx(
  mode: "raw" | "harness",
  limit: number,
  overrides: Record<string, unknown> = {},
): EngineProviderContext {
  return {
    config: {
      search: {
        deepseek: {
          enabled: true,
          mode,
          limit,
          api: { base_url: "https://ds.test/v1/tools", timeout_ms: 1000 },
          harness: { base_url: "https://ds.test/anthropic/v1", timeout_ms: 1000 },
          ...overrides,
        },
      },
    },
    secrets: { search: { deepseek: { api_key: "test-key" } } },
  };
}

function searchDeepseek(ctx: EngineProviderContext, recall: number) {
  const options: SourceSearchOptions = {
    categories: ["general"],
    recallLimit: recall,
    signal: new AbortController().signal,
  };
  return searchProvider(deepseekProvider, "recall query", options, ctx);
}

function rawResponse(count: number): unknown {
  return {
    results: Array.from({ length: count }, (_, i) => ({
      url: `https://deepseek.example/${i}`,
      title: `DeepSeek ${i}`,
      summary: "summary",
      rerank_score: 2,
    })),
  };
}

function harnessResponse(count: number): unknown {
  return {
    content: [
      {
        type: "web_search_tool_result",
        content: Array.from({ length: count }, (_, i) => ({
          type: "web_search_result",
          url: `https://harness.example/${i}`,
          title: `Harness ${i}`,
          snippet: "snippet",
        })),
      },
    ],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("内置普通源与 DeepSeek 的 recall 声明", () => {
  it("普通源每个类别都声明 count，并以配置 limit 为默认量和保护上限", () => {
    for (const testCase of NATIVE_CASES) {
      const caps = testCase.provider.capabilities(nativeCtx(testCase.source, 7));
      expect(caps.length, testCase.name).toBeGreaterThan(0);
      for (const cap of caps) {
        expect(cap, `${testCase.name}/${cap.category}`).not.toHaveProperty("options");
        expect(cap.recall, `${testCase.name}/${cap.category}`).toEqual({
          mode: "count",
          defaultLimit: 7,
          maxLimit: 7,
        });
      }
    }
  });

  it("DeepSeek 按类别声明 count，并复用配置 limit", () => {
    const caps = deepseekProvider.capabilities(deepseekCtx("raw", 9));
    expect(caps).toHaveLength(1);
    expect(caps[0]).not.toHaveProperty("options");
    expect(caps[0]).toMatchObject({
      category: "general",
      recall: { mode: "count", defaultLimit: 9, maxLimit: 9 },
    });
  });
});

describe("内置普通源实际出站与本地候选", () => {
  it.each(NATIVE_CASES)("$name：显式调低与配置保护上限同时作用于出站和本地", async (testCase) => {
    {
      const { calls } = installFetch(() => jsonResponse(testCase.response(20)));
      const ctx = nativeCtx(testCase.source, 8);

      const lowered = await searchNative(testCase.provider, ctx, 3);
      expect(lowered.ok).toBe(true);
      if (!lowered.ok) return;
      expect(calls).toHaveLength(1);
      expect(testCase.outboundLimit(calls[0]!)).toBe(3);
      expect(lowered.results).toHaveLength(3);
    }

    {
      const { calls } = installFetch(() => jsonResponse(testCase.response(20)));
      const ctx = nativeCtx(testCase.source, 8);

      const capped = await searchNative(testCase.provider, ctx, 20);
      expect(capped.ok).toBe(true);
      if (!capped.ok) return;
      expect(calls).toHaveLength(1);
      expect(testCase.outboundLimit(calls[0]!)).toBe(8);
      expect(capped.results).toHaveLength(8);
    }
  });

  it.each(NATIVE_CASES)("$name：客户端硬上限同时约束实际出站和本地候选", async (testCase) => {
    const upstreamCount = testCase.hardMax + 10;
    const { calls } = installFetch(() => jsonResponse(testCase.response(upstreamCount)));
    const ctx = nativeCtx(testCase.source, testCase.hardMax + 5);

    const result = await searchNative(testCase.provider, ctx, testCase.hardMax + 20);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);
    expect(testCase.outboundLimit(calls[0]!)).toBe(testCase.hardMax);
    expect(result.results).toHaveLength(testCase.hardMax);
  });
});

describe("DeepSeek 实际出站与本地候选", () => {
  it("raw：显式调低/配置保护上限作用于 count 与本地截断，不额外翻页", async () => {
    {
      const { calls } = installFetch(() => jsonResponse(rawResponse(20)));
      const result = await searchDeepseek(deepseekCtx("raw", 8), 3);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(calls).toHaveLength(1);
      expect(bodyOf(calls[0]!)).toMatchObject({ query: "recall query", count: 3, need_content: false });
      expect(result.results).toHaveLength(3);
    }

    {
      const { calls } = installFetch(() => jsonResponse(rawResponse(20)));
      const result = await searchDeepseek(deepseekCtx("raw", 8), 20);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(calls).toHaveLength(1);
      expect(bodyOf(calls[0]!).count).toBe(8);
      expect(result.results).toHaveLength(8);
    }
  });

  it("raw：客户端硬上限 50 同时约束 count 与本地候选", async () => {
    const { calls } = installFetch(() => jsonResponse(rawResponse(70)));
    const result = await searchDeepseek(deepseekCtx("raw", 80), 100);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);
    expect(bodyOf(calls[0]!).count).toBe(50);
    expect(result.results).toHaveLength(50);
  });

  it("harness：出站不新增 count 参数，解析后的数量只约束本地候选，不额外调用", async () => {
    {
      const { calls } = installFetch(() => jsonResponse(harnessResponse(20)));
      const result = await searchDeepseek(deepseekCtx("harness", 8), 3);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(calls).toHaveLength(1);
      const body = bodyOf(calls[0]!);
      expect(body).not.toHaveProperty("count");
      expect(body).not.toHaveProperty("max_uses");
      expect(body).toMatchObject({
        tools: [{ type: "deepseek_web_search", name: "deepseek_web_search" }],
      });
      expect(result.results).toHaveLength(3);
    }

    {
      const { calls } = installFetch(() => jsonResponse(harnessResponse(20)));
      const result = await searchDeepseek(deepseekCtx("harness", 8), 20);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(calls).toHaveLength(1);
      const body = bodyOf(calls[0]!);
      expect(body).not.toHaveProperty("count");
      expect(body).not.toHaveProperty("max_uses");
      expect(result.results).toHaveLength(8);
    }
  });

  it("harness：客户端硬上限 50 约束本地候选且不改变出站请求结构", async () => {
    const { calls } = installFetch(() => jsonResponse(harnessResponse(70)));
    const result = await searchDeepseek(deepseekCtx("harness", 80), 100);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(1);
    const body = bodyOf(calls[0]!);
    expect(body).not.toHaveProperty("count");
    expect(body).not.toHaveProperty("max_uses");
    expect(result.results).toHaveLength(50);
  });
});
