import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  EngineProvider,
  EngineProviderContext,
  GatewaySearchResult,
  SourceSearchOptions,
} from "../src/engines/provider.js";
import { zhihuProvider, zhihuWebProvider } from "../src/engines/providers/native.js";
import { hangUntilAbort, makeFetchStub, type FetchCall } from "./helpers/network.js";

const API_KEY = "zhihu-quota-test-key";
const QUOTA_HINT = /配置|quota\.limit|secrets\.yaml/i;

interface QuotaError {
  category?: string;
  quotaExhausted?: boolean;
  retryable?: boolean;
  status?: number;
  message: string;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function quotaBody(apiId: string, remaining: unknown, extras: unknown[] = []): unknown {
  return {
    Code: 0,
    Message: "success",
    Data: [
      ...extras,
      { APIID: apiId, APIName: apiId, TotalQuota: 100, TotalUsed: 1, RemainingQuota: remaining },
    ],
  };
}

function businessBody(): unknown {
  return {
    Code: 0,
    Message: "success",
    Data: {
      Items: [
        {
          Url: "https://www.zhihu.com/question/1/answer/2",
          Title: "Zhihu Hit",
          ContentText: "content",
          EditTime: 1767323045,
        },
      ],
    },
  };
}

function zhihuCtx(
  source: "zhihu" | "zhihu-web",
  options: { quota?: unknown; enabled?: boolean; apiKey?: string } = {},
): EngineProviderContext {
  const enabled = options.enabled ?? true;
  const zhihu: Record<string, unknown> = {
    timeout_ms: 1000,
    site: { enabled: enabled && source === "zhihu", limit: 10 },
    web: { enabled: enabled && source === "zhihu-web", limit: 20 },
  };
  if (options.quota !== undefined) zhihu.quota = options.quota;
  return {
    config: { search: { zhihu } },
    secrets: {
      search: {
        zhihu: { api_key: options.apiKey ?? API_KEY },
      },
    },
  };
}

function execute(
  provider: EngineProvider,
  ctx: EngineProviderContext,
  query = "zhihu quota query",
  options: Partial<SourceSearchOptions> = {},
): Promise<GatewaySearchResult> {
  if (!provider.runtime) throw new Error(`${provider.id} 缺少 runtime`);
  return provider.runtime.search(query, {
    categories: ["general"],
    signal: new AbortController().signal,
    ...options,
  }, ctx);
}

function expectFailure(result: GatewaySearchResult): QuotaError {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("期望失败结果");
  return result.error as QuotaError;
}

function expectRequestsBilling(result: GatewaySearchResult, amount: 0 | 1): void {
  expect(result.billing).toEqual({ usage: [{ unit: "requests", amount }] });
}

function callHeaders(call: FetchCall): Headers {
  return new Headers(call.init.headers);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("知乎免费额度校验（官方 GET /api/v1/quota）", () => {
  it.each([
    {
      source: "zhihu" as const,
      provider: zhihuProvider,
      apiId: "zhihu_search",
      contentPath: "/api/v1/content/zhihu_search",
    },
    {
      source: "zhihu-web" as const,
      provider: zhihuWebProvider,
      apiId: "global_search",
      contentPath: "/api/v1/content/global_search",
    },
  ])("$source：未配置 quota.limit 时先按 APIID 验证余额，余额>0 才执行业务搜索", async (item) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    const stub = makeFetchStub((url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v1/quota") {
        return json(quotaBody(item.apiId, 1, [
          { APIID: "other_api", RemainingQuota: 0 },
        ]));
      }
      if (parsed.pathname === item.contentPath) return json(businessBody());
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    const result = await execute(item.provider, zhihuCtx(item.source));

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.results).toHaveLength(1);
    expectRequestsBilling(result, 1);
    expect(stub.calls).toHaveLength(2);

    const quotaCall = stub.calls[0]!;
    const quotaUrl = new URL(quotaCall.url);
    expect(quotaCall.init.method).toBe("GET");
    expect(`${quotaUrl.origin}${quotaUrl.pathname}`).toBe(
      "https://developer.zhihu.com/api/v1/quota",
    );
    expect([...quotaUrl.searchParams.keys()]).toEqual(["APIIDs"]);
    expect(quotaUrl.searchParams.get("APIIDs")).toBe(item.apiId);
    const quotaHeaders = callHeaders(quotaCall);
    expect(quotaHeaders.get("authorization")).toBe(`Bearer ${API_KEY}`);
    expect(quotaHeaders.get("x-request-timestamp")).toBe("1767323045");

    const businessCall = stub.calls[1]!;
    expect(new URL(businessCall.url).pathname).toBe(item.contentPath);
    expect(new URL(businessCall.url).searchParams.get("Query")).toBe("zhihu quota query");
  });

  it("RemainingQuota=0 明确额度耗尽：不发起业务请求且返回 quota_exhausted", async () => {
    const stub = makeFetchStub((url) => {
      if (url.includes("/api/v1/quota")) return json(quotaBody("zhihu_search", 0));
      throw new Error(`unexpected business request ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    const result = await execute(zhihuProvider, zhihuCtx("zhihu"));
    const error = expectFailure(result);
    expect(error).toMatchObject({
      category: "quota_exhausted",
      quotaExhausted: true,
      retryable: false,
      status: 200,
    });
    expect(error.message).toContain("已耗尽");
    expect(error.message).not.toMatch(QUOTA_HINT);
    expectRequestsBilling(result, 0);
    expect(stub.calls).toHaveLength(1);
    expect(new URL(stub.calls[0]!.url).pathname).toBe("/api/v1/quota");
  });

  it.each([
    ["空 Data（未接入/查不到额度项）", { Code: 0, Data: [] }],
    ["缺少 RemainingQuota", { Code: 0, Data: [{ APIID: "zhihu_search" }] }],
    ["RemainingQuota 非数字", { Code: 0, Data: [{ APIID: "zhihu_search", RemainingQuota: "1" }] }],
    ["Data 非数组", { Code: 0, Data: {} }],
    ["缺少 Code", { Data: [] }],
  ])("免费余额未知/异常（%s）：跳过业务请求，不伪造耗尽也不提示配置", async (_name, body) => {
    const stub = makeFetchStub((url) => {
      if (url.includes("/api/v1/quota")) return json(body);
      throw new Error(`unexpected business request ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    const result = await execute(zhihuProvider, zhihuCtx("zhihu"));
    const error = expectFailure(result);
    expect(error.quotaExhausted).not.toBe(true);
    expect(error.category).not.toBe("quota_exhausted");
    expect(error.message).not.toMatch(QUOTA_HINT);
    expectRequestsBilling(result, 0);
    expect(stub.calls).toHaveLength(1);
    expect(new URL(stub.calls[0]!.url).pathname).toBe("/api/v1/quota");
  });

  it("额度接口错误/网络失败：传递真实失败且不发起业务请求", async () => {
    const cases: Array<{
      name: string;
      handler: () => Response | Promise<Response>;
      expected: Partial<QuotaError>;
    }> = [
      {
        name: "额度接口 500",
        handler: () => new Response("upstream down", { status: 500 }),
        expected: { category: "unavailable", retryable: true, status: 500 },
      },
      {
        name: "额度接口 401 鉴权失败",
        handler: () => json({ Code: 20001, Message: "Authentication failed" }, 401),
        expected: { category: "authentication", retryable: false, status: 401 },
      },
      {
        name: "额度接口 90001 读取失败",
        handler: () => json({ Code: 90001, Message: "quota data read failed" }, 200),
        expected: { category: "unavailable", retryable: true },
      },
      {
        name: "额度接口网络错误",
        handler: () => Promise.reject(new TypeError("network down")),
        expected: { category: "network", retryable: true },
      },
    ];
    for (const item of cases) {
      const stub = makeFetchStub((url) => {
        if (url.includes("/api/v1/quota")) return item.handler();
        throw new Error(`unexpected business request ${url}`);
      });
      vi.stubGlobal("fetch", stub.fetch);

      const result = await execute(zhihuProvider, zhihuCtx("zhihu"));
      const error = expectFailure(result);
      expect(error, item.name).toMatchObject(item.expected);
      expect(error.quotaExhausted).not.toBe(true);
      expect(error.message).not.toMatch(QUOTA_HINT);
      expectRequestsBilling(result, 0);
      expect(stub.calls, item.name).toHaveLength(1);
      expect(new URL(stub.calls[0]!.url).pathname).toBe("/api/v1/quota");
    }
  });

  it.each([10, -1, 0])("显式 quota.limit=%s 时跳过免费额度查询，直接执行业务搜索", async (limit) => {
    const stub = makeFetchStub((url) => {
      if (url.includes("/content/zhihu_search")) return json(businessBody());
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    const result = await execute(
      zhihuProvider,
      zhihuCtx("zhihu", { quota: { limit, period: "daily", retry_interval: 30 } }),
    );
    expect(result.ok).toBe(true);
    expectRequestsBilling(result, 1);
    expect(stub.calls).toHaveLength(1);
    expect(new URL(stub.calls[0]!.url).pathname).toBe("/api/v1/content/zhihu_search");
  });

  it("仅配置 period/retry_interval 但未设置 quota.limit 时仍需验证免费额度", async () => {
    const stub = makeFetchStub((url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/quota") return json(quotaBody("zhihu_search", 2));
      if (path === "/api/v1/content/zhihu_search") return json(businessBody());
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    const result = await execute(
      zhihuProvider,
      zhihuCtx("zhihu", { quota: { period: "daily", retry_interval: 30 } }),
    );
    expect(result.ok).toBe(true);
    expectRequestsBilling(result, 1);
    expect(stub.calls).toHaveLength(2);
    expect(new URL(stub.calls[0]!.url).pathname).toBe("/api/v1/quota");
  });

  it("额度允许后业务请求未成功不计费：报告 requests:0", async () => {
    const stub = makeFetchStub((url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/quota") return json(quotaBody("zhihu_search", 3));
      if (path === "/api/v1/content/zhihu_search") {
        return new Response("upstream down", { status: 500 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    const result = await execute(zhihuProvider, zhihuCtx("zhihu"));
    const error = expectFailure(result);
    expect(error).toMatchObject({ category: "unavailable", status: 500 });
    expect(error.quotaExhausted).not.toBe(true);
    expectRequestsBilling(result, 0);
    expect(stub.calls).toHaveLength(2);
    expect(new URL(stub.calls[0]!.url).pathname).toBe("/api/v1/quota");
    expect(new URL(stub.calls[1]!.url).pathname).toBe("/api/v1/content/zhihu_search");
  });

  it("按实际执行次数逐次计量：每次业务搜索各触发一次额度验证；发现/能力声明不探测", async () => {
    const ctx = zhihuCtx("zhihu");
    const stub = makeFetchStub((url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/quota") return json(quotaBody("zhihu_search", 2));
      if (path === "/api/v1/content/zhihu_search") return json(businessBody());
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    expect(zhihuProvider.capabilities(ctx).length).toBeGreaterThan(0);
    expect(zhihuProvider.available(ctx)).toBe(true);
    expect(zhihuProvider.enabled?.(ctx)).toBe(true);
    expect(stub.calls).toHaveLength(0);

    const first = await execute(zhihuProvider, ctx, "first");
    const second = await execute(zhihuProvider, ctx, "second");
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expectRequestsBilling(first, 1);
    expectRequestsBilling(second, 1);

    const quotaCalls = stub.calls.filter((call) => new URL(call.url).pathname === "/api/v1/quota");
    const businessCalls = stub.calls.filter(
      (call) => new URL(call.url).pathname === "/api/v1/content/zhihu_search",
    );
    expect(quotaCalls).toHaveLength(2);
    expect(businessCalls).toHaveLength(2);
    expect(stub.calls).toHaveLength(4);
  });

  it("未启用、非法请求或不执行搜索时不查询额度", async () => {
    const stub = makeFetchStub(() => {
      throw new Error("unexpected fetch");
    });
    vi.stubGlobal("fetch", stub.fetch);

    const disabled = zhihuCtx("zhihu", { enabled: false });
    expect(zhihuProvider.enabled?.(disabled)).toBe(false);
    expect(zhihuProvider.capabilities(disabled).length).toBeGreaterThan(0);
    expect(zhihuProvider.available(disabled)).toBe(true);
    expect(stub.calls).toHaveLength(0);

    expect((await execute(zhihuProvider, zhihuCtx("zhihu"), "q", { categories: ["news"] })).ok).toBe(
      false,
    );
    expect((await execute(zhihuProvider, zhihuCtx("zhihu"), "   ")).ok).toBe(false);
    expect((await execute(zhihuProvider, zhihuCtx("zhihu"), "q", { recallLimit: Number.NaN })).ok).toBe(
      false,
    );
    expect((await execute(zhihuProvider, zhihuCtx("zhihu", { apiKey: "" }))).ok).toBe(false);
    expect(stub.calls).toHaveLength(0);
  });

  it("额度校验与业务搜索共用同一 signal：验证期间取消则不发起业务请求", async () => {
    const controller = new AbortController();
    let quotaStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      quotaStarted = resolve;
    });
    const stub = makeFetchStub((url, init) => {
      if (url.includes("/api/v1/quota")) {
        quotaStarted();
        return hangUntilAbort(init.signal);
      }
      throw new Error(`unexpected business request ${url}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    const pending = execute(zhihuProvider, zhihuCtx("zhihu"), "q", {
      signal: controller.signal,
    });
    await started;
    controller.abort();
    const result = await pending;
    const error = expectFailure(result);
    expect(error.category).toBe("cancelled");
    expectRequestsBilling(result, 0);
    expect(stub.calls).toHaveLength(1);
    expect(new URL(stub.calls[0]!.url).pathname).toBe("/api/v1/quota");
  });
});
