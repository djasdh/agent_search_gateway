/** 能力说明与多语检索：覆盖组合字符、Unicode 空白、全角与多语错拼，说明保留且不改变路由。 */
import { describe, expect, it } from "vitest";
import { discoverCapabilities } from "../src/capabilities/catalog.js";
import type {
  CategoryDefinitionEntry,
  ResolvedSourceCapability,
  SourceCatalog,
  SourceDescriptor,
} from "../src/engines/source-catalog.js";
import type { FetchProvider } from "../src/fetch/plugins/types.js";

interface CapabilitySpec {
  category: string;
  description?: string;
  aliases?: readonly string[];
  examples?: readonly string[];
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
  if (spec.examples !== undefined) capability.examples = [...spec.examples];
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

function categoriesOf(sources: readonly SourceDescriptor[]): CategoryDefinitionEntry[] {
  const seen = new Map<string, CategoryDefinitionEntry>();
  for (const source of sources) {
    for (const capability of source.capabilities) {
      if (seen.has(capability.category)) continue;
      seen.set(capability.category, {
        name: capability.category,
        kind: "owned",
        requiresQuery: true,
        sources: [source.id],
      });
    }
  }
  return [...seen.values()];
}

function catalogOf(specs: readonly SourceSpec[]): SourceCatalog {
  const sources = specs.map(sourceOf);
  const categories = categoriesOf(sources);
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

function fetchProviderOf(): FetchProvider {
  return {
    id: "fetch:paper",
    platform: "paper",
    displayName: "论文抓取",
    description: "获取学术论文与研究报告",
    aliases: ["scholar"],
    capabilities: [
      {
        name: "pdf",
        description: "抓取期刊论文 PDF 全文",
        aliases: ["论文下载"],
        examples: ["https://paper.example/article.pdf"],
      },
    ],
    match: () => false,
    enabled: () => true,
    available: () => true,
    fetch: async () => ({ ok: false }),
  };
}

const CATALOG = catalogOf([
  {
    id: "gateway.search:paris",
    displayName: "Recherche Paris",
    description: "Archives municipales et documents historiques",
    capabilities: [
      {
        category: "general",
        description: "Café, restaurants et promenades à Paris",
        aliases: ["promenade"],
      },
    ],
  },
  {
    id: "gateway.search:tokyo",
    displayName: "東京検索",
    description: "日本語のニュースと天気予報",
    capabilities: [
      {
        category: "local",
        description: "渋谷のカフェと書店を検索",
        aliases: ["渋谷カフェ"],
      },
    ],
  },
  {
    id: "gateway.search:seoul",
    displayName: "서울 검색",
    description: "한국어 뉴스와 날씨",
    capabilities: [
      {
        category: "general",
        description: "한국어 문서 검색",
      },
    ],
  },
  {
    id: "gateway.search:arab",
    displayName: "بحث",
    description: "محرك بحث عربي",
    capabilities: [
      {
        category: "news",
        description: "الأخبار والطقس اليوم",
      },
    ],
  },
]);

describe("能力说明与多语检索契约", () => {
  it.each([
    ["cafe\u0301", "search|gateway.search:paris|general"],
    ["ｃａｆｅ\u0301　ｒｅｓｔａｕｒａｎｔｓ", "search|gateway.search:paris|general"],
    ["café\u2003restaurants", "search|gateway.search:paris|general"],
    ["restarants", "search|gateway.search:paris|general"],
    ["カフェ\u3000書店", "search|gateway.search:tokyo|local"],
    ["서울\u00a0검색", "search|gateway.search:seoul|general"],
    ["한국어\u2003문서", "search|gateway.search:seoul|general"],
    ["الاخبار", "search|gateway.search:arab|news"],
  ])("说明检索命中 %s", async (query, expected) => {
    const response = await discoverCapabilities({ search: CATALOG }, { query, limit: 10 });
    expect(labelsOf(response.results)).toContain(expected);
  });

  it("exact 模式在 NFKC 后完整匹配说明字段，描述与别名保留在结果中", async () => {
    const exact = await discoverCapabilities(
      { search: CATALOG },
      { query: "cafe\u0301, restaurants et promenades à Paris", match: "exact", limit: 10 },
    );
    expect(labelsOf(exact.results)).toEqual(["search|gateway.search:paris|general"]);
    expect(exact.results[0]?.capability.description).toBe(
      "Café, restaurants et promenades à Paris",
    );

    const partial = await discoverCapabilities(
      { search: CATALOG },
      { query: "restaurants et promenades", match: "exact", limit: 10 },
    );
    expect(partial.total).toBe(0);

    const alias = await discoverCapabilities(
      { search: CATALOG },
      { query: "渋谷カフェ", match: "exact", limit: 10 },
    );
    expect(labelsOf(alias.results)).toEqual(["search|gateway.search:tokyo|local"]);
    expect(alias.results[0]?.capability).toMatchObject({ aliases: ["渋谷カフェ"] });
  });

  it("fetch 能力按说明与别名检索并保留说明文本", async () => {
    const byDescription = await discoverCapabilities(
      { fetch: [fetchProviderOf()] },
      { query: "期刊论文", tool: "fetch", limit: 10 },
    );
    expect(labelsOf(byDescription.results)).toEqual(["fetch|fetch:paper|pdf"]);
    expect(byDescription.results[0]?.capability.description).toBe("抓取期刊论文 PDF 全文");

    const byAlias = await discoverCapabilities(
      { fetch: [fetchProviderOf()] },
      { query: "论文下载", tool: "fetch", limit: 10 },
    );
    expect(labelsOf(byAlias.results)).toEqual(["fetch|fetch:paper|pdf"]);
    expect(byAlias.results[0]?.description).toBe("获取学术论文与研究报告");
  });
});
