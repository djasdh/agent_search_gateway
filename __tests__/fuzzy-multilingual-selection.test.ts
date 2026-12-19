/** 多语模糊选源契约：描述仅用于发现，能力别名不参与路由，精确优先且歧义拒绝。 */
import { describe, expect, it } from "vitest";
import { discoverCapabilities } from "../src/capabilities/catalog.js";
import type {
  CategoryDefinitionEntry,
  ResolvedSourceCapability,
  SourceCatalog,
  SourceDescriptor,
} from "../src/engines/source-catalog.js";
import { resolveFuzzySelection } from "../src/search/fuzzy-selection.js";

interface CapabilitySpec {
  category: string;
  description?: string;
  aliases?: readonly string[];
}

interface SourceSpec {
  id: string;
  displayName: string;
  description?: string;
  aliases?: readonly string[];
  capabilities: readonly CapabilitySpec[];
}

function capabilityOf(spec: CapabilitySpec): ResolvedSourceCapability {
  const capability: ResolvedSourceCapability = {
    category: spec.category,
    own: false,
    requiresQuery: true,
    multiCategory: true,
  };
  if (spec.description !== undefined) capability.description = spec.description;
  if (spec.aliases !== undefined) capability.aliases = [...spec.aliases];
  return capability;
}

function sourceOf(spec: SourceSpec): SourceDescriptor {
  const name = spec.id.slice(spec.id.indexOf(":") + 1);
  const source: SourceDescriptor = {
    id: spec.id,
    group: "gateway.search",
    name,
    displayName: spec.displayName,
    kind: "gateway",
    account: name,
    aliases: [...(spec.aliases ?? [])],
    capabilities: spec.capabilities.map(capabilityOf),
    enabled: true,
    available: true,
  };
  if (spec.description !== undefined) source.description = spec.description;
  return source;
}

function categoryEntries(sources: readonly SourceDescriptor[]): CategoryDefinitionEntry[] {
  const byName = new Map<string, CategoryDefinitionEntry>();
  for (const source of sources) {
    for (const capability of source.capabilities) {
      const existing = byName.get(capability.category);
      if (existing) {
        existing.sources.push(source.id);
        continue;
      }
      byName.set(capability.category, {
        name: capability.category,
        kind: "owned",
        requiresQuery: true,
        sources: [source.id],
      });
    }
  }
  return [...byName.values()];
}

function catalogOf(specs: readonly SourceSpec[]): SourceCatalog {
  const sources = specs.map(sourceOf);
  const categories = categoryEntries(sources);
  return {
    sources,
    byId: new Map(sources.map((source) => [source.id, source])),
    categories,
    categoryByName: new Map(categories.map((category) => [category.name, category])),
    conflicts: [],
    warnings: [],
  };
}

function labelsOf(results: Awaited<ReturnType<typeof discoverCapabilities>>["results"]): string[] {
  return results.map((item) => {
    if (item.tool === "object") throw new Error("此夹具未注册对象");
    const capability = item.tool === "search" ? item.capability.category : item.capability.name;
    return `${item.tool}|${item.sourceId}|${capability}`;
  });
}

describe("模糊多语选源契约", () => {
  it("能力 aliases 仅用于能力目录发现，不参与 fuzzy 类别路由", async () => {
    const catalog = catalogOf([
      {
        id: "gateway.search:atlas",
        displayName: "Atlas Reports",
        capabilities: [
          {
            category: "reports",
            description: "年度报告与统计摘要",
            aliases: ["年度报告", "bilan"],
          },
        ],
      },
    ]);
    const tokens = ["年度报告", "bilan", "gateway.search:atlas:年度报告"];
    const decisions = tokens.map((categories) =>
      resolveFuzzySelection(catalog, { query: "x", categories, match: "fuzzy" }).ok,
    );
    expect(decisions).toEqual([false, false, false]);

    const discovered = await discoverCapabilities(
      { search: catalog },
      { query: "年度报告", limit: 10 },
    );
    expect(labelsOf(discovered.results)).toEqual(["search|gateway.search:atlas|reports"]);
    expect(discovered.results[0]?.capability.description).toBe("年度报告与统计摘要");
  });

  it("源说明与能力说明仅用于能力发现，不参与 fuzzy 选源或类别路由", async () => {
    const catalog = catalogOf([
      {
        id: "gateway.search:alpha",
        displayName: "Alpha",
        description: "source_description_marker",
        capabilities: [
          {
            category: "general",
            description: "capability_description_marker",
          },
        ],
      },
    ]);
    const engine = resolveFuzzySelection(catalog, {
      query: "x",
      engines: "source_description_marker",
      match: "fuzzy",
    });
    expect(engine.ok).toBe(false);

    const category = resolveFuzzySelection(catalog, {
      query: "x",
      categories: "capability_description_marker",
      match: "fuzzy",
    });
    expect(category.ok).toBe(false);

    const discovered = await discoverCapabilities(
      { search: catalog },
      { query: "capability_description_marker", limit: 10 },
    );
    expect(labelsOf(discovered.results)).toEqual(["search|gateway.search:alpha|general"]);
    expect(discovered.results[0]?.description).toBe("source_description_marker");
    expect(discovered.results[0]?.capability.description).toBe("capability_description_marker");
  });

  it("多语错拼、组合字符与 Unicode 空白可近似解析唯一源与类别", () => {
    const catalog = catalogOf([
      {
        id: "gateway.search:alpha",
        displayName: "Café 東京",
        aliases: ["café"],
        capabilities: [{ category: "actualites" }],
      },
      {
        id: "gateway.search:beta",
        displayName: "München News",
        aliases: ["münchen"],
        capabilities: [{ category: "general" }],
      },
      {
        id: "gateway.search:gamma",
        displayName: "한국 검색",
        aliases: ["한국"],
        capabilities: [{ category: "general" }],
      },
    ]);
    const engineCases: Array<[string, string]> = [
      ["cafe\u0301", "gateway.search:alpha"],
      ["Café\u3000東京", "gateway.search:alpha"],
      ["Café\u2003東京", "gateway.search:alpha"],
      ["Munchen", "gateway.search:beta"],
      ["Münchn", "gateway.search:beta"],
      ["한국", "gateway.search:gamma"],
    ];
    const engines = engineCases.map(([token]) => {
      const resolved = resolveFuzzySelection(catalog, {
        query: "x",
        engines: token,
        match: "fuzzy",
      });
      return resolved.ok ? resolved.params.engines : undefined;
    });
    expect(engines).toEqual(engineCases.map(([, expected]) => expected));

    const categoryCases: Array<[string, string]> = [
      ["actualités", "actualites"],
      ["actualite", "actualites"],
    ];
    const categories = categoryCases.map(([token]) => {
      const resolved = resolveFuzzySelection(catalog, {
        query: "x",
        categories: token,
        match: "fuzzy",
      });
      return resolved.ok ? resolved.params.categories : undefined;
    });
    expect(categories).toEqual(categoryCases.map(([, expected]) => expected));
  });

  it("精确标识优先于近似命中，歧义与未知均拒绝且不猜默认源", () => {
    const catalog = catalogOf([
      {
        id: "gateway.search:alpha",
        displayName: "Search Alpha",
        aliases: ["shared_alias"],
        capabilities: [{ category: "reports" }],
      },
      {
        id: "gateway.search:alpah",
        displayName: "Search Alpah",
        aliases: ["shared_alias"],
        capabilities: [{ category: "reportz" }],
      },
    ]);
    const exactEngine = resolveFuzzySelection(catalog, {
      query: "x",
      engines: "gateway.search:alpha",
      match: "fuzzy",
    });
    expect(exactEngine.ok).toBe(true);
    if (exactEngine.ok) expect(exactEngine.params.engines).toBe("gateway.search:alpha");

    const exactCategory = resolveFuzzySelection(catalog, {
      query: "x",
      categories: "reports",
      match: "fuzzy",
    });
    expect(exactCategory.ok).toBe(true);
    if (exactCategory.ok) expect(exactCategory.params.categories).toBe("reports");

    const rejected = [
      resolveFuzzySelection(catalog, { query: "x", engines: "shared_alias", match: "fuzzy" }).ok,
      resolveFuzzySelection(catalog, { query: "x", engines: "search_alpa", match: "fuzzy" }).ok,
      resolveFuzzySelection(catalog, { query: "x", engines: "zz_unknown", match: "fuzzy" }).ok,
      resolveFuzzySelection(catalog, { query: "x", categories: "report", match: "fuzzy" }).ok,
      resolveFuzzySelection(catalog, { query: "x", categories: "zz_unknown", match: "fuzzy" }).ok,
    ];
    expect(rejected).toEqual([false, false, false, false, false]);
  });
});
