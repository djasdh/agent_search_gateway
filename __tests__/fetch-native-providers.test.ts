import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSecrets, defaultSettings } from "../src/settings/index.js";
import {
  nativeFetchProviders,
  type NativeFetchProvider,
  type NativeFetchResult,
} from "../src/fetch/providers/native.js";
import { makeFetchStub, type FetchCall } from "./helpers/network.js";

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

function installFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const stub = makeFetchStub(handler);
  vi.stubGlobal("fetch", stub.fetch);
  return stub;
}

function providerOf(providers: NativeFetchProvider[], id: string): NativeFetchProvider {
  const provider = providers.find((item) => item.id === id);
  if (!provider) throw new Error(`missing provider ${id}`);
  return provider;
}

function expectOk(result: NativeFetchResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`期望成功，实际失败：${result.message}`);
  return result;
}

function expectFail(result: NativeFetchResult) {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("期望失败结果");
  return result;
}

type VendorPatch = { enabled?: boolean; timeout_ms?: number };

function applyVendorPatch(
  settings: ReturnType<typeof defaultSettings>,
  vendor: "tavily" | "firecrawl",
  patch: VendorPatch | undefined,
): void {
  if (!patch) return;
  if (patch.enabled !== undefined) settings.fetch[vendor].enabled = patch.enabled;
  if (patch.timeout_ms !== undefined) settings.fetch[vendor].timeout_ms = patch.timeout_ms;
}

function configured(overrides: {
  tavily?: VendorPatch;
  firecrawl?: VendorPatch;
  max_bytes?: number;
}) {
  const settings = defaultSettings();
  applyVendorPatch(settings, "tavily", overrides.tavily);
  applyVendorPatch(settings, "firecrawl", overrides.firecrawl);
  if (overrides.max_bytes !== undefined) settings.fetch.max_bytes = overrides.max_bytes;
  return settings;
}

function secretsWith(vendor: "tavily" | "firecrawl", key: string) {
  const secrets = defaultSecrets();
  secrets.search[vendor].api_key = key;
  return secrets;
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const key of [
    "TAVILY_API_KEY",
    "FIRECRAWL_API_KEY",
    "ASG_TEST_TAVILY_KEY",
    "ASG_TEST_FIRECRAWL_KEY",
  ]) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
});

describe("nativeFetchProviders 元数据与配置", () => {
  it("默认关闭、无密钥不可用、顺序与 id 固定、超时取各自 fetch 配置", () => {
    const providers = nativeFetchProviders(defaultSettings(), defaultSecrets());
    expect(providers.map((p) => p.id)).toEqual(["native:tavily", "native:firecrawl"]);
    expect(providers.map((p) => p.enabled)).toEqual([false, false]);
    expect(providers.map((p) => p.available)).toEqual([false, false]);
    expect(providers.map((p) => p.timeoutMs)).toEqual([5000, 5000]);
    expect(providers.every((p) => p.displayName.length > 0)).toBe(true);
  });

  it("独立开关与 timeout_ms 互不影响", () => {
    const settings = configured({
      tavily: { enabled: true, timeout_ms: 1234 },
      firecrawl: { enabled: false, timeout_ms: 2345 },
    });
    const providers = nativeFetchProviders(settings, defaultSecrets());
    expect(providerOf(providers, "native:tavily")).toMatchObject({
      enabled: true,
      timeoutMs: 1234,
    });
    expect(providerOf(providers, "native:firecrawl")).toMatchObject({
      enabled: false,
      timeoutMs: 2345,
    });
  });

  it("复用 secrets.search.<厂商>.api_key 的 env: 引用与标准环境变量", () => {
    process.env.ASG_TEST_TAVILY_KEY = "tvly-from-ref";
    process.env.FIRECRAWL_API_KEY = "fc-from-env";
    const providers = nativeFetchProviders(
      configured({}),
      secretsWith("tavily", "env:ASG_TEST_TAVILY_KEY"),
    );
    expect(providerOf(providers, "native:tavily").available).toBe(true);
    expect(providerOf(providers, "native:firecrawl").available).toBe(true);

    delete process.env.ASG_TEST_TAVILY_KEY;
    delete process.env.TAVILY_API_KEY;
    expect(
      providerOf(nativeFetchProviders(configured({}), defaultSecrets()), "native:tavily").available,
    ).toBe(false);
    process.env.TAVILY_API_KEY = "tvly-env";
    expect(
      providerOf(nativeFetchProviders(configured({}), defaultSecrets()), "native:tavily").available,
    ).toBe(true);
  });

  it("缺少 API Key 时 fetch 返回鉴权错误且不发起请求", async () => {
    const { calls } = installFetch(() => jsonResponse({}));
    const providers = nativeFetchProviders(configured({ tavily: { enabled: true } }), defaultSecrets());
    const result = expectFail(
      await providerOf(providers, "native:tavily").fetch(new URL("https://example.com"), signal()),
    );
    expect(calls).toHaveLength(0);
    expect(result.code).toBe("FETCH_HTTP_STATUS");
    expect(result.error).toMatchObject({
      kind: "auth",
      category: "authentication",
      retryable: false,
      source: "native:tavily",
    });
  });
});

describe("Tavily Extract 真实协议正反例", () => {
  it("POST /extract：Bearer、basic 单 URL markdown、include_usage 与 billing credits", async () => {
    const apiKey = "tvly-super-secret-abc";
    const { calls } = installFetch(() =>
      jsonResponse({
        results: [
          {
            url: "https://example.com/a?x=1",
            raw_content: "# Hello\n\n正文内容",
          },
        ],
        failed_results: [],
        usage: { credits: 0.2 },
      }),
    );
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true } }),
      secretsWith("tavily", apiKey),
    );
    const result = expectOk(
      await providerOf(providers, "native:tavily").fetch(
        new URL("https://example.com/a?x=1"),
        signal(),
      ),
    );
    expect(result.text).toBe("# Hello\n\n正文内容");
    expect(result.billing).toEqual({ usage: [{ unit: "credits", amount: 0.2 }] });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe("https://api.tavily.com/extract");
    expect(call.init.method).toBe("POST");
    expect(call.init.redirect).toBe("error");
    expect(headersOf(call).authorization).toBe(`Bearer ${apiKey}`);
    expect(headersOf(call)["content-type"]).toBe("application/json");
    expect(bodyOf(call)).toEqual({
      urls: "https://example.com/a?x=1",
      extract_depth: "basic",
      format: "markdown",
      include_usage: true,
    });
    expect(JSON.stringify(calls)).not.toContain("api.tavily.com/search");
  });

  it("按 results[].url 匹配单 URL；缺失 usage 时不伪造 credits", async () => {
    installFetch(() =>
      jsonResponse({
        results: [
          { url: "https://other.example/", raw_content: "other" },
          { url: "https://example.com/target", raw_content: "target content" },
        ],
      }),
    );
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true } }),
      secretsWith("tavily", "tvly-key"),
    );
    const result = expectOk(
      await providerOf(providers, "native:tavily").fetch(
        new URL("https://example.com/target"),
        signal(),
      ),
    );
    expect(result.text).toBe("target content");
    expect(result.billing).toBeUndefined();
  });

  it("返回字节上限按 UTF-8 字符边界截断", async () => {
    installFetch(() => jsonResponse({ results: [{ raw_content: "a你b" }] }));
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true }, max_bytes: 4 }),
      secretsWith("tavily", "tvly-key"),
    );
    const result = expectOk(
      await providerOf(providers, "native:tavily").fetch(new URL("https://example.com"), signal()),
    );
    expect(result.text).toBe("a你");
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(4);
  });

  it("HTTP 432/433 明确为额度耗尽；429 仅在 Retry-After 存在时给出 retryAfterMs", async () => {
    let response = jsonResponse({ detail: { error: "plan usage limit" } }, 432);
    installFetch(() => response);
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true } }),
      secretsWith("tavily", "tvly-key"),
    );
    const tavily = providerOf(providers, "native:tavily");
    const quota = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(quota.error).toMatchObject({
      status: 432,
      category: "quota_exhausted",
      quotaExhausted: true,
      retryable: false,
    });

    response = jsonResponse({ detail: { error: "paygo limit" } }, 433);
    const paygo = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(paygo.error).toMatchObject({ status: 433, quotaExhausted: true, category: "quota_exhausted" });

    response = jsonResponse({ detail: { error: "slow down" } }, 429, { "Retry-After": "7" });
    const limited = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(limited.error).toMatchObject({
      status: 429,
      category: "rate_limited",
      retryAfterMs: 7000,
      retryable: true,
    });
    expect(limited.error?.quotaExhausted).not.toBe(true);

    response = jsonResponse({ detail: { error: "slow down" } }, 429);
    const limitedNoHeader = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(limitedNoHeader.error?.category).toBe("rate_limited");
    expect(limitedNoHeader.error?.retryAfterMs).toBeUndefined();
  });

  it("HTTP 200 但 results 为空/failed_results 失败或 raw_content 为空都返回错误", async () => {
    let response = jsonResponse({
      results: [],
      failed_results: [{ url: "https://example.com", error: "Failed to retrieve content" }],
      usage: { credits: 0 },
    });
    installFetch(() => response);
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true } }),
      secretsWith("tavily", "tvly-key"),
    );
    const tavily = providerOf(providers, "native:tavily");

    const failed = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(failed.error?.status).toBe(200);
    expect(failed.message).toContain("Failed to retrieve content");
    expect(failed.billing).toMatchObject({ usage: [{ unit: "credits", amount: 0 }] });

    response = jsonResponse({ results: [{ url: "https://example.com", raw_content: "   " }] });
    const empty = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(empty.error).toMatchObject({ status: 200, category: "invalid_response", retryable: false });
    expect(empty.message).toContain("空内容");

    response = jsonResponse({ results: "not-array" });
    const malformed = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(malformed.error?.category).toBe("invalid_response");
  });

  it("鉴权失败与网络错误不泄漏凭据；HTTP 200 业务错误也不泄漏", async () => {
    const apiKey = "tvly-leak-me-123";
    let response = jsonResponse(
      { detail: { error: `Unauthorized for ${apiKey} Bearer ${apiKey}` } },
      401,
    );
    installFetch(() => response);
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true } }),
      secretsWith("tavily", apiKey),
    );
    const tavily = providerOf(providers, "native:tavily");

    const auth = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(auth.code).toBe("FETCH_HTTP_STATUS");
    expect(auth.error).toMatchObject({ kind: "auth", category: "authentication", status: 401 });
    expect(auth.message).not.toContain(apiKey);
    expect(JSON.stringify(auth)).not.toContain(apiKey);

    response = jsonResponse(
      { results: [], failed_results: [{ error: `extract failed with ${apiKey}` }] },
      200,
    );
    const business = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(business.message).not.toContain(apiKey);
    expect(JSON.stringify(business)).not.toContain(apiKey);

    installFetch(() => {
      throw new Error(`socket error with ${apiKey}`);
    });
    const network = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(network.code).toBe("FETCH_NETWORK");
    expect(network.error).toMatchObject({ kind: "network", category: "network", retryable: true });
    expect(JSON.stringify(network)).not.toContain(apiKey);
  });

  it("拒绝带凭据或非 http/https 的 URL，不发请求", async () => {
    const { calls } = installFetch(() => jsonResponse({ results: [{ raw_content: "x" }] }));
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true } }),
      secretsWith("tavily", "tvly-key"),
    );
    const tavily = providerOf(providers, "native:tavily");

    const creds = expectFail(
      await tavily.fetch(new URL("https://user:pass@example.com/a"), signal()),
    );
    expect(creds.code).toBe("FETCH_INVALID_URL");
    expect(creds.message).not.toContain("pass");

    const ftp = expectFail(await tavily.fetch(new URL("ftp://example.com/a"), signal()));
    expect(ftp.code).toBe("FETCH_INVALID_URL");
    expect(calls).toHaveLength(0);
  });

  it("尊重调用方取消与内部超时", async () => {
    const { calls } = installFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const abort = () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          };
          if (init.signal?.aborted) abort();
          else init.signal?.addEventListener("abort", abort, { once: true });
        }),
    );
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true, timeout_ms: 25 } }),
      secretsWith("tavily", "tvly-key"),
    );
    const tavily = providerOf(providers, "native:tavily");

    const controller = new AbortController();
    const pending = tavily.fetch(new URL("https://example.com"), controller.signal);
    controller.abort();
    const canceled = expectFail(await pending);
    expect(canceled.code).toBe("FETCH_TIMEOUT");
    expect(canceled.error?.category).toBe("cancelled");
    expect(canceled.error?.retryable).toBe(false);
    expect(calls).toHaveLength(1);

    const timedOut = expectFail(await tavily.fetch(new URL("https://example.com"), signal()));
    expect(timedOut.code).toBe("FETCH_TIMEOUT");
    expect(timedOut.error?.category).toBe("timeout");
    expect(timedOut.error?.retryable).toBe(true);
  });
});

describe("Firecrawl v2 Scrape 真实协议正反例", () => {
  it("POST /v2/scrape：Bearer、单 URL markdown、解析 success/data 与 creditsUsed", async () => {
    const apiKey = "fc-super-secret-xyz";
    const { calls } = installFetch(() =>
      jsonResponse({
        success: true,
        data: {
          markdown: "# Firecrawl\n\n正文",
          metadata: { statusCode: 200, sourceURL: "https://example.com/page" },
        },
        creditsUsed: 1,
      }),
    );
    const providers = nativeFetchProviders(
      configured({ firecrawl: { enabled: true } }),
      secretsWith("firecrawl", apiKey),
    );
    const result = expectOk(
      await providerOf(providers, "native:firecrawl").fetch(
        new URL("https://example.com/page"),
        signal(),
      ),
    );
    expect(result.text).toBe("# Firecrawl\n\n正文");
    // Scrape 官方响应 schema 未声明 creditsUsed，不提取未声明用量。
    expect(result.billing).toBeUndefined();

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.url).toBe("https://api.firecrawl.dev/v2/scrape");
    expect(call.init.method).toBe("POST");
    expect(call.init.redirect).toBe("error");
    expect(headersOf(call).authorization).toBe(`Bearer ${apiKey}`);
    expect(headersOf(call)["content-type"]).toBe("application/json");
    expect(bodyOf(call)).toEqual({
      url: "https://example.com/page",
      formats: ["markdown"],
    });
  });

  it("304 视为干净页面；字节上限截断且不伪造 billing", async () => {
    let response = jsonResponse({
      success: true,
      data: { markdown: "a你b", metadata: { statusCode: 304 } },
    });
    installFetch(() => response);
    const providers = nativeFetchProviders(
      configured({ firecrawl: { enabled: true }, max_bytes: 4 }),
      secretsWith("firecrawl", "fc-key"),
    );
    const firecrawl = providerOf(providers, "native:firecrawl");

    const result = expectOk(
      await firecrawl.fetch(new URL("https://example.com/page"), signal()),
    );
    expect(result.text).toBe("a你");
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(4);
    expect(result.billing).toBeUndefined();

    response = jsonResponse({ success: true, data: { markdown: "ok" } });
    const noMetadata = expectOk(
      await firecrawl.fetch(new URL("https://example.com/page"), signal()),
    );
    expect(noMetadata.text).toBe("ok");
  });

  it("HTTP 402/额度码为 quota_exhausted；429 仅在 Retry-After 存在时报告 retryAfterMs；5xx 可重试", async () => {
    let response = jsonResponse(
      {
        success: false,
        error: "Payment Required: Insufficient credits",
        code: "insufficient_credits",
      },
      402,
    );
    installFetch(() => response);
    const providers = nativeFetchProviders(
      configured({ firecrawl: { enabled: true } }),
      secretsWith("firecrawl", "fc-key"),
    );
    const firecrawl = providerOf(providers, "native:firecrawl");

    const quota = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(quota.error).toMatchObject({
      status: 402,
      category: "quota_exhausted",
      quotaExhausted: true,
      retryable: false,
    });

    response = jsonResponse({ error: "Rate limit exceeded" }, 429, { "Retry-After": "3" });
    const limited = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(limited.error).toMatchObject({
      status: 429,
      category: "rate_limited",
      retryAfterMs: 3000,
      retryable: true,
    });

    response = jsonResponse({ error: "Rate limit exceeded" }, 429);
    const limitedNoHeader = expectFail(
      await firecrawl.fetch(new URL("https://example.com"), signal()),
    );
    expect(limitedNoHeader.error?.category).toBe("rate_limited");
    expect(limitedNoHeader.error?.retryAfterMs).toBeUndefined();

    response = jsonResponse({ success: false, error: "Internal Server Error", code: "UNKNOWN_ERROR" }, 500);
    const unavailable = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(unavailable.error).toMatchObject({
      status: 500,
      category: "unavailable",
      retryable: true,
      upstreamCode: "UNKNOWN_ERROR",
    });
  });

  it("HTTP 200 业务失败（success=false）或空 markdown/非 JSON 返回错误", async () => {
    let response = jsonResponse(
      { success: false, error: "Insufficient credits", code: "insufficient_credits" },
      200,
    );
    installFetch(() => response);
    const providers = nativeFetchProviders(
      configured({ firecrawl: { enabled: true } }),
      secretsWith("firecrawl", "fc-key"),
    );
    const firecrawl = providerOf(providers, "native:firecrawl");

    const business = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(business.error).toMatchObject({
      status: 200,
      category: "quota_exhausted",
      quotaExhausted: true,
      upstreamCode: "insufficient_credits",
    });

    response = jsonResponse({ success: true, data: { markdown: "" } });
    const empty = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(empty.error).toMatchObject({
      status: 200,
      category: "invalid_response",
      retryable: false,
    });
    expect(empty.message).toContain("空内容");

    response = jsonResponse({ success: true, data: {} });
    const missing = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(missing.error?.category).toBe("invalid_response");

    response = new Response("not json", { status: 200 });
    const badJson = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(badJson.error).toMatchObject({
      kind: "invalid",
      category: "protocol_error",
      status: 200,
    });
  });

  it("目标页面 statusCode 非 2xx/304 时返回错误，并脱敏 metadata.error", async () => {
    const apiKey = "fc-leak-me-456";
    installFetch(() =>
      jsonResponse({
        success: true,
        data: {
          markdown: "404 page",
          metadata: { statusCode: 404, error: `missing page ${apiKey}` },
        },
      }),
    );
    const providers = nativeFetchProviders(
      configured({ firecrawl: { enabled: true } }),
      secretsWith("firecrawl", apiKey),
    );
    const result = expectFail(
      await providerOf(providers, "native:firecrawl").fetch(
        new URL("https://example.com/missing"),
        signal(),
      ),
    );
    expect(result.error).toMatchObject({
      status: 404,
      category: "unknown",
      retryable: false,
    });
    expect(result.message).toContain("HTTP 404");
    expect(JSON.stringify(result)).not.toContain(apiKey);
  });

  it("鉴权失败、业务错误与网络错误都不泄漏密钥；拒绝非法 URL", async () => {
    const apiKey = "fc-super-secret-leak";
    let response = jsonResponse(
      { success: false, error: `Unauthorized: Invalid token ${apiKey}` },
      401,
    );
    installFetch(() => response);
    const providers = nativeFetchProviders(
      configured({ firecrawl: { enabled: true } }),
      secretsWith("firecrawl", apiKey),
    );
    const firecrawl = providerOf(providers, "native:firecrawl");

    const auth = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(auth.code).toBe("FETCH_HTTP_STATUS");
    expect(auth.error).toMatchObject({ kind: "auth", category: "authentication", status: 401 });
    expect(JSON.stringify(auth)).not.toContain(apiKey);

    response = jsonResponse(
      { success: false, error: `bad request ${apiKey}`, code: apiKey },
      400,
    );
    const bad = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(bad.error).toMatchObject({ kind: "api", category: "unknown", status: 400 });
    expect(JSON.stringify(bad)).not.toContain(apiKey);

    installFetch(() => {
      throw new Error(`connect failed ${apiKey}`);
    });
    const network = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(network.code).toBe("FETCH_NETWORK");
    expect(network.error).toMatchObject({ kind: "network", category: "network", retryable: true });
    expect(JSON.stringify(network)).not.toContain(apiKey);

    const { calls } = installFetch(() => jsonResponse({}));
    const creds = expectFail(
      await firecrawl.fetch(new URL("https://u:p@example.com"), signal()),
    );
    expect(creds.code).toBe("FETCH_INVALID_URL");
    const fileUrl = expectFail(await firecrawl.fetch(new URL("file:///tmp/a"), signal()));
    expect(fileUrl.code).toBe("FETCH_INVALID_URL");
    expect(calls).toHaveLength(0);
  });

  it("尊重调用方取消与内部超时", async () => {
    const { calls } = installFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const abort = () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          };
          if (init.signal?.aborted) abort();
          else init.signal?.addEventListener("abort", abort, { once: true });
        }),
    );
    const providers = nativeFetchProviders(
      configured({ firecrawl: { enabled: true, timeout_ms: 25 } }),
      secretsWith("firecrawl", "fc-key"),
    );
    const firecrawl = providerOf(providers, "native:firecrawl");

    const controller = new AbortController();
    const pending = firecrawl.fetch(new URL("https://example.com"), controller.signal);
    controller.abort();
    const canceled = expectFail(await pending);
    expect(canceled.code).toBe("FETCH_TIMEOUT");
    expect(canceled.error?.category).toBe("cancelled");
    expect(calls).toHaveLength(1);

    const timedOut = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(timedOut.code).toBe("FETCH_TIMEOUT");
    expect(timedOut.error).toMatchObject({ category: "timeout", retryable: true });
  });
});

describe("错误脱敏与响应读取上限", () => {
  it("非 JSON 的原始 HTML 错误正文不进入用户错误", async () => {
    installFetch(
      () =>
        new Response("<html><body>RAW-UPSTREAM-BODY-SECRET</body></html>", {
          status: 500,
          headers: { "Content-Type": "text/html" },
        }),
    );
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true }, firecrawl: { enabled: true } }),
      secretsWith("firecrawl", "fc-key"),
    );
    const firecrawl = providerOf(providers, "native:firecrawl");
    const result = expectFail(await firecrawl.fetch(new URL("https://example.com"), signal()));
    expect(result.error?.status).toBe(500);
    expect(result.message).not.toContain("RAW-UPSTREAM-BODY-SECRET");
    expect(result.message).not.toContain("<html>");
  });

  it("超过响应字节上限时取消读取并返回 FETCH_TOO_LARGE", async () => {
    installFetch(
      () =>
        new Response("{}", {
          status: 200,
          headers: { "Content-Type": "application/json", "Content-Length": "99999999" },
        }),
    );
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true }, max_bytes: 4 }),
      secretsWith("tavily", "tvly-key"),
    );
    const result = expectFail(
      await providerOf(providers, "native:tavily").fetch(
        new URL("https://example.com"),
        signal(),
      ),
    );
    expect(result.code).toBe("FETCH_TOO_LARGE");
    expect(result.error?.upstreamCode).toBe("RESPONSE_TOO_LARGE");
    expect(result.message).toContain("超过大小上限");
  });

  it("无 Content-Length 的超大响应按 truncated 映射超限；无 body 的真实 Response 视为空体", async () => {
    let response = new Response("x".repeat(1_100_000), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    installFetch(() => response);
    const providers = nativeFetchProviders(
      configured({ tavily: { enabled: true }, max_bytes: 4 }),
      secretsWith("tavily", "tvly-key"),
    );
    const tavily = providerOf(providers, "native:tavily");

    const large = expectFail(
      await tavily.fetch(new URL("https://example.com"), signal()),
    );
    expect(large.code).toBe("FETCH_TOO_LARGE");
    expect(large.error?.upstreamCode).toBe("RESPONSE_TOO_LARGE");

    response = new Response(null, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    const empty = expectFail(
      await tavily.fetch(new URL("https://example.com"), signal()),
    );
    expect(empty.error?.category).toBe("protocol_error");
    expect(empty.message).not.toContain("超过大小上限");
  });
});
