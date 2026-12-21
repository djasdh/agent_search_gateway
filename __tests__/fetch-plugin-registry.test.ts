import { describe, expect, it, vi } from "vitest";
import {
  createFetchProviderRegistry,
  FetchSourceInvalidError,
} from "../src/fetch/plugins/index.js";
import type {
  FetchProvider,
  FetchProviderResult,
} from "../src/fetch/plugins/types.js";
import { directFetch, type DirectFetchDeps } from "../src/fetch/direct.js";
import type { Logger } from "../src/logger.js";
import { directDeps, makeSettings } from "./helpers/settings.js";

const SELECTION_ERROR_MESSAGE = "取件插件匹配失败";

const target = new URL("https://example.com/");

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
  it("按注册顺序返回匹配插件", () => {
    const first = fakeProvider("first", () => true);
    const second = fakeProvider("second", () => true);
    const registry = createFetchProviderRegistry([first, second]);
    expect([...registry.candidates(target)]).toEqual([first, second]);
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
    expect([...registry.candidates(target)]).toEqual([enabled]);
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
    const error = captureThrow(() => registry.candidates(target).next());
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
    const error = captureThrow(() => registry.candidates(target).next());
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: SELECTION_ERROR_MESSAGE });
    expect(String(error)).not.toContain("enabled secret detail");
    expect(brokenMatchCalls).toBe(0);
    expect(okCalls).toBe(0);
  });

  it("candidates 按顺序懒匹配、忽略 available，后续钩子在被请求前不调用", () => {
    const calls: string[] = [];
    const providers = [
      fakeProvider("skip", () => {
        calls.push("skip.match");
        return false;
      }),
      fakeProvider(
        "disabled",
        () => {
          calls.push("disabled.match");
          return true;
        },
        {
          enabled: () => {
            calls.push("disabled.enabled");
            return false;
          },
        },
      ),
      fakeProvider(
        "first",
        () => {
          calls.push("first.match");
          return true;
        },
        {
          available: () => {
            calls.push("first.available");
            return true;
          },
        },
      ),
      fakeProvider("second", () => {
        calls.push("second.match");
        return true;
      }),
    ];
    const registry = createFetchProviderRegistry(providers);
    const iterator = registry.candidates(target);

    expect(iterator.next()).toMatchObject({ done: false, value: { id: "first" } });
    expect(calls).toEqual(["skip.match", "disabled.enabled", "first.match"]);
    expect(iterator.next()).toMatchObject({ done: false, value: { id: "second" } });
    expect(iterator.next().done).toBe(true);
    expect(calls).toEqual([
      "skip.match",
      "disabled.enabled",
      "first.match",
      "second.match",
    ]);
  });

  it("candidates 优先产出指定来源，之后按原顺序产出其余匹配项且不重复", () => {
    const registry = createFetchProviderRegistry([
      fakeProvider("a", () => true),
      fakeProvider("b", () => true),
      fakeProvider("c", () => true),
    ]);
    const matched = [...registry.candidates(target, "c")];
    expect(matched.map((provider) => provider.id)).toEqual(["c", "a", "b"]);
  });

  it("candidates 指定来源未知、禁用或不匹配时抛 FetchSourceInvalidError", () => {
    const invalid = (
      providers: FetchProvider[],
      source: string,
    ): unknown => {
      const registry = createFetchProviderRegistry(providers);
      return captureThrow(() => registry.candidates(target, source).next());
    };

    const unknown = invalid([], "missing");
    expect(unknown).toBeInstanceOf(FetchSourceInvalidError);
    expect(unknown).toMatchObject({ sourceId: "missing", reason: "unknown" });

    const disabled = invalid(
      [fakeProvider("target", () => true, { enabled: () => false })],
      "target",
    );
    expect(disabled).toMatchObject({ sourceId: "target", reason: "disabled" });

    const noMatch = invalid([fakeProvider("target", () => false)], "target");
    expect(noMatch).toMatchObject({ sourceId: "target", reason: "no_match" });
  });

  it("candidates 指定来源的 enabled/match 抛错仍只报固定脱敏错误并停止", () => {
    let otherCalls = 0;
    const broken = fakeProvider("broken", () => {
      throw new Error("secret hook detail");
    });
    const other = fakeProvider("other", () => {
      otherCalls += 1;
      return true;
    });
    const registry = createFetchProviderRegistry([other, broken]);
    const error = captureThrow(() => registry.candidates(target, "broken").next());
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: SELECTION_ERROR_MESSAGE });
    expect(String(error)).not.toContain("secret hook detail");
    expect(otherCalls).toBe(0);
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
    expect([...registry.candidates(target)]).toEqual([external]);
  });

  it("多个外部 provider 保持加载顺序", () => {
    const first = fakeProvider("demo", () => true);
    const second = fakeProvider("another", () => true);
    const registry = createFetchProviderRegistry([first, second]);

    expect(registry.list().map((provider) => provider.id)).toEqual(["demo", "another"]);
    expect(registry.candidates(target).next().value).toBe(first);
  });

  it("没有外部 provider 时注册表为空", () => {
    const registry = createFetchProviderRegistry([]);
    expect(registry.list()).toEqual([]);
    expect([...registry.candidates(target)]).toEqual([]);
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
