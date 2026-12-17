import { afterEach, describe, expect, it } from "vitest";
import type { EngineProvider, SourceCapability } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import {
  buildSourceCatalog,
  withLegacySearxngSources,
} from "../src/engines/source-catalog.js";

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
    routing: () => capabilities.map((cap) => cap.category),
    capabilities: () => capabilities,
    available: () => true,
    runtime: {
      kind: "search",
      plan: () => ({ hot: false }),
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
    // 目录其余部分不受影响。
    expect(catalog.byId.get("searxng")?.enabled).toBe(true);
  });

  it("SearXNG 虚拟源与具名虚拟源显式声明 page", () => {
    const catalog = buildSourceCatalog({ config: { search: {} }, secrets: {} });
    const searxng = catalog.byId.get("searxng")!;
    expect(searxng.capabilities.length).toBeGreaterThan(0);
    for (const cap of searxng.capabilities) {
      expect(cap.recall).toEqual({ mode: "page" });
    }

    withLegacySearxngSources(catalog, ["searxng:brave", "searxng:"]);
    const legacy = catalog.byId.get("searxng:brave")!;
    expect(legacy.searxngEngine).toBe("brave");
    expect(legacy.capabilities).toHaveLength(1);
    expect(legacy.capabilities[0]!.recall).toEqual({ mode: "page" });
    expect(catalog.byId.has("searxng:")).toBe(false);
  });
});
