import { describe, expect, it, vi } from "vitest";
import {
  createFetchProviderRegistry,
  FETCH_PROVIDER_SELECTION_ERROR_MESSAGE,
} from "../src/fetch/plugins/index.js";
import type {
  FetchProvider,
  FetchProviderContext,
  FetchProviderResult,
} from "../src/fetch/plugins/types.js";
import { directFetch, type DirectFetchDeps } from "../src/fetch/direct.js";
import type { Logger } from "../src/logger.js";
import { directDeps, makeSettings } from "./helpers/settings.js";

const SELECTION_ERROR_MESSAGE = FETCH_PROVIDER_SELECTION_ERROR_MESSAGE;

function ctx(): FetchProviderContext {
  return {};
}

function fakeProvider(
  id: string,
  match: (url: URL) => boolean,
  extra: Partial<FetchProvider> = {},
): FetchProvider {
  return {
    id,
    platform: id,
    displayName: id,
    capabilities: [],
    match,
    async fetch(): Promise<FetchProviderResult> {
      return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from("ok") };
    },
    ...extra,
  };
}

function captureThrow(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("FetchProviderRegistry", () => {
  it("按注册顺序返回第一个命中者", () => {
    const first = fakeProvider("first", () => true);
    const second = fakeProvider("second", () => true);
    const registry = createFetchProviderRegistry([first, second]);
    expect(registry.find(new URL("https://example.com/"), ctx())?.id).toBe("first");
    expect(registry.list().map((p) => p.id)).toEqual(["first", "second"]);
  });

  it("重复 id 构造时直接抛错", () => {
    expect(() =>
      createFetchProviderRegistry([fakeProvider("dup", () => true), fakeProvider("dup", () => true)]),
    ).toThrow(/重复/);
  });

  it("enabled=false 的 provider 被跳过", () => {
    const disabled = fakeProvider("disabled", () => true, { enabled: () => false });
    const enabled = fakeProvider("enabled", () => true);
    const registry = createFetchProviderRegistry([disabled, enabled]);
    expect(registry.find(new URL("https://example.com/"), ctx())?.id).toBe("enabled");
  });

  it("match 抛错必须立即停止并报告固定错误，不尝试后续 provider", () => {
    let okCalls = 0;
    const broken = fakeProvider("broken", () => {
      throw new Error("match secret detail");
    });
    const ok = fakeProvider("ok", () => {
      okCalls += 1;
      return true;
    });
    const registry = createFetchProviderRegistry([broken, ok]);
    const error = captureThrow(() => registry.find(new URL("https://example.com/"), ctx()));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: SELECTION_ERROR_MESSAGE });
    expect(String(error)).not.toContain("match secret detail");
    expect(okCalls).toBe(0);
  });

  it("enabled 抛错必须立即停止并报告固定错误，不执行该 provider 的 match 与后续 provider", () => {
    let brokenMatchCalls = 0;
    let okCalls = 0;
    const broken = fakeProvider(
      "broken",
      () => {
        brokenMatchCalls += 1;
        return true;
      },
      {
        enabled: () => {
          throw new Error("enabled secret detail");
        },
      },
    );
    const ok = fakeProvider("ok", () => {
      okCalls += 1;
      return true;
    });
    const registry = createFetchProviderRegistry([broken, ok]);
    const error = captureThrow(() => registry.find(new URL("https://example.com/"), ctx()));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: SELECTION_ERROR_MESSAGE });
    expect(String(error)).not.toContain("enabled secret detail");
    expect(brokenMatchCalls).toBe(0);
    expect(okCalls).toBe(0);
  });
});

describe("createFetchProviderRegistry 外部扩展合并", () => {
  it("外部 provider 按加载顺序注册", () => {
    const external = fakeProvider("weibo", () => true, {
      displayName: "外部微博",
      capabilities: [{ name: "post" }],
    });

    const registry = createFetchProviderRegistry([external]);

    expect(registry.list().map((provider) => provider.id)).toEqual(["weibo"]);
    expect(registry.list()[0]).toBe(external);
    expect(registry.find(new URL("https://example.com/"), ctx())).toBe(external);
  });

  it("多个外部 provider 保持加载顺序", () => {
    const first = fakeProvider("demo", () => true);
    const second = fakeProvider("another", () => true);
    const registry = createFetchProviderRegistry([first, second]);

    expect(registry.list().map((provider) => provider.id)).toEqual(["demo", "another"]);
    expect(registry.find(new URL("https://example.com/"), ctx())?.id).toBe("demo");
  });

  it("没有外部 provider 时注册表为空", () => {
    const registry = createFetchProviderRegistry([]);
    expect(registry.list()).toEqual([]);
    expect(registry.find(new URL("https://example.com/"), ctx())).toBeUndefined();
  });

  it("外部 provider 自身 id 重复时构造抛错", () => {
    expect(() =>
      createFetchProviderRegistry([fakeProvider("dup", () => true), fakeProvider("dup", () => true)]),
    ).toThrow(/重复/);
  });
});

describe("directFetch 显式 provider 契约", () => {
  it("未显式传入 provider 时不读取旧 deps.plugins.registry，直接走通用抓取", async () => {
    let pluginCalls = 0;
    const provider = fakeProvider("legacy-registry", () => true, {
      async fetch() {
        pluginCalls += 1;
        return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from("插件") };
      },
    });
    const deps = {
      ...directDeps(makeSettings({ fetch: { block_private_ips: false } })),
      plugins: { registry: createFetchProviderRegistry([provider]) },
    } as unknown as DirectFetchDeps;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<html><body><p>通用抓取正文</p></body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    try {
      const result = await directFetch(deps, "https://example.com/legacy");
      expect(result.ok).toBe(true);
      expect(result.plugin).toBeUndefined();
      expect(result.html).toContain("通用抓取正文");
      expect(pluginCalls).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("显式 provider 直接使用，不再执行 enabled / match 判定", async () => {
    let enabledCalls = 0;
    let matchCalls = 0;
    let fetchCalls = 0;
    const provider = fakeProvider(
      "explicit-id",
      () => {
        matchCalls += 1;
        return false;
      },
      {
        displayName: "展示名",
        enabled: () => {
          enabledCalls += 1;
          return false;
        },
        async fetch() {
          fetchCalls += 1;
          return {
            ok: true,
            status: 200,
            contentType: "text/plain",
            bytes: Buffer.from("explicit"),
          };
        },
      },
    );
    const deps = directDeps(makeSettings({ fetch: { block_private_ips: false } }));
    const result = await directFetch(deps, "https://example.com/explicit", undefined, { provider });
    expect(result).toMatchObject({ ok: true, plugin: "explicit-id", text: "explicit" });
    expect(enabledCalls).toBe(0);
    expect(matchCalls).toBe(0);
    expect(fetchCalls).toBe(1);
  });

  it("provider 身份、结果标注与日志使用 id，不依赖旧 name", async () => {
    const lines: string[] = [];
    const logger = {
      debug: (message: string) => lines.push(message),
      info: () => {},
      warn: () => {},
      error: () => {},
      close: () => {},
    } as unknown as Logger;
    const provider = fakeProvider("stable-provider-id", () => true, {
      displayName: "展示名",
    });
    const deps = directDeps(makeSettings({ fetch: { block_private_ips: false } }));
    const result = await directFetch(deps, "https://example.com/id", logger, { provider });
    expect(result).toMatchObject({ ok: true, plugin: "stable-provider-id", text: "ok" });
    expect(lines.join("\n")).toContain("stable-provider-id");
    expect(lines.join("\n")).not.toContain("展示名");
  });

  it("插件只拿到运行期请求信号，不接收宿主 settings/secrets/getSecret/logger", async () => {
    let seenKeys: string[] = [];
    let seenSignal: unknown;
    const provider = fakeProvider("probe", () => true, {
      async fetch(_url, ctx) {
        seenKeys = Object.keys(ctx as unknown as Record<string, unknown>).sort();
        seenSignal = ctx.signal;
        return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from("ok") };
      },
    });
    const settings = makeSettings({ fetch: { block_private_ips: false } });
    const deps = directDeps(settings);

    const result = await directFetch(deps, "https://example.com/probe", undefined, { provider });
    expect(result.ok).toBe(true);
    expect(result.plugin).toBe("probe");
    expect(seenKeys).toEqual(["signal"]);
    expect(seenSignal).toBeInstanceOf(AbortSignal);
  });

  it("插件错误（403/405/429 或自定义码）不回退通用抓取", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      for (const [status, code] of [
        [403, undefined],
        [405, undefined],
        [429, undefined],
        [403, "CUSTOM_DENIED"],
      ] as const) {
        let calls = 0;
        const provider = fakeProvider("blocked", () => true, {
          async fetch() {
            calls += 1;
            return {
              ok: false,
              status,
              ...(code ? { errorCode: code } : {}),
              errorMessage: "插件拒绝",
            };
          },
        });
        const deps = directDeps(makeSettings({ fetch: { block_private_ips: false } }));

        const result = await directFetch(deps, "https://plugin.example/blocked", undefined, {
          provider,
        });
        expect(calls).toBe(1);
        expect(result.ok).toBe(false);
        expect(result.plugin).toBe("blocked");
        expect(result.errorKind).toBe("http");
        expect(result.status).toBe(status);
        expect(result.errorCode).toBe(code);
        expect(fetchSpy).not.toHaveBeenCalled();
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
