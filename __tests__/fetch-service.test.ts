import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extensionsDir, loadExtensions } from "../src/extensions/loader.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFetchService, redactUrl, capOutput } from "../src/fetch/service.js";
import type { FetchServiceDeps } from "../src/fetch/service.js";
import type { BrowserPool } from "../src/browser/pool.js";
import { createFetchProviderRegistry } from "../src/fetch/plugins/registry.js";
import type { FetchProvider } from "../src/fetch/plugins/types.js";
import { FetchStore } from "../src/fetch/store.js";
import { deepMerge, fetchServiceDeps, makeSettings, type DeepPartial } from "./helpers/settings.js";
import { makeMinimalPdf } from "./helpers/pdf-fixture.js";
import type { Settings } from "../src/settings/index.js";
import { Logger } from "../src/logger.js";

const silentLogger = new Logger("error");
silentLogger.error = () => {};

function makeConfig(overrides: DeepPartial<Settings> = {}): FetchServiceDeps {
  const base: DeepPartial<Settings> = {
    fetch: { timeout_ms: 3000, max_bytes: 65536, block_private_ips: false },
  };
  return fetchServiceDeps(makeSettings(deepMerge(base, overrides)));
}

interface FakeBrowser {
  pool: BrowserPool;
  calls: number;
  html: string;
  fail?: string;
}

function makeFakeBrowser(html: string, fail?: string): FakeBrowser {
  const state: FakeBrowser = { calls: 0, html, fail, pool: undefined as unknown as BrowserPool };
  const makePage = () => ({
    goto: async () => {
      if (state.fail) throw new Error(state.fail);
    },
    waitForLoadState: async () => {},
    waitForSelector: async () => {},
    evaluate: async () => 100,
    waitForTimeout: async () => {},
    content: async () => {
      state.calls += 1;
      return state.html;
    },
    url: () => "https://rendered.example/",
  });
  state.pool = {
    enabled: true,
    acquireSession: async () => ({ page: makePage(), lastActiveAt: Date.now() }),
    acquireRenderSession: async () => ({ page: makePage(), lastActiveAt: Date.now() }),
    discardRenderPage: () => {},
  } as unknown as BrowserPool;
  return state;
}

// ---- mock 目标站（direct 路径） ----
let targetServer: ReturnType<typeof createHttpServer>;
let targetBase = "";
// ---- mock FlareSolverr ----
let fsServer: ReturnType<typeof createHttpServer>;
let fsBase = "";
let fsCalled = 0;

interface MockRouteReply {
  status: number;
  contentType?: string;
  headers?: Record<string, string>;
  body: () => string | Buffer | undefined;
}

const targetReplies: Record<string, MockRouteReply> = {
  "/normal": {
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: () => "<html><head><title>普通页</title></head><body><article><h1>正文</h1><p>正常内容</p></article></body></html>",
  },
  "/blocked403": {
    status: 403,
    contentType: "text/html",
    headers: { "cf-ray": "test123" },
    body: () => "<html><body>Access denied by Cloudflare</body></html>",
  },
  "/shell": {
    // 空壳 SPA
    status: 200,
    contentType: "text/html",
    body: () => "<html><head><title>SPA</title></head><body><div id='app'></div><script src='/bundle.js'></script></body></html>",
  },
  "/spa-big": {
    // 大体积 SPA 空壳：旧版按 HTML < 2000 字节判断会漏掉
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: () =>
      "<html><head><title>大壳 SPA</title></head><body><div id='app'></div><script src='/bundle.js'></script>" +
      "<script>void 0;</script>".repeat(600) +
      "</body></html>",
  },
  "/short-static": {
    // 短静态页：正文短但有正文节点，不应升级
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: () => "<html><head><title>短页</title></head><body><p>一句正文</p><script src='/a.js'></script></body></html>",
  },
  "/image-shell": {
    // 只有图片 + script：正文为 0，但 markdown 里有可用图片，不应被当成完全空
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: () => "<html><head><title>图页</title></head><body><img src='https://example.com/pic.png'><script src='/a.js'></script></body></html>",
  },
  "/data-image": {
    // data: URI 图片应落盘并换成 /files/<id> 链接
    status: 200,
    contentType: "text/html; charset=utf-8",
    body: () =>
      "<html><head><title>内嵌图</title></head><body><p>正文内容足够长，不触发渲染。</p>" +
      "<img alt='chart' src='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='></body></html>",
  },
  "/missing404": {
    status: 404,
    contentType: "text/html",
    body: () => "<html><body>not found</body></html>",
  },
  "/status500": {
    status: 500,
    contentType: "text/html",
    body: () => "<html><body>server error</body></html>",
  },
  "/status304": {
    status: 304,
    body: () => undefined,
  },
  "/empty204": {
    status: 204,
    body: () => undefined,
  },
  "/pdf": {
    status: 200,
    contentType: "application/pdf",
    body: () => makeMinimalPdf("Hello PDF Gateway"),
  },
  "/binary": {
    status: 200,
    contentType: "image/png",
    body: () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  },
};

const defaultTargetReply: MockRouteReply = {
  status: 200,
  contentType: "text/html",
  body: () => "<html><body>ok</body></html>",
};

beforeAll(async () => {
  targetServer = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const reply = targetReplies[url.pathname] ?? defaultTargetReply;
    if (reply.contentType) {
      res.writeHead(reply.status, { "Content-Type": reply.contentType, ...reply.headers });
    } else {
      res.writeHead(reply.status);
    }
    res.end(reply.body());
  });
  await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r));
  targetBase = `http://127.0.0.1:${(targetServer.address() as AddressInfo).port}`;

  fsServer = createHttpServer((req, res) => {
    fsCalled++;
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          solution: {
            url: "https://rendered.example/",
            status: 200,
            response: "<html><head><title>渲染页</title></head><body><h1>渲染正文</h1><p>浏览器渲染内容</p></body></html>",
          },
        }),
      );
    });
  });
  await new Promise<void>((r) => fsServer.listen(0, "127.0.0.1", r));
  fsBase = `http://127.0.0.1:${(fsServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  targetServer.close();
  fsServer.close();
});

describe("createFetchService 路由", () => {
  it("direct 成功：普通页正常返回 md", async () => {
    const svc = createFetchService(makeConfig(), silentLogger);
    const r = await svc.fetch({ url: `${targetBase}/normal` });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toContain("普通页");
  });

  it("403 → 升级 FlareSolverr → 返回渲染 md", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const svc = createFetchService(cfg, silentLogger);
    const before = fsCalled;
    const r = await svc.fetch({ url: `${targetBase}/blocked403` });
    expect(r.ok).toBe(true);
    expect(fsCalled).toBe(before + 1);
    if (r.ok) {
      expect(r.text).toContain("渲染页");
      expect(r.text).toContain("浏览器渲染");
    }
  });

  it("空壳 JS → 升级 FlareSolverr", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const svc = createFetchService(cfg, silentLogger);
    const before = fsCalled;
    const r = await svc.fetch({ url: `${targetBase}/shell` });
    expect(r.ok).toBe(true);
    expect(fsCalled).toBe(before + 1);
  });

  it("插件自定义错误码原样透传", async () => {
    const cfg = makeConfig();
    const provider: FetchProvider = {
      id: "custom",
      platform: "custom",
      displayName: "Custom",
      capabilities: [{ name: "page" }],
      match: () => true,
      fetch: async () => ({
        ok: false,
        errorCode: "CUSTOM_DENIED",
        errorMessage: "插件拒绝",
      }),
    };
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, silentLogger);
    const r = await svc.fetch({ url: "https://custom.example/page" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("CUSTOM_DENIED");
      expect(r.text).toContain("[CUSTOM_DENIED]");
    }
  });

  it("404 → 不升级，返回 FETCH_HTTP_STATUS", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const svc = createFetchService(cfg, silentLogger);
    const before = fsCalled;
    const r = await svc.fetch({ url: `${targetBase}/missing404` });
    expect(r.ok).toBe(false);
    expect(fsCalled).toBe(before); // 未调用 FlareSolverr
    if (!r.ok) {
      expect(r.code).toBe("FETCH_HTTP_STATUS");
      expect(r.text).toContain("HTTP 404");
    }
  });

  it("500 → 不升级，返回 FETCH_HTTP_STATUS", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const svc = createFetchService(cfg, silentLogger);
    const before = fsCalled;
    const r = await svc.fetch({ url: `${targetBase}/status500` });
    expect(r.ok).toBe(false);
    expect(fsCalled).toBe(before);
    if (!r.ok) {
      expect(r.code).toBe("FETCH_HTTP_STATUS");
      expect(r.text).toContain("HTTP 500");
    }
  });

  it("304 → 返回 FETCH_HTTP_STATUS，不再报“重定向无 location”", async () => {
    const svc = createFetchService(makeConfig(), silentLogger);
    const r = await svc.fetch({ url: `${targetBase}/status304` });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("FETCH_HTTP_STATUS");
      expect(r.text).toContain("304");
      expect(r.text).not.toContain("重定向无 location");
    }
  });

  it("204 → ok=true 且给出空响应体提示（不是空字符串）", async () => {
    const svc = createFetchService(makeConfig(), silentLogger);
    const r = await svc.fetch({ url: `${targetBase}/empty204` });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text.trim().length).toBeGreaterThan(0);
      expect(r.text).toContain("响应体为空");
    }
  });

  it("flaresolverr.enabled=false → 403 不升级，返回 direct 错误", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase, enabled: false } });
    const svc = createFetchService(cfg, silentLogger);
    const before = fsCalled;
    const r = await svc.fetch({ url: `${targetBase}/blocked403` });
    expect(r.ok).toBe(false);
    expect(fsCalled).toBe(before);
  });

  it("FlareSolverr 失败 → 返回渲染失败错误", async () => {
    // FlareSolverr 指向不可达地址
    const cfg = makeConfig({ flaresolverr: { url: "http://127.0.0.1:1" } });
    const svc = createFetchService(cfg, silentLogger);
    const r = await svc.fetch({ url: `${targetBase}/blocked403` });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("浏览器渲染失败");
  });

  it("fetch 缓存：同一 URL 第二次命中（direct）", async () => {
    const svc = createFetchService(makeConfig(), silentLogger);
    const r1 = await svc.fetch({ url: `${targetBase}/normal` });
    expect(r1.ok).toBe(true);
    const r2 = await svc.fetch({ url: `${targetBase}/normal` });
    expect(r2.ok).toBe(true);
    if (r1.ok && r2.ok) expect(r2.text).toBe(r1.text);
  });

  it("错误码前缀：[FETCH_NOT_HTML]", async () => {
    const svc = createFetchService(makeConfig(), silentLogger);
    const r = await svc.fetch({ url: "http://127.0.0.1:1/whatever" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBeDefined();
      expect(r.text.startsWith("[")).toBe(true);
    }
  });
});

describe("插件接管与缓存 / 降级隔离", () => {
  it.each([
    [403, undefined],
    [405, undefined],
    [429, undefined],
    [403, "CUSTOM_DENIED"],
  ] as const)("插件返回错误（HTTP %s / %s）不触发浏览器、FlareSolverr 或通用抓取", async (status, code) => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser("<html><body><p>不应渲染</p></body></html>");
    const provider: FetchProvider = {
      id: "blocked-plugin",
      platform: "blocked",
      displayName: "Blocked Plugin",
      capabilities: [{ name: "page" }],
      match: () => true,
      fetch: async () => ({
        ok: false,
        status,
        ...(code ? { errorCode: code } : {}),
        errorMessage: "插件拒绝",
      }),
    };
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const beforeFs = fsCalled;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("不应走通用抓取"));
    try {
      const r = await svc.fetch({ url: "https://blocked.example/page" });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe(code ?? "FETCH_HTTP_STATUS");
        if (code) expect(r.text).toContain(`[${code}]`);
        else expect(r.text).toContain(String(status));
      }
      expect(fsCalled).toBe(beforeFs);
      expect(browser.calls).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("插件 HTML 成功结果不写通用缓存，连续调用都重新进入插件", async () => {
    let calls = 0;
    const provider: FetchProvider = {
      id: "plugin-html",
      platform: "plugin",
      displayName: "Plugin HTML",
      capabilities: [{ name: "page" }],
      match: () => true,
      fetch: async () => {
        calls += 1;
        return {
          ok: true,
          status: 200,
          contentType: "text/html; charset=utf-8",
          html: `<html><head><title>插件页</title></head><body><article><h1>插件内容</h1><p>第 ${calls} 次</p></article></body></html>`,
        };
      },
    };
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const browser = makeFakeBrowser("<html><body><p>不应渲染</p></body></html>");
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const beforeFs = fsCalled;

    const first = await svc.fetch({ url: "https://plugin.example/page" });
    const second = await svc.fetch({ url: "https://plugin.example/page" });

    expect(calls).toBe(2);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.text).toContain("第 1 次");
      expect(second.text).toContain("第 2 次");
    }
    expect(fsCalled).toBe(beforeFs);
    expect(browser.calls).toBe(0);
  });

  it("通用缓存不绕过后来接管该 URL 的插件，插件结果也不覆盖通用缓存", async () => {
    let enabled = false;
    let pluginCalls = 0;
    const pluginUrl = `${targetBase}/normal`;
    const provider: FetchProvider = {
      id: "takeover-plugin",
      platform: "takeover",
      displayName: "Takeover Plugin",
      capabilities: [{ name: "page" }],
      match: (url) => url.href === pluginUrl,
      enabled: () => enabled,
      fetch: async () => {
        pluginCalls += 1;
        return {
          ok: true,
          status: 200,
          contentType: "text/html; charset=utf-8",
          html: "<html><head><title>接管页</title></head><body><article><h1>插件接管</h1><p>插件内容</p></article></body></html>",
        };
      },
    };
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, silentLogger);

    const genericFirst = await svc.fetch({ url: pluginUrl });
    expect(genericFirst.ok).toBe(true);
    if (genericFirst.ok) expect(genericFirst.text).toContain("普通页");
    expect(pluginCalls).toBe(0);

    enabled = true;
    const takenOver = await svc.fetch({ url: pluginUrl });
    expect(pluginCalls).toBe(1);
    expect(takenOver.ok).toBe(true);
    if (takenOver.ok) {
      expect(takenOver.text).toContain("插件接管");
      expect(takenOver.text).not.toContain("普通页");
    }

    const secondPlugin = await svc.fetch({ url: pluginUrl });
    expect(pluginCalls).toBe(2);
    if (secondPlugin.ok) expect(secondPlugin.text).toContain("插件接管");

    // 插件结果未写入通用缓存：再次禁用后仍回放原通用缓存，而不是插件输出。
    enabled = false;
    const genericAgain = await svc.fetch({ url: pluginUrl });
    expect(pluginCalls).toBe(2);
    expect(genericAgain.ok).toBe(true);
    if (genericAgain.ok) {
      expect(genericAgain.text).toContain("普通页");
      expect(genericAgain.text).not.toContain("插件接管");
    }
  });
});

describe("插件选源失败与回退边界", () => {
  async function expectSelectionFailure(
    hooks: Partial<FetchProvider>,
    rawMessage: string,
  ): Promise<void> {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser("<html><body><p>不应渲染</p></body></html>");
    let pluginCalls = 0;
    const provider: FetchProvider = {
      id: "exploding-provider",
      platform: "explode",
      displayName: "Exploding Provider",
      capabilities: [{ name: "page" }],
      match: () => true,
      fetch: async () => {
        pluginCalls += 1;
        return { ok: true, status: 200, contentType: "text/html", html: "<p>插件</p>" };
      },
      ...hooks,
    };
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const beforeFs = fsCalled;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("隐式通用网络"));
    try {
      const r = await svc.fetch({ url: "https://explode.example/page", render: "always" });
      expect(r).toEqual({
        ok: false,
        code: "FETCH_NETWORK",
        text: "[FETCH_NETWORK] 取件插件匹配失败",
      });
      expect(r.text).not.toContain(rawMessage);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(browser.calls).toBe(0);
      expect(fsCalled).toBe(beforeFs);
      expect(pluginCalls).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  }

  it("registry.enabled 抛错必须停止并报错，不跳过也不回退通用网络或浏览器", async () => {
    await expectSelectionFailure(
      {
        enabled: () => {
          throw new Error("enabled boom");
        },
      },
      "enabled boom",
    );
  });

  it("registry.match 抛错必须停止并报错，不跳过也不回退通用网络或浏览器", async () => {
    await expectSelectionFailure(
      {
        match: () => {
          throw new Error("match boom");
        },
      },
      "match boom",
    );
  });

  it("正常未命中（match=false）仍走通用抓取，不触发插件", async () => {
    let pluginCalls = 0;
    const provider: FetchProvider = {
      id: "no-match-provider",
      platform: "no-match",
      displayName: "No Match",
      capabilities: [{ name: "page" }],
      match: () => false,
      fetch: async () => {
        pluginCalls += 1;
        return { ok: true, status: 200, contentType: "text/html", html: "<p>插件</p>" };
      },
    };
    const cfg = makeConfig();
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, silentLogger);
    const r = await svc.fetch({ url: `${targetBase}/normal` });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toContain("正常内容");
    expect(pluginCalls).toBe(0);
  });

  it("每次抓取只判定一次 enabled / match，选中的 provider 不再重复判定", async () => {
    const calls = { enabled: 0, match: 0, fetch: 0 };
    const provider: FetchProvider = {
      id: "once-provider",
      platform: "once",
      displayName: "Once Provider",
      capabilities: [{ name: "page" }],
      enabled: () => {
        calls.enabled += 1;
        return true;
      },
      match: () => {
        calls.match += 1;
        return true;
      },
      fetch: async () => {
        calls.fetch += 1;
        return {
          ok: true,
          status: 200,
          contentType: "text/html",
          html: "<html><head><title>插件</title></head><body><article><h1>插件正文</h1><p>插件内容</p></article></body></html>",
        };
      },
    };
    const cfg = makeConfig();
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, silentLogger);
    const r = await svc.fetch({ url: "https://once.example/page" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toContain("插件正文");
    expect(calls).toEqual({ enabled: 1, match: 1, fetch: 1 });
  });
});

describe("普通 URL 来源选择与插件回退", () => {
  function plugin(
    id: string,
    fetch: FetchProvider["fetch"],
    extra: Partial<FetchProvider> = {},
  ): FetchProvider {
    return {
      id,
      platform: id,
      displayName: id,
      capabilities: [{ name: "page" }],
      match: () => true,
      fetch,
      ...extra,
    };
  }

  function textSuccess(body: string) {
    return {
      ok: true,
      status: 200,
      contentType: "text/plain; charset=utf-8",
      bytes: Buffer.from(body),
    };
  }

  it("懒匹配：首个插件成功即停止，不调用后续钩子且不产生 errorCounts", async () => {
    let laterHooks = 0;
    const first = plugin("first", async () => textSuccess("first-body"));
    const second = plugin("second", async () => textSuccess("second-body"), {
      enabled: () => {
        laterHooks += 1;
        return true;
      },
      match: () => {
        laterHooks += 1;
        return true;
      },
    });
    const cfg = makeConfig();
    cfg.plugins.registry = createFetchProviderRegistry([first, second]);
    const svc = createFetchService(cfg, silentLogger);
    const r = await svc.fetch({ url: "https://lazy.example/page" });
    expect(r).toEqual({ ok: true, text: "first-body", source: "first", url: "https://lazy.example/page", offset: 0, next_offset: null, truncated: false });
    expect(laterHooks).toBe(0);
  });

  it("自动模式失败后在其余匹配插件间回退，成功返回纯正文与 errorCounts", async () => {
    const order: string[] = [];
    const genericSpy = vi.spyOn(globalThis, "fetch");
    try {
      const first = plugin("first", async () => {
        order.push("first");
        return { ok: false, errorCode: "E_AUTH", errorMessage: "需要登录" };
      });
      const second = plugin("second", async () => {
        order.push("second");
        return textSuccess("第二插件正文");
      });
      const cfg = makeConfig();
      cfg.plugins.registry = createFetchProviderRegistry([first, second]);
      const svc = createFetchService(cfg, silentLogger);
      const r = await svc.fetch({ url: "https://fallback.example/page" });
      expect(r).toMatchObject({ ok: true, errorCounts: { E_AUTH: 1 } });
      expect(r.text).toBe("第二插件正文");
      expect(order).toEqual(["first", "second"]);
      expect(genericSpy).not.toHaveBeenCalled();
    } finally {
      genericSpy.mockRestore();
    }
  });

  it("自动模式插件全失败时不落回通用，按顺序报告每个尝试与首个 code", async () => {
    const genericSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("不应出站"),
    );
    try {
      const first = plugin("first", async () => ({
        ok: false,
        status: 403,
        errorMessage: "A 拒绝",
      }));
      const second = plugin("second", async () => ({
        ok: false,
        errorCode: "CUSTOM_B",
        errorMessage: "B 拒绝",
      }));
      const cfg = makeConfig();
      cfg.plugins.registry = createFetchProviderRegistry([first, second]);
      const svc = createFetchService(cfg, silentLogger);
      const r = await svc.fetch({ url: "https://allfail.example/page" });
      expect(r.ok).toBe(false);
      expect(r.code).toBe("FETCH_HTTP_STATUS");
      expect(r).not.toHaveProperty("errorCounts");
      expect(r.text).toContain("[FETCH_HTTP_STATUS]");
      const firstAt = r.text.indexOf("插件 first（FETCH_HTTP_STATUS）");
      const secondAt = r.text.indexOf("插件 second（CUSTOM_B）");
      expect(firstAt).toBeGreaterThanOrEqual(0);
      expect(secondAt).toBeGreaterThan(firstAt);
      expect(r.text).toContain("HTTP 403");
      expect(r.text).toContain("B 拒绝");
      expect(r.text).not.toContain("A 拒绝");
      expect(genericSpy).not.toHaveBeenCalled();
    } finally {
      genericSpy.mockRestore();
    }
  });

  it("单插件失败保留 code 与原因并标明插件身份", async () => {
    const genericSpy = vi.spyOn(globalThis, "fetch");
    try {
      const provider = plugin("only-plugin", async () => ({
        ok: false,
        errorCode: "CUSTOM_ONLY",
        errorMessage: "明确原因",
      }));
      const cfg = makeConfig();
      cfg.plugins.registry = createFetchProviderRegistry([provider]);
      const svc = createFetchService(cfg, silentLogger);
      const r = await svc.fetch({ url: "https://single.example/page" });
      expect(r).toMatchObject({ ok: false, code: "CUSTOM_ONLY" });
      expect(r.text).toContain("[CUSTOM_ONLY]");
      expect(r.text).toContain("only-plugin");
      expect(r.text).toContain("明确原因");
      expect(genericSpy).not.toHaveBeenCalled();
    } finally {
      genericSpy.mockRestore();
    }
  });

  it("自动模式仅无匹配时走通用抓取，available 不参与匹配", async () => {
    let pluginCalls = 0;
    let availableCalls = 0;
    const provider = plugin(
      "no-match",
      async () => {
        pluginCalls += 1;
        return textSuccess("插件");
      },
      {
        match: () => false,
        available: () => {
          availableCalls += 1;
          throw new Error("available 不应被调用");
        },
      },
    );
    const cfg = makeConfig();
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, silentLogger);
    const r = await svc.fetch({ url: `${targetBase}/normal` });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toContain("正常内容");
    expect(r).not.toHaveProperty("errorCounts");
    expect(pluginCalls).toBe(0);
    expect(availableCalls).toBe(0);
  });

  it("显式 source 优先指定插件，失败后按原顺序尝试其余匹配项并汇总 errorCounts", async () => {
    const order: string[] = [];
    const genericSpy = vi.spyOn(globalThis, "fetch");
    try {
      const first = plugin("a", async () => {
        order.push("a");
        return { ok: false, errorCode: "SAME_ERR", errorMessage: "a 失败" };
      });
      const second = plugin("b", async () => {
        order.push("b");
        return textSuccess("b 正文");
      });
      const preferred = plugin("c", async () => {
        order.push("c");
        return { ok: false, errorCode: "SAME_ERR", errorMessage: "c 失败" };
      });
      const cfg = makeConfig();
      cfg.plugins.registry = createFetchProviderRegistry([first, second, preferred]);
      const svc = createFetchService(cfg, silentLogger);
      const r = await svc.fetch({
        url: "https://prefer.example/page",
        source: "c",
      });
      expect(r).toMatchObject({ ok: true, errorCounts: { SAME_ERR: 2 } });
      expect(r.text).toBe("b 正文");
      expect(order).toEqual(["c", "a", "b"]);
      expect(genericSpy).not.toHaveBeenCalled();
    } finally {
      genericSpy.mockRestore();
    }
  });

  it("显式 source 成功即停止，不执行后续插件匹配钩子", async () => {
    let laterHooks = 0;
    const preferred = plugin("target", async () => textSuccess("target"));
    const later = plugin("later", async () => textSuccess("later"), {
      enabled: () => {
        laterHooks += 1;
        return true;
      },
      match: () => {
        laterHooks += 1;
        return true;
      },
    });
    const cfg = makeConfig();
    cfg.plugins.registry = createFetchProviderRegistry([preferred, later]);
    const svc = createFetchService(cfg, silentLogger);
    const r = await svc.fetch({
      url: "https://prefer-stop.example/page",
      source: "target",
    });
    expect(r).toEqual({ ok: true, text: "target", source: "target", url: "https://prefer-stop.example/page", offset: 0, next_offset: null, truncated: false });
    expect(laterHooks).toBe(0);
  });

  it("显式 source 与其余匹配项全失败时绝不落回通用，按尝试顺序报告", async () => {
    const order: string[] = [];
    const genericSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("不应出站"),
    );
    try {
      const first = plugin("a", async () => {
        order.push("a");
        return { ok: false, errorCode: "ERR_A", errorMessage: "a 原因" };
      });
      const preferred = plugin("b", async () => {
        order.push("b");
        return { ok: false, errorCode: "ERR_B", errorMessage: "b 原因" };
      });
      const cfg = makeConfig();
      cfg.plugins.registry = createFetchProviderRegistry([first, preferred]);
      const svc = createFetchService(cfg, silentLogger);
      const r = await svc.fetch({
        url: "https://allfail-source.example/page",
        source: "b",
      });
      expect(r).toMatchObject({ ok: false, code: "ERR_B" });
      expect(r).not.toHaveProperty("errorCounts");
      expect(order).toEqual(["b", "a"]);
      const bAt = r.text.indexOf("插件 b（ERR_B）");
      const aAt = r.text.indexOf("插件 a（ERR_A）");
      expect(bAt).toBeGreaterThanOrEqual(0);
      expect(aAt).toBeGreaterThan(bAt);
      expect(r.text).toContain("a 原因");
      expect(r.text).toContain("b 原因");
      expect(genericSpy).not.toHaveBeenCalled();
    } finally {
      genericSpy.mockRestore();
    }
  });

  it("显式 builtin:web 只走内置通用抓取，不调用插件钩子或 fetch", async () => {
    let hookCalls = 0;
    const provider = plugin(
      "intercept",
      async () => {
        hookCalls += 1;
        return textSuccess("插件正文");
      },
      {
        enabled: () => {
          hookCalls += 1;
          return true;
        },
        match: () => {
          hookCalls += 1;
          return true;
        },
      },
    );
    const cfg = makeConfig();
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, silentLogger);
    const r = await svc.fetch({
      url: `${targetBase}/normal`,
      source: "builtin:web",
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toContain("正常内容");
    expect(hookCalls).toBe(0);
  });

  it("显式来源未知、禁用或不匹配返回 FETCH_SOURCE_INVALID 且不出站", async () => {
    const genericSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("不应出站"),
    );
    try {
      let pluginCalls = 0;
      const other = plugin("other", async () => {
        pluginCalls += 1;
        return textSuccess("other");
      });
      const makeService = (providers: FetchProvider[]) => {
        const cfg = makeConfig();
        cfg.plugins.registry = createFetchProviderRegistry(providers);
        return createFetchService(cfg, silentLogger);
      };

      const unknown = await makeService([other]).fetch({
        url: "https://invalid-source.example/page",
        source: "missing",
      });
      const disabledProvider = plugin(
        "disabled-plugin",
        async () => {
          pluginCalls += 1;
          return textSuccess("disabled");
        },
        { enabled: () => false },
      );
      const disabled = await makeService([other, disabledProvider]).fetch({
        url: "https://invalid-source.example/page",
        source: "disabled-plugin",
      });
      const noMatchProvider = plugin(
        "no-match-plugin",
        async () => {
          pluginCalls += 1;
          return textSuccess("no-match");
        },
        { match: () => false },
      );
      const noMatch = await makeService([other, noMatchProvider]).fetch({
        url: "https://invalid-source.example/page",
        source: "no-match-plugin",
      });

      expect(unknown).toMatchObject({ ok: false, code: "FETCH_SOURCE_INVALID" });
      expect(unknown.text).toContain("[FETCH_SOURCE_INVALID]");
      expect(unknown.text).toContain("missing");
      expect(disabled).toMatchObject({ ok: false, code: "FETCH_SOURCE_INVALID" });
      expect(disabled.text).toContain("禁用");
      expect(disabled.text).toContain("disabled-plugin");
      expect(noMatch).toMatchObject({ ok: false, code: "FETCH_SOURCE_INVALID" });
      expect(noMatch.text).toContain("不匹配");
      expect(noMatch.text).toContain("no-match-plugin");
      expect(pluginCalls).toBe(0);
      expect(genericSpy).not.toHaveBeenCalled();
    } finally {
      genericSpy.mockRestore();
    }
  });

  it("回退中后续匹配钩子抛错只作选源失败，保留脱敏与前面失败报告且不出站", async () => {
    const genericSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("不应出站"),
    );
    try {
      let brokenFetch = 0;
      let laterFetch = 0;
      const first = plugin("first", async () => ({
        ok: false,
        errorCode: "FIRST_CODE",
        errorMessage: "首个原因",
      }));
      const broken = plugin(
        "broken",
        async () => {
          brokenFetch += 1;
          return textSuccess("broken");
        },
        {
          match: () => {
            throw new Error("raw hook secret");
          },
        },
      );
      const later = plugin("later", async () => {
        laterFetch += 1;
        return textSuccess("later");
      });
      const cfg = makeConfig();
      cfg.plugins.registry = createFetchProviderRegistry([first, broken, later]);
      const svc = createFetchService(cfg, silentLogger);
      const r = await svc.fetch({ url: "https://hook.example/page" });
      expect(r).toMatchObject({ ok: false, code: "FETCH_NETWORK" });
      expect(r.text).toContain("[FETCH_NETWORK] 取件插件匹配失败");
      expect(r.text).toContain("插件 first（FIRST_CODE）：首个原因");
      expect(r.text).not.toContain("raw hook secret");
      expect(brokenFetch).toBe(0);
      expect(laterFetch).toBe(0);
      expect(genericSpy).not.toHaveBeenCalled();
    } finally {
      genericSpy.mockRestore();
    }
  });

  it("回退共享一次总期限：剩余期限耗尽即超时且不再尝试后续插件", async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      let secondSignal: AbortSignal | undefined;
      const first = plugin("first", async () => {
        order.push("first");
        await new Promise<void>((resolve) => setTimeout(resolve, 60));
        return { ok: false, errorCode: "FIRST", errorMessage: "失败" };
      });
      const second = plugin("second", async (_url, ctx) => {
        order.push("second");
        secondSignal = ctx.signal;
        return await new Promise<never>(() => {});
      });
      const third = plugin("third", async () => {
        order.push("third");
        return textSuccess("third");
      });
      const cfg = makeConfig({ fetch: { timeout_ms: 100 } });
      cfg.plugins.registry = createFetchProviderRegistry([first, second, third]);
      const svc = createFetchService(cfg, silentLogger);
      const pending = svc.fetch({ url: "https://deadline.example/page" });
      await vi.advanceTimersByTimeAsync(60);
      expect(order).toEqual(["first", "second"]);
      expect(secondSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(40);
      const r = await pending;
      expect(r).toMatchObject({ ok: false, code: "FETCH_TIMEOUT" });
      expect(r.text).toContain("100ms");
      expect(secondSignal?.aborted).toBe(true);
      expect(order).toEqual(["first", "second"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("回退期间取消立即终止且不再尝试后续插件", async () => {
    const order: string[] = [];
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = plugin("first", async () => {
      order.push("first");
      markStarted();
      await gate;
      return { ok: false, errorCode: "FIRST", errorMessage: "失败" };
    });
    const second = plugin("second", async () => {
      order.push("second");
      return textSuccess("second");
    });
    const cfg = makeConfig();
    cfg.plugins.registry = createFetchProviderRegistry([first, second]);
    const svc = createFetchService(cfg, silentLogger);
    const controller = new AbortController();
    const pending = svc.fetch({
      url: "https://cancel-fallback.example/page",
      signal: controller.signal,
    });
    await started;
    controller.abort();
    const r = await pending;
    expect(r).toMatchObject({
      ok: false,
      code: "FETCH_TIMEOUT",
      text: expect.stringContaining("取消"),
    });
    expect(order).toEqual(["first"]);
    release();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["first"]);
  });
});

describe("fetch JS 渲染判定（render 参数）", () => {
  const renderedLong =
    "<html><head><title>渲染页</title></head><body><article><h1>渲染正文</h1><p>" +
    "浏览器渲染内容".repeat(30) +
    "</p></article></body></html>";

  it("auto：大体积 SPA 空壳升级 playwright（旧版按 HTML 体积会漏）", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser(renderedLong);
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const before = fsCalled;
    const r = await svc.fetch({ url: `${targetBase}/spa-big` });
    expect(r.ok).toBe(true);
    expect(browser.calls).toBe(1);
    expect(fsCalled).toBe(before);
    if (r.ok) {
      expect(r.text).toContain("渲染正文");
      expect(r.text).toContain("浏览器渲染获取");
    }
  });

  it("auto：短静态页有正文节点，不升级", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser(renderedLong);
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const r = await svc.fetch({ url: `${targetBase}/short-static` });
    expect(r.ok).toBe(true);
    expect(browser.calls).toBe(0);
    if (r.ok) expect(r.text).toContain("一句正文");
  });

  it("render=never：不渲染，空正文返回 FETCH_RENDER_FAIL", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser(renderedLong);
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const r = await svc.fetch({ url: `${targetBase}/spa-big`, render: "never" });
    expect(r.ok).toBe(false);
    expect(browser.calls).toBe(0);
    if (!r.ok) {
      expect(r.code).toBe("FETCH_RENDER_FAIL");
      expect(r.text).toContain("render=never");
    }
  });

  it("render=always：正常页也强制渲染", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser(renderedLong);
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const r = await svc.fetch({ url: `${targetBase}/normal`, render: "always" });
    expect(r.ok).toBe(true);
    expect(browser.calls).toBe(1);
    if (r.ok) {
      expect(r.text).toContain("渲染正文");
      expect(r.text).toContain("浏览器渲染获取");
    }
  });

  it("误判兜底：渲染结果更短时保留 direct 正文", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser("<html><head><title>渲染</title></head><body><p>短</p></body></html>");
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const r = await svc.fetch({ url: `${targetBase}/normal`, render: "always" });
    expect(r.ok).toBe(true);
    expect(browser.calls).toBe(1);
    if (r.ok) {
      expect(r.text).toContain("正常内容");
      expect(r.text).not.toContain("浏览器渲染获取");
    }
  });

  it("playwright 失败 → FlareSolverr 兜底", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser(renderedLong, "boom");
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const before = fsCalled;
    const r = await svc.fetch({ url: `${targetBase}/spa-big` });
    expect(r.ok).toBe(true);
    expect(fsCalled).toBe(before + 1);
    if (r.ok) {
      expect(r.text).toContain("渲染正文");
      expect(r.text).toContain("浏览器渲染获取");
    }
  });

  it("auto + fallback_on_empty=false：不渲染，空正文报错", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase, fallback_on_empty: false } });
    const browser = makeFakeBrowser(renderedLong);
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const r = await svc.fetch({ url: `${targetBase}/spa-big` });
    expect(r.ok).toBe(false);
    expect(browser.calls).toBe(0);
    if (!r.ok) {
      expect(r.code).toBe("FETCH_RENDER_FAIL");
      expect(r.text).toContain("fallback_on_empty=false");
    }
  });

  it("仅图片的页面在 render=never 下仍返回 direct，不误报空", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser(renderedLong);
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const r = await svc.fetch({ url: `${targetBase}/image-shell`, render: "never" });
    expect(r.ok).toBe(true);
    expect(browser.calls).toBe(0);
    if (r.ok) {
      expect(r.text).toContain("https://example.com/pic.png");
      expect(r.text).toContain("render=auto");
    }
  });

  it("data: URI 图片落盘并换成 /files 链接", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fetch-inline-"));
    try {
      const store = new FetchStore(dir, 60_000, 10 * 1024 * 1024);
      const svc = createFetchService(makeConfig(), silentLogger, undefined, store);
      const r = await svc.fetch({ url: `${targetBase}/data-image` });
      expect(r.ok).toBe(true);
      if (r.ok) {
        const match = /\/files\/([0-9a-f]{64})/.exec(r.text);
        expect(match).toBeTruthy();
        expect(store.get(match![1]!)).toBeTruthy();
        expect(r.text).not.toContain("data:image");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fetch.files_route=false 产物引用", () => {
  it("通用抓取二进制保留元数据、SHA256 与本地路径，改给 file@ 引用且不输出 /files 链接", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fetch-no-route-binary-"));
    try {
      const store = new FetchStore(dir, 60_000, 10 * 1024 * 1024);
      const svc = createFetchService(
        makeConfig({ fetch: { files_route: false } }),
        silentLogger,
        undefined,
        store,
      );
      const r = await svc.fetch({ url: `${targetBase}/binary` });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const id = /sha256：([0-9a-f]{64})/.exec(r.text)?.[1];
      expect(id).toBeTruthy();
      expect(r.text).toContain("- 类型：image/png");
      expect(r.text).toContain("- 大小：8 字节");
      expect(r.text).toContain(`- 本地路径：${store.get(id!)!.path}`);
      expect(r.text).toContain(`file@${id!}`);
      expect(r.text).not.toContain("/files/");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("插件二进制返回同样改给 file@ 引用", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fetch-no-route-plugin-"));
    try {
      const store = new FetchStore(dir, 60_000, 10 * 1024 * 1024);
      const cfg = makeConfig({ fetch: { files_route: false } });
      const provider: FetchProvider = {
        id: "binary-plugin",
        platform: "binary",
        displayName: "Binary Plugin",
        capabilities: [{ name: "binary" }],
        match: () => true,
        fetch: async () => ({
          ok: true,
          status: 200,
          contentType: "application/octet-stream",
          bytes: Buffer.from("plugin-binary"),
        }),
      };
      cfg.plugins.registry = createFetchProviderRegistry([provider]);
      const svc = createFetchService(cfg, silentLogger, undefined, store);
      const r = await svc.fetch({ url: "https://plugin.example/binary" });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const id = /sha256：([0-9a-f]{64})/.exec(r.text)?.[1];
      expect(id).toBeTruthy();
      expect(r.text).toContain("- 类型：application/octet-stream");
      expect(r.text).toContain(`file@${id!}`);
      expect(r.text).not.toContain("/files/");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("web@ 二进制隐藏本地路径，仍给 file@ 引用且不输出 /files 链接", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fetch-no-route-web-"));
    try {
      const store = new FetchStore(dir, 60_000, 10 * 1024 * 1024);
      const svc = createFetchService(
        makeConfig({ fetch: { files_route: false } }),
        silentLogger,
        undefined,
        store,
      );
      const r = await svc.resolve(`web@${targetBase}/binary`);
      expect(r.ok).toBe(true);
      expect(r).not.toHaveProperty("data");
      const text = String(r.text);
      const id = /sha256：([0-9a-f]{64})/.exec(text)?.[1];
      expect(id).toBeTruthy();
      expect(text).toContain(`file@${id!}`);
      expect(text).not.toContain("/files/");
      expect(text).not.toContain("本地路径");
      expect(text).not.toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("关闭路由时 data: 内联图片不落盘也不回显 data: 正文", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fetch-no-route-inline-"));
    try {
      const store = new FetchStore(dir, 60_000, 10 * 1024 * 1024);
      const svc = createFetchService(
        makeConfig({ fetch: { files_route: false } }),
        silentLogger,
        undefined,
        store,
      );
      const r = await svc.fetch({ url: `${targetBase}/data-image` });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.text).toContain("正文内容足够长");
      expect(r.text).not.toContain("/files/");
      expect(r.text).not.toContain("data:");
      expect(store.stats().files).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("URL 凭据脱敏", () => {
  const CRED_URL = "https://user:sekret@example.com/";

  function makeCapturingLogger(): { logger: Logger; lines: string[] } {
    const lines: string[] = [];
    const logger = {
      debug: (m: string) => lines.push(m),
      info: (m: string) => lines.push(m),
      warn: (m: string) => lines.push(m),
      error: (m: string) => lines.push(m),
      close: () => {},
    } as unknown as Logger;
    return { logger, lines };
  }

  it("带凭据的 URL → FETCH_INVALID_URL，文本不含密码", async () => {
    const svc = createFetchService(makeConfig(), silentLogger);
    const r = await svc.fetch({ url: CRED_URL });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("FETCH_INVALID_URL");
      expect(r.text).toContain("URL 不允许包含用户名或密码");
      expect(r.text).not.toContain("sekret");
    }
  });

  it("带凭据的 URL 不升级 FlareSolverr / 浏览器", async () => {
    const cfg = makeConfig({ flaresolverr: { url: fsBase } });
    const browser = makeFakeBrowser("<html><body><p>不应该出现</p></body></html>");
    const svc = createFetchService(cfg, silentLogger, browser.pool);
    const before = fsCalled;
    const r = await svc.fetch({ url: CRED_URL, render: "always" });
    expect(r.ok).toBe(false);
    expect(fsCalled).toBe(before);
    expect(browser.calls).toBe(0);
  });

  it("日志里不出现密码", async () => {
    const { logger, lines } = makeCapturingLogger();
    const svc = createFetchService(makeConfig(), logger);
    await svc.fetch({ url: CRED_URL });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain("sekret");
    expect(lines.join("\n")).toContain("example.com/");
  });

  it("redactUrl 清空 username/password，解析失败原样返回", () => {
    expect(redactUrl("https://user:sekret@example.com/path?q=1")).toBe("https://example.com/path?q=1");
    expect(redactUrl("https://user@example.com/")).toBe("https://example.com/");
    expect(redactUrl("not a url")).toBe("not a url");
  });
});

describe("输出上限 capOutput / max_chars 硬上限", () => {
  it("limit 未定义 → 原样返回", () => {
    expect(capOutput("abc", undefined)).toBe("abc");
  });

  it("短文本 → 原样返回", () => {
    expect(capOutput("abc", 10)).toBe("abc");
    expect(capOutput("abcde", 5)).toBe("abcde");
  });

  it("超长文本 → 长度不超过 limit 且带截断标记", () => {
    const out = capOutput("x".repeat(100), 30);
    expect(out.length).toBeLessThanOrEqual(30);
    expect(out.endsWith("…(内容已截断)")).toBe(true);
    expect(out.startsWith("xxxx")).toBe(true);
  });

  it("limit=10 → 长度 ≤ 10（放不下标记时直接切）", () => {
    const out = capOutput("y".repeat(100), 10);
    expect(out.length).toBeLessThanOrEqual(10);
    expect(out).not.toContain("内容已截断");
  });

  it("limit=1 → 长度为 1（不返回空字符串）", () => {
    expect(capOutput("z".repeat(100), 1).length).toBe(1);
  });

  it("PDF + max_chars=10 → 最终长度 ≤ 10（含标题）", async () => {
    const svc = createFetchService(makeConfig(), silentLogger);
    const r = await svc.fetch({ url: `${targetBase}/pdf`, maxChars: 10 });
    expect(r.ok).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(10);
  });

  it("HTML 有 <title> + max_chars=20 → 最终长度 ≤ 20（标题也在预算内）", async () => {
    const svc = createFetchService(makeConfig(), silentLogger);
    const r = await svc.fetch({ url: `${targetBase}/normal`, maxChars: 20 });
    expect(r.ok).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(20);
  });
});

describe("对象读取 resolve", () => {
  it("web@ 走通用抓取、跳过 URL 插件，按首个 @ 保留地址与原始 ref", async () => {
    const cfg = makeConfig();
    let providerCalls = 0;
    const provider: FetchProvider = {
      id: "intercept",
      platform: "intercept",
      displayName: "Intercept",
      capabilities: [{ name: "page" }],
      match: () => true,
      fetch: async () => {
        providerCalls += 1;
        return {
          ok: true,
          status: 200,
          contentType: "text/html",
          html: "<html><body>URL 插件接管</body></html>",
        };
      },
    };
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, silentLogger);
    const ref = `web@${targetBase}/normal#x@y`;
    const r = await svc.resolve(ref, { signal: new AbortController().signal });
    expect(r.ok).toBe(true);
    expect(r.ref).toBe(ref);
    expect(r.type).toBe("web.page");
    expect(r).not.toHaveProperty("data");
    expect(r.text).toContain("普通页");
    expect(r.text).not.toContain("URL 插件接管");
    expect(r).toMatchObject({ source: "builtin:web", offset: 0, next_offset: null, truncated: false });
    expect(providerCalls).toBe(0);

    const failed = await svc.resolve(`web@${targetBase}/missing404`);
    expect(failed.ok).toBe(false);
    expect(providerCalls).toBe(0);
  });

  it("web@ 二进制结果不把本机路径当 data 返回", async () => {
    const dir = mkdtempSync(join(tmpdir(), "resolve-web-binary-"));
    try {
      const store = new FetchStore(dir, 60_000, 10 * 1024 * 1024);
      const svc = createFetchService(makeConfig(), silentLogger, undefined, store);
      const r = await svc.resolve(`web@${targetBase}/binary`);
      expect(r.ok).toBe(true);
      expect(r).not.toHaveProperty("data");
      expect(typeof r.text).toBe("string");
      const text = String(r.text);
      expect(text).not.toContain(dir);
      expect(text).not.toContain("本地路径");
      expect(text).toContain("sha256");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("file@ 仅读取 FetchStore 持久文件，返回脱敏信息且不泄露路径", async () => {
    const dir = mkdtempSync(join(tmpdir(), "resolve-file-"));
    try {
      const store = new FetchStore(dir, 60_000, 10 * 1024 * 1024);
      const file = store.put(Buffer.from("hello"), {
        contentType: "text/plain",
        sourceUrl: "https://example.com/a",
      });
      const svc = createFetchService(makeConfig(), silentLogger, undefined, store);
      const ref = `file@${file.id}`;
      const r = await svc.resolve(ref, { signal: new AbortController().signal });
      expect(r.ok).toBe(true);
      expect(r.ref).toBe(ref);
      expect(r.type).toBe("file");
      expect(r.version).toBe(file.id);
      expect(r.data).toMatchObject({
        ref,
        id: file.id,
        contentType: "text/plain",
        size: 5,
      });
      expect(r.data).not.toHaveProperty("path");
      expect(JSON.stringify(r)).not.toContain(dir);

      await expect(svc.resolve(ref, { version: file.id })).resolves.toMatchObject({ ok: true });
      const mismatch = await svc.resolve(ref, { version: "other" });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.code).toBe("OBJECT_VERSION_MISMATCH");
      expect(mismatch.text).toContain("版本");

      for (const bad of ["file@../etc/passwd", `file@${dir}/x`, "file@deadbeef"]) {
        const fail = await svc.resolve(bad);
        expect(fail.ok).toBe(false);
        expect(fail.code).toBe("OBJECT_NOT_FOUND");
        expect(fail.text).not.toContain(dir);
        expect(fail.text).not.toContain("/etc/passwd");
      }

      const noStore = createFetchService(makeConfig(), silentLogger);
      const unavailable = await noStore.resolve(ref);
      expect(unavailable.ok).toBe(false);
      expect(unavailable.code).toBe("OBJECT_NOT_FOUND");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("插件对象读取校验版本、隔离上下文、失败与无权不改投 URL 或其它插件", async () => {
    const root = mkdtempSync(join(tmpdir(), "resolve-plugin-objects-"));
    const counterKey = "__asgResolvePluginCalls";
    try {
      const extDir = join(extensionsDir(root), "demo-objects");
      mkdirSync(extDir, { recursive: true });
      writeFileSync(
        join(extDir, "asg-extension.json"),
        JSON.stringify({
          id: "demo-objects",
          name: "Demo Objects",
          version: "1.0.0",
          api_version: 2,
          provides: [],
          entry: "index.mjs",
          config_schema: {
            type: "object",
            properties: { marker: { type: "string", default: "default" } },
          },
          objects: [
            {
              type: "video.comment",
              schema: {
                type: "array",
                items: { type: "object", properties: { content: { type: "string" } } },
              },
            },
          ],
        }),
        "utf8",
      );
      writeFileSync(
        join(extDir, "index.mjs"),
        [
          "export async function resolve(address, options, ctx) {",
          `  globalThis[${JSON.stringify(counterKey)}] = (globalThis[${JSON.stringify(counterKey)}] ?? 0) + 1;`,
          "  if (address.startsWith('http')) {",
          "    throw Object.assign(new Error('对象无权读取'), { code: 'OBJECT_DENIED' });",
          "  }",
          "  if (address === 'hang') return await new Promise(() => {});",
          "  if (address === 'fixed') return { type: 'video.comment', data: 'x', version: 'v1' };",
          "  return {",
          "    type: 'video.comment',",
          "    data: {",
          "      address,",
          "      version: options.version ?? null,",
          "      signal: options.signal instanceof AbortSignal,",
          "      keys: Object.keys(ctx).sort(),",
          "      config: ctx.pluginConfig ?? null,",
          "      secrets: ctx.pluginSecrets ?? null,",
          "      hasHost: ['config', 'secrets', 'logger'].some((key) => key in ctx),",
          "    },",
          "    version: options.version ?? 'v1',",
          "  };",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const loaded = await loadExtensions(root, {
        extensionConfig: { "demo-objects": { config: { marker: "own" } } },
        extensionSecrets: { "demo-objects": { cookie: "c" } },
      });
      expect(loaded.errors).toEqual([]);

      const cfg = makeConfig();
      cfg.plugins.objects = loaded.objects;
      const svc = createFetchService(cfg, silentLogger);
      delete (globalThis as Record<string, unknown>)[counterKey];

      const signal = new AbortController().signal;
      const r = await svc.resolve("demo-objects@video.comment=123", { version: "v1", signal });
      expect(r.ok).toBe(true);
      expect(r.ref).toBe("demo-objects@video.comment=123");
      expect(r.type).toBe("video.comment");
      expect(r.version).toBe("v1");
      expect(r.data).toMatchObject({
        address: "video.comment=123",
        version: "v1",
        signal: true,
        keys: ["pluginConfig", "pluginSecrets"],
        config: { marker: "own" },
        secrets: { cookie: "c" },
        hasHost: false,
      });

      const mismatch = await svc.resolve("demo-objects@fixed", { version: "v2" });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.code).toBe("OBJECT_VERSION_MISMATCH");
      expect(mismatch.text).toContain("版本");
      expect(mismatch.text).toContain("v2");

      const denied = await svc.resolve(`demo-objects@${targetBase}/normal`);
      expect(denied.ok).toBe(false);
      expect(denied.code).toBe("OBJECT_DENIED");
      expect(denied.text).toContain("无权");
      expect(denied.text).not.toContain("普通页");

      const missing = await svc.resolve(`missing@${targetBase}/normal`);
      expect(missing.ok).toBe(false);
      expect(missing.code).toBe("OBJECT_NOT_FOUND");
      expect(missing.text).not.toContain("普通页");

      const invalidRef = await svc.resolve("not-a-ref");
      expect(invalidRef.ok).toBe(false);
      expect(invalidRef.code).toBe("OBJECT_INVALID_REF");

      const preAborted = new AbortController();
      preAborted.abort();
      const beforeCalls =
        ((globalThis as Record<string, unknown>)[counterKey] as number | undefined) ?? 0;
      const aborted = await svc.resolve("demo-objects@video.comment=1", {
        signal: preAborted.signal,
      });
      expect(aborted.ok).toBe(false);
      expect(aborted.code).toBe("OBJECT_ABORTED");
      expect(
        ((globalThis as Record<string, unknown>)[counterKey] as number | undefined) ?? 0,
      ).toBe(beforeCalls);

      vi.useFakeTimers();
      const controller = new AbortController();
      const pending = svc.resolve("demo-objects@hang", { signal: controller.signal });
      await vi.advanceTimersByTimeAsync(0);
      expect((globalThis as Record<string, unknown>)[counterKey]).toBe(beforeCalls + 1);
      controller.abort();
      const canceled = await pending;
      expect(canceled.ok).toBe(false);
      expect(canceled.code).toBe("OBJECT_ABORTED");
      expect(canceled.text).toContain("取消");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      delete (globalThis as Record<string, unknown>)[counterKey];
      rmSync(root, { recursive: true, force: true });
    }
  });


  it("对象插件自身的中止或超时错误不伪装成调用方取消", async () => {
    const cfg = makeConfig();
    const fake = {
      pluginId: "demo-error",
      objects: [{ type: "note", schema: { type: "object" } }],
      resolve: async () => {
        const error = new Error("插件内部超时");
        error.name = "TimeoutError";
        throw error;
      },
    };
    cfg.plugins.objects = new Map([["demo-error", fake]]) as never;
    const svc = createFetchService(cfg, silentLogger);
    const result = await svc.resolve("demo-error@note=1", { signal: new AbortController().signal });
    expect(result).toMatchObject({ ok: false, code: "OBJECT_RESOLVE_FAILED" });
    expect(result.code).not.toBe("OBJECT_ABORTED");
    expect(result.text).toContain("插件内部超时");
  });

  it("第三方对象引用地址含 NUL 统一返回无效引用，未知插件也先于查找校验", async () => {
    const cfg = makeConfig();
    const svc = createFetchService(cfg, silentLogger);
    const result = await svc.resolve("missing@bad\0address");
    expect(result).toMatchObject({ ok: false, code: "OBJECT_INVALID_REF" });
    expect(result.code).not.toBe("OBJECT_NOT_FOUND");
  });

  it("web / file 保留归属不可被对象插件覆盖", async () => {
    const cfg = makeConfig();
    const fake = (pluginId: string) => ({
      pluginId,
      objects: [{ type: "fake", schema: { type: "object" } }],
      resolve: async () => ({ ref: `${pluginId}@fake`, type: "fake", data: "override" }),
    });
    cfg.plugins.objects = new Map([
      ["web", fake("web")],
      ["file", fake("file")],
    ]) as never;
    const svc = createFetchService(cfg, silentLogger);
    const web = await svc.resolve(`web@${targetBase}/normal`);
    expect(web.ok).toBe(true);
    expect(web).not.toHaveProperty("data");
    expect(web.text).toContain("普通页");
    expect(web.text).not.toContain("override");

    const file = await svc.resolve("file@deadbeef");
    expect(file.ok).toBe(false);
    expect(file.code).toBe("OBJECT_NOT_FOUND");
  });

  it("对象插件错误保留 MCP 重试状态与安全诊断字段", async () => {
    const cfg = makeConfig();
    const fake = {
      pluginId: "demo-mcp",
      objects: [{ type: "note", schema: { type: "object" } }],
      resolve: async () => {
        const error = Object.assign(new Error("MCP 上游调用失败（network）；阶段：connect；可重试"), {
          code: "MCP_UPSTREAM",
          category: "network",
          status: 503,
          retryable: true,
          retryAfterMs: 1200,
          upstreamCode: "ECONNREFUSED",
          networkStage: "connect",
          secret: "MUST_NOT_ESCAPE",
        });
        throw error;
      },
    };
    cfg.plugins.objects = new Map([["demo-mcp", fake]]) as never;
    const svc = createFetchService(cfg, silentLogger);
    const result = await svc.resolve("demo-mcp@note=1", {
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "MCP_UPSTREAM",
      category: "network",
      status: 503,
      retryable: true,
      retryAfterMs: 1200,
      upstreamCode: "ECONNREFUSED",
      networkStage: "connect",
      text: expect.stringContaining("可重试"),
    });
    expect(result.text).not.toContain("MUST_NOT_ESCAPE");
    expect(JSON.stringify(result)).not.toContain("MUST_NOT_ESCAPE");
  });
});
