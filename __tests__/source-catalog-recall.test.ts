import { afterEach, describe, expect, it } from "vitest";
import type { EngineProvider, SourceCapability } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import {
  buildSourceCatalog,
} from "../src/engines/source-catalog.js";
import { defaultSettings } from "../src/settings/index.js";
import { settingsSchema } from "../src/settings/schema.js";
import { configureWeb, makeSettings } from "./helpers/settings.js";

afterEach(() => {
  resetExternalEngineProvidersForTests();
});

function testProvider(
  id: string,
  name: string,
  capabilities: SourceCapability[],
): EngineProvider {
  return {
    id,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName: name,
    capabilities: () => capabilities,
    available: () => true,
    runtime: {
      kind: "search",
      search: async () => ({ ok: true, latencyMs: 0, results: [] }),
    },
  };
}

function buildWithProvider(provider: EngineProvider) {
  setExternalEngineProviders([provider]);
  return buildSourceCatalog({ config: { search: {} }, secrets: {} });
}

describe("source-catalog recall 声明", () => {
  it("透传并归一化合法 recall 声明", () => {
    const provider = testProvider("gateway.search:recall_ok", "recall_ok", [
      {
        category: "general",
        recall: { mode: "count", defaultLimit: 20, maxLimit: 50, adjustable: false },
      },
      {
        category: "news",
        recall: {
          mode: "count",
          defaultLimit: 10.9,
          maxLimit: 8,
          adjustable: true,
          extra: "ignored",
        } as SourceCapability["recall"],
      },
      {
        category: "finance",
        recall: { mode: "page", defaultLimit: 5 } as unknown as SourceCapability["recall"],
      },
      { category: "images" },
    ]);
    const catalog = buildWithProvider(provider);
    const caps = catalog.byId.get("gateway.search:recall_ok")!.capabilities;
    expect(caps.find((cap) => cap.category === "general")?.recall).toEqual({
      mode: "count",
      defaultLimit: 20,
      maxLimit: 50,
      adjustable: false,
    });
    expect(caps.find((cap) => cap.category === "news")?.recall).toEqual({
      mode: "count",
      defaultLimit: 8,
      maxLimit: 8,
      adjustable: true,
    });
    expect(caps.find((cap) => cap.category === "finance")?.recall).toEqual({ mode: "page" });
    expect(caps.find((cap) => cap.category === "images")?.recall).toBeUndefined();
    expect(catalog.warnings).toEqual([]);
  });

  it("非法 recall 声明被隔离：不抛错、保留类别、忽略非法字段并记录警告", () => {
    const provider = testProvider("gateway.search:recall_bad", "recall_bad", [
      { category: "general", recall: { mode: "source" } },
      { category: "news", recall: { mode: "bogus" } as unknown as SourceCapability["recall"] },
      { category: "finance", recall: { mode: "count", defaultLimit: 0 } },
      { category: "images", recall: { mode: "count", maxLimit: Number.NaN } },
      {
        category: "videos",
        recall: { mode: "count", adjustable: "false" } as unknown as SourceCapability["recall"],
      },
      { category: "science", recall: null as unknown as SourceCapability["recall"] },
    ]);
    const catalog = buildWithProvider(provider);
    const source = catalog.byId.get("gateway.search:recall_bad");
    expect(source).toBeDefined();
    expect(source!.capabilities.map((cap) => cap.category)).toEqual([
      "general",
      "news",
      "finance",
      "images",
      "videos",
      "science",
    ]);
    expect(source!.capabilities.find((cap) => cap.category === "general")?.recall).toEqual({
      mode: "source",
    });
    for (const category of ["news", "finance", "images", "videos", "science"]) {
      expect(source!.capabilities.find((cap) => cap.category === category)?.recall).toBeUndefined();
    }
    expect(catalog.warnings).toHaveLength(5);
    for (const warning of catalog.warnings) {
      expect(warning).toContain("gateway.search:recall_bad");
      expect(warning).toContain("recall");
    }
    // 目录其余部分不受影响；未配置 search.sources 时不隐式注册 SearXNG。
    expect(catalog.byId.has("searxng")).toBe(false);
  });

  it("缺失或抛错的 capabilities 被隔离并记录警告，不按旧 routing / plan 推导", () => {
    const id = "gateway.search:legacy_probe";
    const legacy = {
      ...testProvider(id, "legacy_probe", []),
      capabilities: undefined,
      routing: () => ["category:legacy_probe"],
    } as unknown as EngineProvider;
    (legacy.runtime as unknown as { plan: () => { hot: boolean } }).plan = () => ({ hot: false });
    const missingCatalog = buildWithProvider(legacy);
    expect(missingCatalog.byId.get(id)?.capabilities).toEqual([]);
    expect(
      missingCatalog.warnings.some(
        (warning) => warning.includes(id) && warning.includes("capabilities"),
      ),
    ).toBe(true);

    const throwing = {
      ...testProvider(id, "legacy_probe", []),
      capabilities: () => {
        throw new Error("capabilities boom");
      },
    } as EngineProvider;
    const throwingCatalog = buildWithProvider(throwing);
    expect(throwingCatalog.byId.get(id)?.capabilities).toEqual([]);
    expect(
      throwingCatalog.warnings.some(
        (warning) => warning.includes(id) && warning.includes("capabilities boom"),
      ),
    ).toBe(true);

    const reverseId = "gateway.reverse_image:no_caps";
    const reverse = {
      ...testProvider(reverseId, "no_caps", []),
      group: "gateway.reverse_image",
      capabilities: undefined,
    } as unknown as EngineProvider;
    const reverseCatalog = buildWithProvider(reverse);
    expect(reverseCatalog.byId.get(reverseId)?.capabilities).toEqual([]);
    expect(
      reverseCatalog.warnings.some(
        (warning) => warning.includes(reverseId) && warning.includes("capabilities"),
      ),
    ).toBe(true);
  });

  it("默认 search.sources 为 {}，未配置时不注册也不探测 SearXNG", () => {
    expect(defaultSettings().search.sources).toEqual({});
    const catalog = buildSourceCatalog({ config: { search: {} }, secrets: {} });
    expect(catalog.byId.has("searxng")).toBe(false);
    expect(catalog.sources.some((source) => source.kind === "searxng")).toBe(false);
  });

  it("显式注册 SearXNG 后聚合源与具名源保留 page recall，并记录已配置的具名路由类别", () => {
    const catalog = buildSourceCatalog({
      config: {
        search: {
          sources: {
            searxng: { type: "searxng", url: "http://searxng.test", timeout_ms: 5000 },
          },
          routing: { categories: { general: { resident: ["searxng:brave", "searxng:"] } } },
        },
      },
      secrets: {},
    });
    const searxng = catalog.byId.get("searxng")!;
    expect(searxng.capabilities.length).toBeGreaterThan(0);
    for (const cap of searxng.capabilities) {
      expect(cap.recall).toEqual({ mode: "page" });
    }

    const named = catalog.byId.get("searxng:brave")!;
    expect(named.parentId).toBe("searxng");
    expect(named.kind).toBe("searxng");
    expect(named.capabilities.length).toBeGreaterThan(0);
    expect(named.capabilities.every((cap) => cap.recall?.mode === "page")).toBe(true);
    expect(named.configuredRoutingCategories).toEqual(["general"]);
    expect(catalog.byId.has("searxng:")).toBe(false);
  });

  it("search.sources 按实例 ID 注册，具名引擎使用 <id>:引擎 且不生成固定 searxng", () => {
    const catalog = buildSourceCatalog({
      config: {
        search: {
          sources: {
            web: { type: "searxng", url: "http://web.test", timeout_ms: 5000 },
          },
          routing: { categories: { general: { resident: ["web:google"] } } },
        },
      },
      secrets: {},
    });
    const web = catalog.byId.get("web");
    expect(web).toMatchObject({ id: "web", kind: "searxng" });
    expect(catalog.byId.get("web:google")?.parentId).toBe("web");
    expect(catalog.byId.has("searxng")).toBe(false);
    expect(catalog.byId.has("searxng:google")).toBe(false);
  });

  it("旧顶层 searxng 与 routing.searxng_role 配置被严格拒绝并指出字段", () => {
    expect(() =>
      settingsSchema.parse({ searxng: { url: "http://searxng.test", timeout_ms: 5000 } }),
    ).toThrow(/searxng/);
    expect(() =>
      settingsSchema.parse({ search: { routing: { searxng_role: "fallback" } } }),
    ).toThrow(/searxng_role/);
  });
});

describe("configureWeb 测试助手", () => {
  it("默认注册 searxng 实例并配置类别角色，已有实例配置保持不变", () => {
    const settings = makeSettings({
      search: {
        sources: {
          searxng: { type: "searxng", url: "http://custom.test", timeout_ms: 123 },
        },
      },
    });
    configureWeb(settings, "resident");
    expect(settings.search.sources.searxng).toEqual({
      type: "searxng",
      url: "http://custom.test",
      timeout_ms: 123,
    });
    expect(settings.search.routing.categories.general?.resident).toContain("searxng");
    expect(settings.search.routing.categories.images?.resident).toContain("searxng");
  });

  it("未预置实例时按默认连接配置注册，exclude 时删除实例及引用", () => {
    const settings = makeSettings();
    configureWeb(settings);
    expect(settings.search.sources.searxng).toMatchObject({
      type: "searxng",
      timeout_ms: 5000,
    });
    expect(settings.search.routing.categories.general?.fallback).toContain("searxng");
    configureWeb(settings, "exclude");
    expect(settings.search.sources.searxng).toBeUndefined();
    expect(settings.search.routing.categories.general?.fallback ?? []).not.toContain("searxng");
  });
});
