import { describe, expect, it } from "vitest";
import type { EngineProvider } from "../src/engines/provider.js";
import type {
  CategoryDefinitionEntry,
  ResolvedSourceCapability,
  SourceCatalog,
  SourceDescriptor,
} from "../src/engines/source-catalog.js";
import { searchCapabilities } from "../src/engines/capability-search.js";

interface CapabilitySpec {
  category: string;
  description?: string;
  examples?: readonly string[];
  requiresQuery?: boolean;
  own?: boolean;
  multiCategory?: boolean;
  recall?: ResolvedSourceCapability["recall"];
}

interface SourceSpec {
  id: string;
  name?: string;
  displayName?: string;
  description?: string;
  aliases?: readonly string[];
  available?: boolean;
  enabled?: boolean;
  account?: string;
  authHint?: string;
  requires?: readonly string[];
  timeoutMs?: number;
  skipReason?: string;
  provider?: EngineProvider;
  capabilities: readonly CapabilitySpec[];
}

interface CatalogSpec {
  sources: readonly SourceSpec[];
  categoryDescriptions?: Readonly<Record<string, string>>;
}

function optionalCapabilityFields(
  spec: CapabilitySpec,
): Partial<Pick<ResolvedSourceCapability, "description" | "examples" | "recall">> {
  const fields: Partial<Pick<ResolvedSourceCapability, "description" | "examples" | "recall">> = {};
  if (spec.description !== undefined) fields.description = spec.description;
  if (spec.examples !== undefined) fields.examples = [...spec.examples];
  if (spec.recall !== undefined) fields.recall = spec.recall;
  return fields;
}

function buildCapability(spec: CapabilitySpec): ResolvedSourceCapability {
  return {
    category: spec.category,
    requiresQuery: spec.requiresQuery ?? true,
    own: spec.own ?? false,
    multiCategory: spec.multiCategory ?? false,
    ...optionalCapabilityFields(spec),
  };
}

function parseId(id: string): { group: string; name: string } {
  const separator = id.indexOf(":");
  if (separator <= 0) return { group: "gateway.search", name: id };
  return { group: id.slice(0, separator), name: id.slice(separator + 1) };
}

function optionalSourceFields(spec: SourceSpec): Partial<SourceDescriptor> {
  const fields: Partial<SourceDescriptor> = {};
  if (spec.description !== undefined) fields.description = spec.description;
  if (spec.authHint !== undefined) fields.authHint = spec.authHint;
  if (spec.requires !== undefined) fields.requires = [...spec.requires];
  if (spec.timeoutMs !== undefined) fields.timeoutMs = spec.timeoutMs;
  if (spec.skipReason !== undefined) fields.skipReason = spec.skipReason;
  if (spec.provider !== undefined) fields.provider = spec.provider;
  return fields;
}

function buildSource(spec: SourceSpec): SourceDescriptor {
  const identity = parseId(spec.id);
  const name = spec.name ?? identity.name;
  return {
    id: spec.id,
    group: identity.group,
    name,
    displayName: spec.displayName ?? name,
    kind: "gateway",
    account: spec.account ?? name,
    aliases: [...(spec.aliases ?? [])],
    capabilities: spec.capabilities.map(buildCapability),
    enabled: spec.enabled ?? true,
    available: spec.available ?? true,
    ...optionalSourceFields(spec),
  };
}

function categoryDescription(
  descriptions: Readonly<Record<string, string>>,
  name: string,
): { description?: string } {
  const description = descriptions[name];
  return description === undefined ? {} : { description };
}

function buildCategories(
  sources: readonly SourceDescriptor[],
  descriptions: Readonly<Record<string, string>>,
): CategoryDefinitionEntry[] {
  const byName = new Map<string, CategoryDefinitionEntry>();
  for (const source of sources) {
    for (const capability of source.capabilities) {
      let entry = byName.get(capability.category);
      if (!entry) {
        entry = {
          name: capability.category,
          kind: capability.own ? "owned" : "native",
          requiresQuery: capability.requiresQuery,
          sources: [],
          ...categoryDescription(descriptions, capability.category),
        };
        byName.set(entry.name, entry);
      }
      if (!entry.sources.includes(source.id)) entry.sources.push(source.id);
    }
  }
  return [...byName.values()];
}

function buildCatalog(spec: CatalogSpec): SourceCatalog {
  const sources = spec.sources.map(buildSource);
  const categories = buildCategories(sources, spec.categoryDescriptions ?? {});
  return {
    sources,
    byId: new Map(sources.map((source) => [source.id, source])),
    categories,
    categoryByName: new Map(categories.map((category) => [category.name, category])),
    conflicts: [],
    warnings: [],
  };
}

function pairsOf(results: readonly { sourceId: string; category: string }[]): string[] {
  return results.map((item) => `${item.sourceId}|${item.category}`);
}

function sourceWithoutProvider(source: SourceDescriptor): Partial<SourceDescriptor> {
  const copy: Partial<SourceDescriptor> = { ...source };
  delete copy.provider;
  return copy;
}

function snapshotCatalog(catalog: SourceCatalog): unknown {
  return structuredClone({
    sources: catalog.sources.map(sourceWithoutProvider),
    categories: catalog.categories,
    conflicts: catalog.conflicts,
    warnings: catalog.warnings,
    byIdKeys: [...catalog.byId.keys()],
    categoryByNameKeys: [...catalog.categoryByName.keys()],
  });
}

function makeSearchProvider(id: string, onSearch: () => void): EngineProvider {
  const identity = parseId(id);
  return {
    id,
    group: "gateway.search",
    name: identity.name,
    kind: "gateway",
    displayName: "探测源",
    capabilities: () => [{ category: "general" }],
    available: () => true,
    runtime: {
      kind: "search",
      search: async () => {
        onSearch();
        return { ok: true, latencyMs: 0, results: [] };
      },
    },
  };
}

describe("searchCapabilities 能力搜索", () => {
  it("SourceDescriptor 类型支持可选 description", () => {
    const description: SourceDescriptor["description"] = "公开描述";
    expect(description).toBe("公开描述");
  });

  it("按源与类别去重：匹配多个字段或重复能力声明都只保留一条", () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:alpha",
          capabilities: [
            { category: "general", description: "alpha duplicated match" },
            { category: "news", description: "alpha news capability" },
            { category: "general", description: "alpha second duplicate" },
          ],
        },
        {
          id: "gateway.search:beta",
          capabilities: [{ category: "general", description: "beta shares alpha keyword" }],
        },
      ],
    });
    const response = searchCapabilities(catalog, "alpha");
    expect(response.total).toBe(3);
    expect(pairsOf(response.results).sort()).toEqual(
      [
        "gateway.search:alpha|general",
        "gateway.search:alpha|news",
        "gateway.search:beta|general",
      ].sort(),
    );
  });

  it("空白查询列清单，total 为匹配总数且 limit 默认 10", () => {
    const sources = Array.from({ length: 13 }, (_, index) => {
      const suffix = String(index + 1).padStart(2, "0");
      return {
        id: `gateway.search:bulk_${suffix}`,
        name: `bulk_${suffix}`,
        displayName: `批量能力源 ${suffix}`,
        capabilities: [{ category: "general", description: `通用能力 ${suffix}` }],
      };
    });
    const catalog = buildCatalog({ sources });

    const defaultList = searchCapabilities(catalog);
    expect(defaultList.total).toBe(13);
    expect(defaultList.results).toHaveLength(10);
    expect(searchCapabilities(catalog, "")).toEqual(defaultList);
    expect(searchCapabilities(catalog, " \t\n ")).toEqual(defaultList);

    const queriedDefault = searchCapabilities(catalog, "批量");
    expect(queriedDefault.total).toBe(13);
    expect(queriedDefault.results).toHaveLength(10);

    const limited = searchCapabilities(catalog, undefined, 3);
    expect(limited.total).toBe(13);
    expect(limited.results).toHaveLength(3);
    expect(pairsOf(limited.results)).toEqual(pairsOf(defaultList.results).slice(0, 3));

    const explicitWide = searchCapabilities(catalog, "批量", 20);
    expect(explicitWide.total).toBe(13);
    expect(explicitWide.results).toHaveLength(13);
  });

  it("源名、别名、源描述、类别描述、能力描述与示例均可搜索", () => {
    const catalog = buildCatalog({
      categoryDescriptions: {
        news: "前沿即时报道与深度调查",
        general: "默认通用能力类别说明",
      },
      sources: [
        {
          id: "gateway.search:name_target",
          name: "starlit_archive",
          displayName: "星辉档案",
          capabilities: [{ category: "general" }],
        },
        {
          id: "gateway.search:alias_target",
          name: "alias_target",
          displayName: "别名目标",
          aliases: ["银河别名", "milky_alias"],
          capabilities: [{ category: "general" }],
        },
        {
          id: "gateway.search:source_desc",
          name: "source_desc",
          displayName: "来源描述源",
          description: "专注深海探测资料",
          capabilities: [{ category: "general" }],
        },
        {
          id: "gateway.search:category_desc",
          name: "category_desc",
          displayName: "类别描述源",
          capabilities: [{ category: "news" }],
        },
        {
          id: "gateway.search:cap_desc",
          name: "cap_desc",
          displayName: "能力描述源",
          capabilities: [{ category: "general", description: "支持实时金融行情与财报" }],
        },
        {
          id: "gateway.search:examples",
          name: "examples",
          displayName: "示例源",
          capabilities: [
            {
              category: "general",
              examples: ["量子计算白皮书", "量子通信论文"],
            },
          ],
        },
      ],
    });
    const cases = [
      { query: "星辉", sourceId: "gateway.search:name_target", category: "general" },
      { query: "starlit", sourceId: "gateway.search:name_target", category: "general" },
      { query: "银河别名", sourceId: "gateway.search:alias_target", category: "general" },
      { query: "milky_alias", sourceId: "gateway.search:alias_target", category: "general" },
      { query: "深海探测", sourceId: "gateway.search:source_desc", category: "general" },
      { query: "即时报道", sourceId: "gateway.search:category_desc", category: "news" },
      { query: "金融行情", sourceId: "gateway.search:cap_desc", category: "general" },
      { query: "量子通信", sourceId: "gateway.search:examples", category: "general" },
    ];
    for (const item of cases) {
      const response = searchCapabilities(catalog, item.query);
      expect({ total: response.total, pairs: pairsOf(response.results) }).toEqual({
        total: 1,
        pairs: [`${item.sourceId}|${item.category}`],
      });
    }
  });

  it("支持中文片段与多词不连续匹配，且要求全部词命中", () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:ocean",
          name: "ocean",
          displayName: "海洋气象",
          description: "提供深海观测与潮汐预报",
          capabilities: [{ category: "general", description: "支持沿海灾害预警" }],
        },
      ],
    });
    expect(searchCapabilities(catalog, "深海观测").total).toBe(1);
    expect(searchCapabilities(catalog, "观测").total).toBe(1);
    expect(searchCapabilities(catalog, "海洋 预警").total).toBe(1);
    expect(searchCapabilities(catalog, "预警   海洋").total).toBe(1);
    expect(searchCapabilities(catalog, "海洋 不存在词")).toEqual({ total: 0, results: [] });
  });

  it("英文搜索忽略大小写并容忍轻微拼写错误", () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:atlas",
          name: "atlas",
          displayName: "Atlas Labs",
          description: "Satellite photonics and optical sensors",
          capabilities: [
            { category: "general", description: "Academic preprint index" },
          ],
        },
        {
          id: "gateway.search:garden",
          name: "garden",
          displayName: "Garden Notes",
          description: "Seasonal recipes",
          capabilities: [{ category: "general", description: "Home cooking" }],
        },
      ],
    });
    const queries = [
      "ATLAS",
      "PHOTONICS",
      "photnics",
      "PHOTNICS",
      "SENSORS",
      "satelite",
      "acadmic",
    ];
    for (const query of queries) {
      const response = searchCapabilities(catalog, query);
      expect({ query, total: response.total, pairs: pairsOf(response.results) }).toEqual({
        query,
        total: 1,
        pairs: ["gateway.search:atlas|general"],
      });
    }
  });

  it("精确 sourceId:category 命中且不返回同源其他类别", () => {
    const sourceId = "gateway.search:polaris";
    const catalog = buildCatalog({
      sources: [
        {
          id: sourceId,
          name: "polaris",
          displayName: "Polaris",
          capabilities: [
            { category: "general", description: "general side" },
            { category: "news", description: "news side" },
          ],
        },
        {
          id: "gateway.search:other",
          capabilities: [{ category: "news", description: "other news" }],
        },
      ],
    });
    const response = searchCapabilities(catalog, `${sourceId}:news`);
    expect(response.total).toBe(1);
    expect(pairsOf(response.results)).toEqual([`${sourceId}|news`]);
  });

  it("中文三字单错片段可命中，一二字不允许错字泛匹配", () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:quantum",
          name: "quantum",
          displayName: "星海",
          description: "量子计算研究",
          capabilities: [{ category: "general", description: "资料检索" }],
        },
      ],
    });
    const typoThree = searchCapabilities(catalog, "量字计");
    expect(typoThree.total).toBe(1);
    expect(pairsOf(typoThree.results)).toEqual(["gateway.search:quantum|general"]);
    expect(searchCapabilities(catalog, "量").total).toBe(1);
    expect(searchCapabilities(catalog, "量子").total).toBe(1);
    expect(searchCapabilities(catalog, "字")).toEqual({ total: 0, results: [] });
    expect(searchCapabilities(catalog, "量字")).toEqual({ total: 0, results: [] });
  });

  it("长词只允许精确或子串，不做错字泛匹配", () => {
    const longDescription = "图".repeat(600);
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:long_cjk",
          name: "long_cjk",
          description: longDescription,
          capabilities: [{ category: "general" }],
        },
      ],
    });
    const typoQuery = `${"图".repeat(255)}画`;
    expect(searchCapabilities(catalog, typoQuery)).toEqual({ total: 0, results: [] });

    const substring = searchCapabilities(catalog, "图".repeat(255));
    expect(substring.total).toBe(1);
    expect(pairsOf(substring.results)).toEqual(["gateway.search:long_cjk|general"]);

    const full = searchCapabilities(catalog, longDescription);
    expect(full.total).toBe(1);
    expect(pairsOf(full.results)).toEqual(["gateway.search:long_cjk|general"]);
  });

  it("字段 cat guides：caat 与 cats 命中，cta 不匹配", () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:fixture_alpha",
          name: "fixture_alpha",
          displayName: "Fixture Alpha",
          description: "cat guides",
          capabilities: [{ category: "ledger" }],
        },
      ],
    });
    for (const query of ["caat", "cats"]) {
      const response = searchCapabilities(catalog, query);
      expect({ query, total: response.total, pairs: pairsOf(response.results) }).toEqual({
        query,
        total: 1,
        pairs: ["gateway.search:fixture_alpha|ledger"],
      });
    }
    expect(searchCapabilities(catalog, "cta")).toEqual({ total: 0, results: [] });
  });

  it("字段 热榜：热榜查 命中，热傍 不匹配", () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:fixture_beta",
          name: "fixture_beta",
          displayName: "Fixture Beta",
          capabilities: [{ category: "weather", description: "热榜" }],
        },
      ],
    });
    const hit = searchCapabilities(catalog, "热榜查");
    expect(hit.total).toBe(1);
    expect(pairsOf(hit.results)).toEqual(["gateway.search:fixture_beta|weather"]);
    expect(searchCapabilities(catalog, "热傍")).toEqual({ total: 0, results: [] });
  });

  it("能力缺少说明时展示目录已有的类别说明", () => {
    const catalog = buildCatalog({
      categoryDescriptions: { news: "新闻资讯与即时报道" },
      sources: [
        {
          id: "gateway.search:wire",
          displayName: "快讯源",
          capabilities: [{ category: "news", requiresQuery: true }],
        },
      ],
    });
    const response = searchCapabilities(catalog, "快讯源");
    expect(response.total).toBe(1);
    expect(response.results[0]).toMatchObject({
      sourceId: "gateway.search:wire",
      displayName: "快讯源",
      category: "news",
      descriptionOfCapability: "新闻资讯与即时报道",
      requiresQuery: true,
      available: true,
    });
  });

  it("精确源 ID 优先于其他文本命中，且与注册顺序无关", () => {
    const exactId = "gateway.search:polaris";
    const mirrorId = "gateway.search:polaris_mirror";
    const sources = [
      {
        id: exactId,
        name: "polaris",
        displayName: "Polaris Exact",
        capabilities: [
          { category: "general", description: "exact target general" },
          { category: "news", description: "exact target news" },
        ],
      },
      {
        id: mirrorId,
        name: "polaris_mirror",
        displayName: `${exactId} 镜像`,
        capabilities: [{ category: "general", description: "mirror target" }],
      },
    ];
    for (const ordered of [sources, [...sources].reverse()]) {
      const response = searchCapabilities(buildCatalog({ sources: ordered }), exactId);
      expect(response.results.slice(0, 2).map((item) => item.sourceId)).toEqual([
        exactId,
        exactId,
      ]);
      expect(response.results.some((item) => item.sourceId === mirrorId)).toBe(true);
    }
  });

  it("结果顺序不依赖源与类别的注册顺序", () => {
    const specs = [
      {
        id: "gateway.search:zeta",
        capabilities: [
          { category: "news", description: "sharedterm news" },
          { category: "general", description: "sharedterm general" },
        ],
      },
      {
        id: "gateway.search:alpha",
        capabilities: [{ category: "general", description: "sharedterm alpha" }],
      },
      {
        id: "gateway.search:middle",
        capabilities: [{ category: "general", description: "sharedterm middle" }],
      },
    ];
    const forward = buildCatalog({ sources: specs });
    const reversed = buildCatalog({ sources: [...specs].reverse() });
    const rotated = buildCatalog({ sources: [specs[1]!, specs[2]!, specs[0]!] });

    const forwardQuery = searchCapabilities(forward, "sharedterm");
    const reversedQuery = searchCapabilities(reversed, "sharedterm");
    const rotatedQuery = searchCapabilities(rotated, "sharedterm");
    expect(reversedQuery.total).toBe(forwardQuery.total);
    expect(rotatedQuery.total).toBe(forwardQuery.total);
    expect(pairsOf(reversedQuery.results)).toEqual(pairsOf(forwardQuery.results));
    expect(pairsOf(rotatedQuery.results)).toEqual(pairsOf(forwardQuery.results));

    const forwardAll = searchCapabilities(forward);
    const reversedAll = searchCapabilities(reversed);
    expect(reversedAll.total).toBe(forwardAll.total);
    expect(pairsOf(reversedAll.results)).toEqual(pairsOf(forwardAll.results));
  });

  it("无关查询不命中", () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:alpha",
          displayName: "Alpha",
          description: "General reference index",
          capabilities: [{ category: "general", description: "Reference lookup" }],
        },
      ],
    });
    for (const query of ["qzxv_nonexistent_987654", "火星独角兽密码学"]) {
      expect(searchCapabilities(catalog, query)).toEqual({ total: 0, results: [] });
    }
  });

  it("输出只含安全字段与公开信息", () => {
    const providerId = "gateway.search:vault";
    const search = () => undefined;
    const provider: EngineProvider = {
      ...makeSearchProvider(providerId, search),
      authHint: "PROVIDER_SECRET_AUTH_HINT",
    };
    const catalog = buildCatalog({
      categoryDescriptions: { general: "类别公开说明" },
      sources: [
        {
          id: providerId,
          name: "vault_internal_name",
          displayName: "安全目录源",
          description: "公开安全描述",
          aliases: ["安全别名"],
          account: "SECRET_ACCOUNT_123",
          authHint: "SECRET_AUTH_HINT_456",
          requires: ["secret:SECRET_REQUIREMENT_789"],
          timeoutMs: 4321,
          skipReason: "internal_secret_reason",
          enabled: false,
          available: false,
          provider,
          capabilities: [
            {
              category: "general",
              description: "公开能力描述",
              examples: ["公开示例一", "公开示例二"],
              requiresQuery: false,
              own: false,
              multiCategory: true,
              recall: { mode: "count", defaultLimit: 5 },
            },
          ],
        },
      ],
    });
    const response = searchCapabilities(catalog, "安全目录源");
    expect(response.total).toBe(1);
    expect(response.results).toEqual([
      {
        sourceId: providerId,
        displayName: "安全目录源",
        description: "公开安全描述",
        category: "general",
        descriptionOfCapability: "公开能力描述",
        examples: ["公开示例一", "公开示例二"],
        requiresQuery: false,
        available: false,
      },
    ]);
    const serialized = JSON.stringify(response);
    for (const secret of [
      "SECRET_ACCOUNT_123",
      "SECRET_AUTH_HINT_456",
      "SECRET_REQUIREMENT_789",
      "PROVIDER_SECRET_AUTH_HINT",
      "internal_secret_reason",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    for (const key of [
      "provider",
      "account",
      "authHint",
      "requires",
      "timeoutMs",
      "skipReason",
      "recall",
      "own",
      "multiCategory",
      "enabled",
    ]) {
      expect(response.results[0]).not.toHaveProperty(key);
    }
  });

  it("纯函数不污染目录，也不调用源搜索", () => {
    let searchCalls = 0;
    const provider = makeSearchProvider("gateway.search:probe", () => {
      searchCalls += 1;
    });
    const catalog = buildCatalog({
      categoryDescriptions: { general: "通用类别" },
      sources: [
        {
          id: "gateway.search:probe",
          name: "probe",
          displayName: "探测源",
          description: "可搜索描述",
          aliases: ["探测别名", "probe_alias"],
          available: false,
          provider,
          capabilities: [
            {
              category: "general",
              description: "探测能力说明",
              examples: ["探测示例甲", "探测示例乙"],
              recall: { mode: "count", defaultLimit: 10 },
            },
            { category: "news", description: "新闻能力说明", requiresQuery: false },
          ],
        },
      ],
    });
    const before = snapshotCatalog(catalog);
    const output = searchCapabilities(catalog, "探测示例甲");
    expect(output.total).toBe(1);
    const examples = output.results[0]?.examples as string[] | undefined;
    examples?.push("外部修改");
    searchCapabilities(catalog);
    searchCapabilities(catalog, "");
    searchCapabilities(catalog, "无关查询词");
    searchCapabilities(catalog, "probe_alias", 1);
    expect(snapshotCatalog(catalog)).toEqual(before);
    expect(searchCalls).toBe(0);
  });
});
