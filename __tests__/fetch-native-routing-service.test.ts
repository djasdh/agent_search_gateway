import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NativeFetchProvider,
  NativeFetchResult,
} from "../src/fetch/providers/native.js";
import { createFetchProviderRegistry } from "../src/fetch/plugins/registry.js";
import type { FetchProvider } from "../src/fetch/plugins/types.js";
import { createFetchService } from "../src/fetch/service.js";
import type { Settings } from "../src/settings/index.js";
import { createSourceState, type SourceState } from "../src/sources/state.js";
import { createSilentLogger } from "./helpers/logger.js";
import {
  deepMerge,
  fetchServiceDeps,
  makeSecrets,
  makeSettings,
  type DeepPartial,
} from "./helpers/settings.js";

let server: Server;
let base = "";
let webCalls = 0;
const states: SourceState[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    webCalls += 1;
    if (req.url === "/web-ok") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<html><head><title>Web 页面</title></head><body><article><h1>Web</h1><p>Web 回退正文</p></article></body></html>",
      );
      return;
    }
    if (req.url === "/web-text") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("Web 纯文本");
      return;
    }
    res.writeHead(404, { "content-type": "text/html" });
    res.end("<html><body>not found</body></html>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  webCalls = 0;
});

afterEach(() => {
  for (const state of states.splice(0)) state.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function makeNativeProvider(
  id: string,
  fetchImpl: NativeFetchProvider["fetch"],
  extra: Partial<Omit<NativeFetchProvider, "id" | "fetch">> = {},
): NativeFetchProvider {
  return {
    id,
    displayName: id,
    enabled: true,
    available: true,
    timeoutMs: 1000,
    fetch: fetchImpl,
    ...extra,
  };
}

function makePlugin(
  id: string,
  fetchImpl: FetchProvider["fetch"],
  extra: Partial<FetchProvider> = {},
): FetchProvider {
  return {
    id,
    platform: id,
    displayName: id,
    capabilities: [{ name: "page" }],
    match: () => true,
    fetch: fetchImpl,
    ...extra,
  };
}

function textPluginSuccess(text: string) {
  return {
    ok: true,
    status: 200,
    contentType: "text/plain; charset=utf-8",
    bytes: Buffer.from(text),
  };
}

interface SetupOptions {
  providers?: NativeFetchProvider[];
  overrides?: DeepPartial<Settings>;
  plugins?: FetchProvider[];
  state?: SourceState;
  logger?: ReturnType<typeof createSilentLogger>;
}

function setup(options: SetupOptions = {}) {
  const baseConfig: DeepPartial<Settings> = {
    fetch: {
      timeout_ms: 2000,
      max_bytes: 65536,
      max_download_bytes: 65536,
      block_private_ips: false,
      distribution: 2,
      tavily: { enabled: true, timeout_ms: 1000 },
      firecrawl: { enabled: true, timeout_ms: 1000 },
    },
    browser: { enabled: false },
    flaresolverr: { enabled: false },
  };
  const settings = makeSettings(deepMerge(baseConfig, options.overrides ?? {}));
  const secrets = makeSecrets();
  const state = options.state ?? createSourceState();
  states.push(state);
  const deps = fetchServiceDeps(settings);
  if (options.plugins) {
    deps.plugins.registry = createFetchProviderRegistry(options.plugins);
  }
  deps.native = {
    settings,
    secrets,
    state,
    ...(options.providers ? { providers: options.providers } : {}),
  };
  const svc = createFetchService(deps, options.logger ?? createSilentLogger());
  return { svc, settings, secrets, state };
}

describe("FetchService 商业源真实路由", () => {
  it("无插件匹配时商业源优先成功：返回标准纯正文且不写 Web 缓存", async () => {
    let calls = 0;
    const provider = makeNativeProvider("native:tavily", async () => {
      calls += 1;
      return { ok: true, text: `商业正文 ${calls}` };
    });
    const { svc } = setup({ providers: [provider] });
    const first = await svc.fetch({ url: `${base}/web-ok` });
    const second = await svc.fetch({ url: `${base}/web-ok` });
    expect(first).toEqual({ ok: true, text: "商业正文 1", source: "native:tavily", url: `${base}/web-ok`, offset: 0, next_offset: null, truncated: false });
    expect(second).toEqual({ ok: true, text: "商业正文 2", source: "native:tavily", url: `${base}/web-ok`, offset: 0, next_offset: null, truncated: false });
    expect(calls).toBe(2);
    expect(webCalls).toBe(0);
  });

  it("平台插件优先：插件间回退成功或全失败都不触发商业源与 Web", async () => {
    const nativeFetch = vi.fn<NativeFetchProvider["fetch"]>(async () => ({
      ok: true,
      text: "商业源不应调用",
    }));
    const providers = [makeNativeProvider("native:tavily", nativeFetch)];
    const first = makePlugin("first", async () => ({
      ok: false,
      errorCode: "P1",
      errorMessage: "插件一失败",
    }));
    const second = makePlugin("second", async () => textPluginSuccess("插件二正文"));
    const { svc } = setup({ providers, plugins: [first, second] });

    const auto = await svc.fetch({ url: `${base}/web-ok` });
    expect(auto).toEqual({ ok: true, text: "插件二正文", errorCounts: { P1: 1 }, source: "second", url: `${base}/web-ok`, offset: 0, next_offset: null, truncated: false });
    const explicit = await svc.fetch({ url: `${base}/web-ok`, source: "second" });
    expect(explicit).toEqual({ ok: true, text: "插件二正文", source: "second", url: `${base}/web-ok`, offset: 0, next_offset: null, truncated: false });
    expect(nativeFetch).not.toHaveBeenCalled();
    expect(webCalls).toBe(0);

    const onlyFailing = makePlugin("only", async () => ({
      ok: false,
      errorCode: "ONLY_ERR",
      errorMessage: "插件拒绝",
    }));
    const failSetup = setup({ providers, plugins: [onlyFailing] });
    const failed = await failSetup.svc.fetch({ url: `${base}/web-ok` });
    expect(failed).toMatchObject({ ok: false, code: "ONLY_ERR" });
    expect(nativeFetch).not.toHaveBeenCalled();
    expect(webCalls).toBe(0);
  });

  it("显式 builtin:web 与 web@ 保留直达 Web 路径", async () => {
    const nativeFetch = vi.fn<NativeFetchProvider["fetch"]>(async () => ({
      ok: true,
      text: "商业源不应调用",
    }));
    const { svc } = setup({
      providers: [makeNativeProvider("native:tavily", nativeFetch)],
    });
    const builtin = await svc.fetch({ url: `${base}/web-ok`, source: "builtin:web" });
    expect(builtin.ok).toBe(true);
    expect(builtin.text).toContain("Web 回退正文");
    expect(nativeFetch).not.toHaveBeenCalled();
    expect(webCalls).toBe(1);

    const resolved = await svc.resolve(`web@${base}/web-text`);
    expect(resolved.ok).toBe(true);
    expect(resolved.text).toContain("Web 纯文本");
    expect(nativeFetch).not.toHaveBeenCalled();
    expect(webCalls).toBe(2);
  });

  it("显式 native 精确 id 优先，失败后按序尝试其它商业源并汇总 errorCounts", async () => {
    const order: string[] = [];
    const providers = [
      makeNativeProvider("native:tavily", async () => {
        order.push("native:tavily");
        return { ok: true, text: "Tavily 正文" };
      }),
      makeNativeProvider("native:firecrawl", async () => {
        order.push("native:firecrawl");
        return { ok: false, code: "F_DENIED", message: "Firecrawl 业务拒绝" };
      }),
    ];
    const { svc } = setup({ providers });
    const result = await svc.fetch({
      url: `${base}/web-ok`,
      source: "native:firecrawl",
    });
    expect(result).toEqual({
      ok: true,
      text: "Tavily 正文",
      errorCounts: { F_DENIED: 1 },
      source: "native:tavily",
      url: `${base}/web-ok`,
      offset: 0,
      next_offset: null,
      truncated: false,
    });
    expect(order).toEqual(["native:firecrawl", "native:tavily"]);
    expect(webCalls).toBe(0);
  });

  it("显式 native 业务拒绝且无其它可用源时仍按序回退 Web", async () => {
    const providers = [
      makeNativeProvider("native:firecrawl", async () => ({
        ok: false,
        code: "F_REJECT",
        message: "显式源拒绝",
      })),
      makeNativeProvider("native:tavily", async () => ({ ok: true, text: "不应调用" }), {
        enabled: false,
      }),
    ];
    const { svc } = setup({ providers });
    const result = await svc.fetch({
      url: `${base}/web-ok`,
      source: "native:firecrawl",
    });
    expect(result.ok).toBe(true);
    expect(result.text).toContain("Web 回退正文");
    expect(result.errorCounts).toEqual({ F_REJECT: 1 });
    expect(webCalls).toBe(1);
  });

  it("显式 native 未知、禁用、不可用或额度为零时不出站也不回退", async () => {
    const fetchSpy = vi.fn<NativeFetchProvider["fetch"]>(async () => ({
      ok: true,
      text: "不应出站",
    }));
    const providers = [
      makeNativeProvider("native:tavily", fetchSpy),
      makeNativeProvider("native:firecrawl", fetchSpy, { enabled: false }),
      makeNativeProvider("native:other", fetchSpy, { available: false }),
    ];
    const { svc } = setup({ providers });

    const unknown = await svc.fetch({
      url: `${base}/web-ok`,
      source: "native:missing",
    });
    expect(unknown).toMatchObject({ ok: false, code: "FETCH_SOURCE_INVALID" });
    expect(unknown.text).toContain("未知");
    expect(unknown.text).toContain("native:missing");

    const disabled = await svc.fetch({
      url: `${base}/web-ok`,
      source: "native:firecrawl",
    });
    expect(disabled).toMatchObject({ ok: false, code: "FETCH_SOURCE_INVALID" });
    expect(disabled.text).toContain("禁用");

    const unavailable = await svc.fetch({
      url: `${base}/web-ok`,
      source: "native:other",
    });
    expect(unavailable).toMatchObject({ ok: false, code: "FETCH_SOURCE_INVALID" });
    expect(unavailable.text).toContain("不可用");

    const quotaSetup = setup({
      providers: [makeNativeProvider("native:tavily", fetchSpy)],
      overrides: { fetch: { tavily: { quota: { limit: 0 } } } },
    });
    const noQuota = await quotaSetup.svc.fetch({
      url: `${base}/web-ok`,
      source: "native:tavily",
    });
    expect(noQuota).toMatchObject({ ok: false, code: "FETCH_SOURCE_INVALID" });
    expect(noQuota.text).toContain("不可用");

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(webCalls).toBe(0);
  });

  it("商业源全失败回退 Web：成功带 errorCounts，Web 缓存保留而商业源不缓存", async () => {
    const order: string[] = [];
    const providers = [
      makeNativeProvider("native:tavily", async () => {
        order.push("native:tavily");
        return { ok: false, code: "E_TAVILY", message: "Tavily 失败" };
      }),
      makeNativeProvider("native:firecrawl", async () => {
        order.push("native:firecrawl");
        return { ok: false, code: "E_FIRECRAWL", message: "Firecrawl 失败" };
      }),
    ];
    const { svc } = setup({ providers });
    const first = await svc.fetch({ url: `${base}/web-ok` });
    expect(first.ok).toBe(true);
    expect(first.text).toContain("Web 回退正文");
    expect(first.errorCounts).toEqual({ E_TAVILY: 1, E_FIRECRAWL: 1 });
    expect(order).toEqual(["native:tavily", "native:firecrawl"]);
    expect(webCalls).toBe(1);

    const second = await svc.fetch({ url: `${base}/web-ok` });
    expect(second.ok).toBe(true);
    expect(second.text).toBe(first.text);
    expect(second.errorCounts).toEqual({ E_TAVILY: 1, E_FIRECRAWL: 1 });
    expect(order).toEqual([
      "native:tavily",
      "native:firecrawl",
      "native:tavily",
      "native:firecrawl",
    ]);
    expect(webCalls).toBe(1);
  });

  it("全部失败含 Web 时按序详细汇总，首个失败码作为结果码", async () => {
    const providers = [
      makeNativeProvider("native:tavily", async () => ({
        ok: false,
        code: "E_TAVILY",
        message: "Tavily 拒绝",
      })),
      makeNativeProvider("native:firecrawl", async () => ({
        ok: false,
        code: "E_FIRECRAWL",
        message: "Firecrawl 拒绝",
      })),
    ];
    const { svc } = setup({ providers });
    const result = await svc.fetch({ url: `${base}/web-404` });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("E_TAVILY");
    expect(result.text.startsWith("[E_TAVILY] 抓取失败：")).toBe(true);
    const tavilyAt = result.text.indexOf("- 商业源 native:tavily（E_TAVILY）：Tavily 拒绝");
    const firecrawlAt = result.text.indexOf(
      "- 商业源 native:firecrawl（E_FIRECRAWL）：Firecrawl 拒绝",
    );
    const webAt = result.text.indexOf("- 内置抓取 builtin:web（FETCH_HTTP_STATUS）：");
    expect(tavilyAt).toBeGreaterThanOrEqual(0);
    expect(firecrawlAt).toBeGreaterThan(tavilyAt);
    expect(webAt).toBeGreaterThan(firecrawlAt);
    expect(result.text).toContain("HTTP 404");
    expect(webCalls).toBe(1);
  });

  it("单源超时必须有界，随后保留预算回退 Web 成功", async () => {
    const hanging = new Promise<NativeFetchResult>(() => {});
    const providers = [
      makeNativeProvider("native:tavily", () => hanging, { timeoutMs: 50 }),
    ];
    const { svc } = setup({ providers });
    const started = performance.now();
    const result = await svc.fetch({ url: `${base}/web-ok` });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(1000);
    expect(result.ok).toBe(true);
    expect(result.text).toContain("Web 回退正文");
    expect(result.errorCounts).toEqual({ FETCH_TIMEOUT: 1 });
    expect(webCalls).toBe(1);
  });

  it("调用方取消后不再尝试后续商业源或 Web", async () => {
    const controller = new AbortController();
    const firstFetch = vi.fn<NativeFetchProvider["fetch"]>(
      (_url, signal) =>
        new Promise<NativeFetchResult>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const secondFetch = vi.fn<NativeFetchProvider["fetch"]>();
    const { svc } = setup({
      providers: [
        makeNativeProvider("native:tavily", firstFetch),
        makeNativeProvider("native:firecrawl", secondFetch),
      ],
    });
    const pending = svc.fetch({ url: `${base}/web-ok`, signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, code: "FETCH_TIMEOUT" });
    expect(result.text).toContain("取消");
    expect(firstFetch).toHaveBeenCalledTimes(1);
    expect(secondFetch).not.toHaveBeenCalled();
    expect(webCalls).toBe(0);
  });

  it("缺省从 providers/native.ts 装配：未启用或缺少密钥的显式 native 不出站", async () => {
    vi.stubEnv("TAVILY_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    const disabled = setup({ overrides: { fetch: { tavily: { enabled: false } } } });
    const disabledResult = await disabled.svc.fetch({
      url: `${base}/web-ok`,
      source: "native:tavily",
    });
    expect(disabledResult).toMatchObject({ ok: false, code: "FETCH_SOURCE_INVALID" });
    expect(disabledResult.text).toContain("禁用");
    expect(webCalls).toBe(0);

    const noKey = setup({ overrides: { fetch: { tavily: { enabled: true } } } });
    const noKeyResult = await noKey.svc.fetch({
      url: `${base}/web-ok`,
      source: "native:tavily",
    });
    expect(noKeyResult).toMatchObject({ ok: false, code: "FETCH_SOURCE_INVALID" });
    expect(noKeyResult.text).toContain("不可用");
    expect(webCalls).toBe(0);

    const auto = await noKey.svc.fetch({ url: `${base}/web-ok` });
    expect(auto.ok).toBe(true);
    expect(auto.text).toContain("Web 回退正文");
    expect(webCalls).toBe(1);
  });

  it("原生成功遵守 max_output_chars 缺省上限与显式 max_chars", async () => {
    const longText = "甲".repeat(80);
    const provider = makeNativeProvider("native:tavily", async () => ({ ok: true, text: longText }));
    const { svc } = setup({
      providers: [provider],
      overrides: { fetch: { max_output_chars: 30 } },
    });
    const defaulted = await svc.fetch({ url: `${base}/web-ok` });
    expect(defaulted.ok).toBe(true);
    expect(defaulted.text.length).toBeLessThanOrEqual(30);
    expect(defaulted).toMatchObject({ offset: 0, next_offset: 30, truncated: true });
    const explicit = await svc.fetch({ url: `${base}/web-ok`, maxChars: 12 });
    expect(explicit.ok).toBe(true);
    expect(explicit.text.length).toBeLessThanOrEqual(12);
    expect(explicit).toMatchObject({ offset: 0, next_offset: 12, truncated: true });
    expect(webCalls).toBe(0);
  });

  it("状态库故障记录脱敏日志；进入请求前回退 Web，成功后结算故障不再请求", async () => {
    const lines: string[] = [];
    const logger = createSilentLogger();
    logger.warn = (msg: string) => lines.push(msg);
    const secretError = new Error("state secret=/home/umr/private token=abc");
    const providerFetch = vi.fn<NativeFetchProvider["fetch"]>(async () => ({
      ok: true,
      text: "商业正文",
    }));
    const providers = [makeNativeProvider("native:tavily", providerFetch)];

    const statusFault = setup({
      providers,
      logger,
      state: {
        order: (_scope, items) => [...items],
        status: () => {
          throw secretError;
        },
        reserve: () => undefined,
        close: () => {},
      },
    });
    const statusResult = await statusFault.svc.fetch({
      url: `${base}/web-ok`,
      source: "native:tavily",
    });
    expect(statusResult.ok).toBe(true);
    expect(statusResult.text).toContain("Web 回退正文");
    expect(providerFetch).not.toHaveBeenCalled();

    const reserveFault = setup({
      providers,
      logger,
      state: {
        order: (_scope, items) => [...items],
        status: () => ({ available: true, used: 0 }),
        reserve: () => {
          throw secretError;
        },
        close: () => {},
      },
    });
    const reserveResult = await reserveFault.svc.fetch({
      url: `${base}/web-ok`,
      source: "native:tavily",
    });
    expect(reserveResult.ok).toBe(true);
    expect(reserveResult.text).toContain("Web 回退正文");
    expect(providerFetch).not.toHaveBeenCalled();

    let reserveCalls = 0;
    const settleProviders = [
      makeNativeProvider("native:tavily", async () => ({
        ok: false,
        code: "E_FIRST",
        message: "第一源失败",
      })),
      makeNativeProvider("native:firecrawl", async () => ({ ok: true, text: "商业正文" })),
    ];
    const settleFault = setup({
      providers: settleProviders,
      logger,
      state: {
        order: (_scope, items) => [...items],
        status: () => ({ available: true, used: 0 }),
        reserve: () => {
          reserveCalls += 1;
          const current = reserveCalls;
          return () => {
            if (current === 2) throw secretError;
          };
        },
        close: () => {},
      },
    });
    const settleResult = await settleFault.svc.fetch({
      url: `${base}/web-ok`,
      source: "native:tavily",
    });
    expect(settleResult).toMatchObject({
      ok: true,
      text: "商业正文",
      errorCounts: { E_FIRST: 1 },
    });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(reserveCalls).toBe(2);

    const joined = lines.join("\n");
    expect(joined).toContain("state failure (status)");
    expect(joined).toContain("state failure (reserve)");
    expect(joined).toContain("state failure (settle)");
    expect(joined).not.toContain("state secret");
    expect(joined).not.toContain("/home/umr");
    expect(joined).not.toContain("token=abc");
    for (const result of [statusResult, reserveResult, settleResult]) {
      expect(result.text).not.toContain("state secret");
      expect(result.text).not.toContain("/home/umr");
      expect(result.text).not.toContain("token=abc");
    }
    expect(webCalls).toBe(2);
  });

  it("URL 凭据与 SSRF 限制生效，不把 URL 转发给第三方商业源", async () => {
    const providerFetch = vi.fn<NativeFetchProvider["fetch"]>(async () => ({
      ok: true,
      text: "不应出站",
    }));
    const { svc } = setup({
      providers: [makeNativeProvider("native:tavily", providerFetch)],
    });
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const credential = await svc.fetch({
      url: "http://user:pass@example.test/private",
    });
    expect(credential).toMatchObject({ ok: false, code: "FETCH_INVALID_URL" });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(globalFetch).not.toHaveBeenCalled();
    globalFetch.mockRestore();

    const ssrfSetup = setup({
      providers: [makeNativeProvider("native:tavily", providerFetch)],
      overrides: { fetch: { block_private_ips: true } },
    });
    const blocked = await ssrfSetup.svc.fetch({ url: `${base}/web-ok` });
    expect(blocked).toMatchObject({ ok: false, code: "FETCH_BLOCKED" });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(webCalls).toBe(0);
  });
});
