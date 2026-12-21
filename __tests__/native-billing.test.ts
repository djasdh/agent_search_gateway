import { afterEach, describe, expect, it, vi } from "vitest";
import {
  nativeSearch,
  type NativeSearchError,
  type NativeSearchOptions,
} from "../src/engines/native-clients.js";
import type { GatewaySearchResult } from "../src/engines/provider.js";
import { makeFetchStub, type FetchCall } from "./helpers/network.js";

function installFetchStub(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const stub = makeFetchStub(handler);
  vi.stubGlobal("fetch", stub.fetch);
  return stub;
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

function bodyOf(call: FetchCall): Record<string, unknown> {
  return call.init.body ? (JSON.parse(String(call.init.body)) as Record<string, unknown>) : {};
}

function expectSuccess(result: GatewaySearchResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`期望成功结果，实际：${result.error.message}`);
  return result;
}

function expectFailure(result: GatewaySearchResult): NativeSearchError {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("期望失败结果");
  return result.error as NativeSearchError;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("原生搜索实际计量映射", () => {
  it("Exa：读取官方 costDollars.total 为 USD 估算费用，缺失/非法保持未知", async () => {
    const { calls } = installFetchStub(() =>
      jsonResponse({
        results: [{ url: "https://exa.example/a", title: "A", highlights: ["hit"] }],
        costDollars: { total: 0.008, search: { neural: 0.007 }, contents: { highlights: 0.001 } },
      }),
    );
    const res = expectSuccess(await nativeSearch("exa", "q", options()));
    expect(res.billing).toEqual({
      cost: { currency: "USD", amount: 0.008, estimated: true },
    });
    expect(bodyOf(calls[0])).toMatchObject({ type: "auto" });

    // 显式 0 保留；不伪造其他字段作为 total。
    installFetchStub(() => jsonResponse({ results: [], costDollars: { total: 0 } }));
    expect(expectSuccess(await nativeSearch("exa", "q", options())).billing).toEqual({
      cost: { currency: "USD", amount: 0, estimated: true },
    });

    installFetchStub(() => jsonResponse({ results: [], costDollars: { search: { neural: 5 } } }));
    const missing = expectSuccess(await nativeSearch("exa", "q", options()));
    expect(missing.billing).toBeUndefined();

    for (const costDollars of [undefined, null, {}, { total: -1 }, { total: "0.01" }, { total: null }]) {
      installFetchStub(() =>
        jsonResponse({ results: [], ...(costDollars === undefined ? {} : { costDollars }) }),
      );
      const invalid = expectSuccess(await nativeSearch("exa", "q", options()));
      expect(invalid.billing).toBeUndefined();
    }
  });

  it("Firecrawl：读取顶层 creditsUsed 为 usage credits，缺失/非法保持未知", async () => {
    installFetchStub(() =>
      jsonResponse({
        success: true,
        data: { web: [{ url: "https://fc.example/a", title: "A", description: "d" }] },
        creditsUsed: 2,
      }),
    );
    const res = expectSuccess(await nativeSearch("firecrawl", "q", options()));
    expect(res.billing).toEqual({ usage: [{ unit: "credits", amount: 2 }] });

    installFetchStub(() => jsonResponse({ success: true, data: { web: [] }, creditsUsed: 0 }));
    expect(expectSuccess(await nativeSearch("firecrawl", "q", options())).billing).toEqual({
      usage: [{ unit: "credits", amount: 0 }],
    });

    for (const creditsUsed of [undefined, null, -1, 1.5, "2"]) {
      installFetchStub(() =>
        jsonResponse({
          success: true,
          data: { web: [] },
          ...(creditsUsed === undefined ? {} : { creditsUsed }),
        }),
      );
      const invalid = expectSuccess(await nativeSearch("firecrawl", "q", options()));
      expect(invalid.billing).toBeUndefined();
    }
  });

  it("Tavily：请求携带 include_usage，响应 usage.credits 映射为 usage credits，缺失/非法保持未知", async () => {
    const { calls } = installFetchStub(() =>
      jsonResponse({
        results: [{ url: "https://tv.example/a", title: "A", content: "c" }],
        usage: { credits: 1 },
      }),
    );
    const res = expectSuccess(await nativeSearch("tavily", "q", options()));
    expect(bodyOf(calls[0])).toMatchObject({ include_usage: true, search_depth: "basic" });
    expect(res.billing).toEqual({ usage: [{ unit: "credits", amount: 1 }] });

    installFetchStub(() => jsonResponse({ results: [], usage: { credits: 0 } }));
    expect(expectSuccess(await nativeSearch("tavily", "q", options())).billing).toEqual({
      usage: [{ unit: "credits", amount: 0 }],
    });

    for (const usage of [undefined, null, {}, { credits: -1 }, { credits: "1" }, { credits: null }]) {
      installFetchStub(() =>
        jsonResponse({ results: [], ...(usage === undefined ? {} : { usage }) }),
      );
      const invalid = expectSuccess(await nativeSearch("tavily", "q", options()));
      expect(invalid.billing).toBeUndefined();
    }
  });
});

describe("额度与限流仅按官方证据判定", () => {
  it("402/429 消息关键词不推断 quota_exhausted；Retry-After 仅来自响应头", async () => {
    installFetchStub(() =>
      jsonResponse({ error: "quota exhausted: insufficient credits" }, 402),
    );
    const exa = expectFailure(await nativeSearch("exa", "q", options()));
    expect(exa).toMatchObject({ category: "unknown", status: 402 });
    expect(exa.quotaExhausted).not.toBe(true);
    expect(exa.retryAfterMs).toBeUndefined();

    installFetchStub(() =>
      jsonResponse({ success: false, code: "BAD_REQUEST", error: "quota exhausted: insufficient credits" }, 200),
    );
    const firecrawl = expectFailure(await nativeSearch("firecrawl", "q", options()));
    expect(firecrawl).toMatchObject({ category: "unknown", status: 200, upstreamCode: "BAD_REQUEST" });
    expect(firecrawl.quotaExhausted).not.toBe(true);

    installFetchStub(() =>
      jsonResponse({ detail: { error: "quota exhausted: No more credits" } }, 429, {
        "Retry-After": "4",
      }),
    );
    const tavily = expectFailure(await nativeSearch("tavily", "q", options()));
    expect(tavily).toMatchObject({
      category: "rate_limited",
      status: 429,
      retryAfterMs: 4000,
      retryable: true,
    });
    expect(tavily.quotaExhausted).not.toBe(true);
  });

  it("官方协议状态/明确错误码证据映射 quota_exhausted", async () => {
    for (const tag of ["NO_MORE_CREDITS", "API_KEY_BUDGET_EXCEEDED", "TEAM_BUDGET_EXCEEDED"]) {
      installFetchStub(() => jsonResponse({ error: "No more credits", tag }, 402));
      expect(expectFailure(await nativeSearch("exa", "q", options()))).toMatchObject({
        category: "quota_exhausted",
        upstreamCode: tag,
        quotaExhausted: true,
      });
    }

    installFetchStub(() =>
      jsonResponse({ detail: { error: "plan usage limit exceeded" } }, 432),
    );
    expect(expectFailure(await nativeSearch("tavily", "q", options()))).toMatchObject({
      category: "quota_exhausted",
      quotaExhausted: true,
    });

    installFetchStub(() =>
      jsonResponse({ success: false, code: "insufficient_credits", error: "Insufficient credits" }, 402),
    );
    expect(expectFailure(await nativeSearch("firecrawl", "q", options()))).toMatchObject({
      category: "quota_exhausted",
      upstreamCode: "insufficient_credits",
      quotaExhausted: true,
    });

    // HTTP 200 业务拒绝仍按真实错误码保留额度耗尽证据。
    installFetchStub(() =>
      jsonResponse({ success: false, code: "insufficient_credits", error: "Insufficient credits" }, 200),
    );
    expect(expectFailure(await nativeSearch("firecrawl", "q", options()))).toMatchObject({
      category: "quota_exhausted",
      status: 200,
      upstreamCode: "insufficient_credits",
      quotaExhausted: true,
    });
  });

  it("无关支付/策略失败（含 payment/billing/credit 子串）不推断额度耗尽", async () => {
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
      [402, "INSUFFICIENT_CREDITS"],
    ] as const) {
      installFetchStub(() => jsonResponse({ success: false, code, error: "rejected" }, status));
      const err = expectFailure(await nativeSearch("firecrawl", "q", options()));
      expect(err.status).toBe(status);
      expect(err.upstreamCode).toBe(code);
      expect(err.category).not.toBe("quota_exhausted");
      expect(err.quotaExhausted).not.toBe(true);
    }
  });
});
