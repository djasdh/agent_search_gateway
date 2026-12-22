import { describe, expect, it } from "vitest";
import { discoverCapabilities } from "../src/capabilities/catalog.js";
import type { EngineProvider } from "../src/engines/provider.js";
import type {
  CategoryDefinitionEntry,
  ResolvedSourceCapability,
  SourceCatalog,
  SourceDescriptor,
} from "../src/engines/source-catalog.js";
import type { FetchCapability, FetchProvider } from "../src/fetch/plugins/types.js";

interface CapabilitySpec {
  category: string;
  requiresQuery?: boolean;
  description?: string;
  aliases?: readonly string[];
  examples?: readonly string[];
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

interface CategorySpec {
  name: string;
  kind?: "native" | "owned";
  description?: string;
  requiresQuery?: boolean;
  aliases?: readonly string[];
}

interface FetchSpec {
  id: string;
  displayName?: string;
  aliases?: readonly string[];
  capabilities: readonly FetchCapability[];
  available?: boolean;
}

interface ProviderCalls {
  match: number;
  fetch: number;
}

interface ResultLike {
  tool: string;
  sourceId: string;
  capability: { category?: string; name?: string; type?: string };
}

function parseId(id: string): { group: string; name: string } {
  const separator = id.indexOf(":");
  if (separator <= 0) return { group: "gateway.search", name: id };
  return { group: id.slice(0, separator), name: id.slice(separator + 1) };
}

function optionalCapabilityFields(spec: CapabilitySpec): Partial<ResolvedSourceCapability> {
  return {
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.aliases !== undefined ? { aliases: [...spec.aliases] } : {}),
    ...(spec.examples !== undefined ? { examples: [...spec.examples] } : {}),
    ...(spec.recall !== undefined ? { recall: spec.recall } : {}),
  };
}

function capabilityOf(spec: CapabilitySpec): ResolvedSourceCapability {
  return {
    category: spec.category,
    requiresQuery: spec.requiresQuery ?? true,
    own: spec.own ?? false,
    multiCategory: spec.multiCategory ?? false,
    ...optionalCapabilityFields(spec),
  };
}

type SourceIdentity = Pick<
  SourceDescriptor,
  "id" | "group" | "name" | "displayName" | "kind" | "account" | "aliases"
>;

type SourceExtras = Pick<
  SourceDescriptor,
  "description" | "authHint" | "requires" | "timeoutMs" | "skipReason" | "provider"
>;

function sourceIdentity(spec: SourceSpec): SourceIdentity {
  const fallbackName = parseId(spec.id).name;
  const name = spec.name ?? fallbackName;
  return {
    id: spec.id,
    group: "gateway.search",
    name,
    displayName: spec.displayName ?? name,
    kind: "gateway",
    account: spec.account ?? name,
    aliases: [...(spec.aliases ?? [])],
  };
}

function sourceExtras(spec: SourceSpec): SourceExtras {
  return {
    description: spec.description,
    authHint: spec.authHint,
    requires: spec.requires ? [...spec.requires] : undefined,
    timeoutMs: spec.timeoutMs,
    skipReason: spec.skipReason,
    provider: spec.provider,
  };
}

function sourceOf(spec: SourceSpec): SourceDescriptor {
  return Object.assign(
    {
      ...sourceIdentity(spec),
      capabilities: spec.capabilities.map(capabilityOf),
      enabled: spec.enabled ?? true,
      available: spec.available ?? true,
    } satisfies SourceDescriptor,
    sourceExtras(spec),
  );
}

function categoryEntryOf(spec: CategorySpec): CategoryDefinitionEntry {
  const entry: CategoryDefinitionEntry = {
    name: spec.name,
    kind: spec.kind ?? "native",
    requiresQuery: spec.requiresQuery ?? true,
    sources: [],
  };
  if (spec.description !== undefined) entry.description = spec.description;
  if (spec.aliases !== undefined) entry.aliases = [...spec.aliases];
  return entry;
}

function buildCategories(
  sources: readonly SourceDescriptor[],
  specs: readonly CategorySpec[],
): CategoryDefinitionEntry[] {
  const byName = new Map<string, CategoryDefinitionEntry>();
  for (const spec of specs) byName.set(spec.name, categoryEntryOf(spec));
  for (const source of sources) {
    for (const capability of source.capabilities) {
      let entry = byName.get(capability.category);
      if (!entry) {
        entry = {
          name: capability.category,
          kind: "native",
          requiresQuery: capability.requiresQuery,
          sources: [],
        };
        byName.set(capability.category, entry);
      }
      if (!entry.sources.includes(source.id)) entry.sources.push(source.id);
    }
  }
  return [...byName.values()];
}

function buildCatalog(input: {
  sources: readonly SourceSpec[];
  categories?: readonly CategorySpec[];
}): SourceCatalog {
  const sources = input.sources.map(sourceOf);
  const categories = buildCategories(sources, input.categories ?? []);
  return {
    sources,
    byId: new Map(sources.map((source) => [source.id, source])),
    categories,
    categoryByName: new Map(categories.map((category) => [category.name, category])),
    conflicts: [],
    warnings: [],
  };
}

function copyFetchCapability(capability: FetchCapability): FetchCapability {
  return {
    ...capability,
    ...(capability.aliases !== undefined ? { aliases: [...capability.aliases] } : {}),
    ...(capability.examples !== undefined ? { examples: [...capability.examples] } : {}),
  };
}

function fetchProviderOf(
  spec: FetchSpec,
  calls: ProviderCalls = { match: 0, fetch: 0 },
): FetchProvider {
  const fallbackName = parseId(spec.id).name;
  const available = spec.available ?? true;
  return {
    id: spec.id,
    platform: "fixture",
    displayName: spec.displayName ?? fallbackName,
    aliases: [...(spec.aliases ?? [])],
    capabilities: spec.capabilities.map(copyFetchCapability),
    enabled: () => available,
    available: () => available,
    match: () => {
      calls.match += 1;
      return false;
    },
    fetch: async () => {
      calls.fetch += 1;
      return { ok: false };
    },
  };
}

function probeProvider(id: string): EngineProvider {
  const name = parseId(id).name;
  return {
    id,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName: "探测源",
    authHint: "PROVIDER_SECRET_AUTH_HINT",
    capabilities: () => [{ category: "general" }],
    available: () => true,
  };
}

function catalogSnapshot(catalog: SourceCatalog): unknown {
  return structuredClone({
    sources: catalog.sources.map((source) => {
      const copy: Partial<SourceDescriptor> = { ...source };
      delete copy.provider;
      return copy;
    }),
    categories: catalog.categories,
    conflicts: catalog.conflicts,
    warnings: catalog.warnings,
  });
}

function labelsOf(items: readonly ResultLike[]): string[] {
  return items.map((item) => {
    const key = item.capability.category ?? item.capability.name ?? item.capability.type ?? "";
    return `${item.tool}|${item.sourceId}|${key}`;
  });
}

function unexpectedKeys(value: object, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

function expectWithinOutputBound(value: string | undefined): void {
  expect(value?.length ?? 0).toBeLessThanOrEqual(500);
}

function expectBoundedExamples(examples: readonly string[] | undefined): void {
  expect(examples?.length ?? 0).toBeLessThanOrEqual(10);
  for (const example of examples ?? []) expectWithinOutputBound(example);
}

describe("discoverCapabilities 能力发现契约", () => {
  it("中文英文模糊查询支持常见错字、别名、类别别名与跨字段 AND", async () => {
    const catalog = buildCatalog({
      categories: [
        { name: "news", description: "前沿即时报道与深度调查", aliases: ["breaking_wire"] },
      ],
      sources: [
        {
          id: "gateway.search:ocean",
          name: "ocean",
          displayName: "海洋气象",
          description: "提供深海观测与潮汐预报",
          aliases: ["海象预报", "ocean_alias"],
          capabilities: [
            {
              category: "general",
              description: "支持沿海灾害预警",
              examples: ["台风路径实时追踪"],
            },
          ],
        },
        {
          id: "gateway.search:atlas",
          name: "atlas",
          displayName: "Atlas Labs",
          description: "Satellite photonics and optical sensors",
          aliases: ["星图实验室", "atlas_alias"],
          capabilities: [
            {
              category: "general",
              description: "Academic preprint index",
              examples: ["Quantum photonics paper"],
            },
          ],
        },
        {
          id: "gateway.search:garden",
          name: "garden",
          displayName: "Garden Notes",
          description: "Seasonal recipes",
          capabilities: [{ category: "general", description: "Home cooking" }],
        },
        {
          id: "gateway.search:wire",
          name: "wire",
          displayName: "快讯源",
          capabilities: [{ category: "news" }],
        },
      ],
    });
    const cases: Array<{ query: string; expected: string[] }> = [
      { query: "深海观侧", expected: ["search|gateway.search:ocean|general"] },
      { query: "海象预报", expected: ["search|gateway.search:ocean|general"] },
      { query: "ocean_alias", expected: ["search|gateway.search:ocean|general"] },
      { query: "潮汐预报", expected: ["search|gateway.search:ocean|general"] },
      { query: "海洋 预警", expected: ["search|gateway.search:ocean|general"] },
      { query: "预警 海洋", expected: ["search|gateway.search:ocean|general"] },
      { query: "台风路径", expected: ["search|gateway.search:ocean|general"] },
      { query: "海洋 不存在词", expected: [] },
      { query: "PHOTONICS", expected: ["search|gateway.search:atlas|general"] },
      { query: "photnics", expected: ["search|gateway.search:atlas|general"] },
      { query: "satelite", expected: ["search|gateway.search:atlas|general"] },
      { query: "acadmic", expected: ["search|gateway.search:atlas|general"] },
      { query: "星图实验室", expected: ["search|gateway.search:atlas|general"] },
      { query: "academic index", expected: ["search|gateway.search:atlas|general"] },
      { query: "recipes", expected: ["search|gateway.search:garden|general"] },
      { query: "即时报道", expected: ["search|gateway.search:wire|news"] },
      { query: "breaking_wire", expected: ["search|gateway.search:wire|news"] },
    ];
    for (const item of cases) {
      const response = await discoverCapabilities({ search: catalog }, { query: item.query });
      expect({ query: item.query, labels: labelsOf(response.results).sort() }).toEqual({
        query: item.query,
        labels: [...item.expected].sort(),
      });
    }
    const categoryAlias = await discoverCapabilities(
      { search: catalog },
      { query: "breaking_wire" },
    );
    expect(categoryAlias.results[0]).toMatchObject({
      tool: "search", capability: { aliases: expect.arrayContaining(["breaking_wire"]) },
    });
  });

  it("精确标识优先，sourceId:category 限定到指定源与类别，精确源标识不扩展近似源", async () => {
    const exactId = "gateway.search:polaris";
    const mirrorId = "gateway.search:polaris_mirror";
    const sources: SourceSpec[] = [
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
      const response = await discoverCapabilities(
        { search: buildCatalog({ sources: ordered }) },
        { query: exactId },
      );
      expect(response.total).toBe(2);
      expect(response.results.map((item) => item.sourceId)).toEqual([exactId, exactId]);
      expect(response.results.some((item) => item.sourceId === mirrorId)).toBe(false);
    }
    const scoped = await discoverCapabilities(
      { search: buildCatalog({ sources }) },
      { query: `${exactId}:news` },
    );
    expect(scoped.total).toBe(1);
    expect(labelsOf(scoped.results)).toEqual([`search|${exactId}|news`]);
  });

  it("exact 模式只接受完整字段命中，不做子串或模糊容错", async () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:demo",
          name: "exact_core",
          displayName: "Exact Field Showcase",
          description: "Full field description",
          aliases: ["精确完整别名"],
          capabilities: [
            {
              category: "research",
              description: "Complete capability sentence",
              examples: ["Exact example phrase"],
            },
          ],
        },
      ],
    });
    const hitQueries = [
      "Exact Field Showcase",
      "exact field showcase",
      "精确完整别名",
      "exact_core",
      "Full field description",
      "Complete capability sentence",
      "Exact example phrase",
      "research",
    ];
    const missQueries = [
      "Field Show",
      "Complete capability",
      "Exact example",
      "Exact Feild Showcase",
      "description",
      "resear",
    ];
    for (const query of hitQueries) {
      const response = await discoverCapabilities(
        { search: catalog },
        { query, match: "exact" },
      );
      expect({ query, total: response.total, labels: labelsOf(response.results) }).toEqual({
        query,
        total: 1,
        labels: ["search|gateway.search:demo|research"],
      });
    }
    for (const query of missQueries) {
      const response = await discoverCapabilities(
        { search: catalog },
        { query, match: "exact" },
      );
      expect({ query, total: response.total, results: response.results }).toEqual({
        query,
        total: 0,
        results: [],
      });
    }
  });

  it("regex 模式按正则匹配字段，无效正则明确拒绝", async () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:regex_alpha",
          displayName: "Regex Alpha",
          description: "satellite photonics and optical sensors",
          capabilities: [
            {
              category: "general",
              description: "academic preprint index",
              examples: ["quantum optics paper"],
            },
          ],
        },
        {
          id: "gateway.search:regex_beta",
          displayName: "Regex Beta",
          description: "seasonal recipes and home cooking",
          capabilities: [{ category: "general", description: "weekly meal ideas" }],
        },
      ],
    });
    const cases: Array<{ query: string; expected: string[] }> = [
      {
        query: "photonic\\w*\\s+and\\s+optical",
        expected: ["search|gateway.search:regex_alpha|general"],
      },
      { query: "recipes|cooking", expected: ["search|gateway.search:regex_beta|general"] },
      {
        query: "^academic preprint index$",
        expected: ["search|gateway.search:regex_alpha|general"],
      },
      { query: "quantum optics", expected: ["search|gateway.search:regex_alpha|general"] },
    ];
    for (const item of cases) {
      const response = await discoverCapabilities(
        { search: catalog },
        { query: item.query, match: "regex" },
      );
      expect({ query: item.query, labels: labelsOf(response.results) }).toEqual({
        query: item.query,
        labels: item.expected,
      });
    }
    await expect(
      discoverCapabilities({ search: catalog }, { query: "(", match: "regex" }),
    ).rejects.toThrow();
  });

  it("regex 模式限制 256 字符并在执行超时后恢复", async () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:regex_safety",
          displayName: "Regex Safety",
          description: `${"a".repeat(300)}!`,
          capabilities: [{ category: "general", description: "可恢复正则源" }],
        },
      ],
    });
    await expect(
      discoverCapabilities(
        { search: catalog },
        { query: "a".repeat(257), match: "regex" },
      ),
    ).rejects.toThrow();
    await expect(
      discoverCapabilities({ search: catalog }, { query: "^(a+)+$", match: "regex" }),
    ).rejects.toThrow();
    const recovered = await discoverCapabilities(
      { search: catalog },
      { query: "可恢复正则源", match: "regex" },
    );
    expect(recovered.total).toBe(1);
    expect(labelsOf(recovered.results)).toEqual([
      "search|gateway.search:regex_safety|general",
    ]);
  });

  it("tool 过滤与 fetch 静态目录：跨字段命中、可用性且不执行 match/fetch", async () => {
    const calls: ProviderCalls = { match: 0, fetch: 0 };
    const searchCatalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:search_demo",
          name: "search_demo",
          displayName: "搜索示例",
          description: "search page knowledge",
          capabilities: [{ category: "general", description: "查询能力" }],
        },
      ],
    });
    const fetchProviders = [
      fetchProviderOf(
        {
          id: "fetch:docs",
          displayName: "文档抓取",
          aliases: ["doc_fetcher"],
          capabilities: [{ name: "page" }, { name: "pdf" }],
        },
        calls,
      ),
      fetchProviderOf(
        {
          id: "fetch:offline",
          displayName: "离线抓取",
          capabilities: [{ name: "offline" }],
          available: false,
        },
        calls,
      ),
    ];
    const all = await discoverCapabilities(
      { search: searchCatalog, fetch: fetchProviders },
      {},
    );
    expect(new Set(all.results.map((item) => item.tool))).toEqual(
      new Set(["search", "fetch"]),
    );

    const crossField = await discoverCapabilities(
      { search: searchCatalog, fetch: fetchProviders },
      { query: "文档 page", tool: "fetch" },
    );
    expect(labelsOf(crossField.results)).toEqual(["fetch|fetch:docs|page"]);
    expect(crossField.results[0]).toMatchObject({
      tool: "fetch",
      sourceId: "fetch:docs",
      displayName: "文档抓取",
      available: true,
      capability: { name: "page" },
    });
    expect(crossField.results[0]?.capability).not.toHaveProperty("category");

    const offline = await discoverCapabilities(
      { search: searchCatalog, fetch: fetchProviders },
      { query: "离线", tool: "fetch" },
    );
    expect(offline.results[0]).toMatchObject({
      sourceId: "fetch:offline",
      available: false,
      capability: { name: "offline" },
    });

    const searchOnly = await discoverCapabilities(
      { search: searchCatalog, fetch: fetchProviders },
      { query: "搜索示例", tool: "search" },
    );
    expect(labelsOf(searchOnly.results)).toEqual([
      "search|gateway.search:search_demo|general",
    ]);

    const aliasMatch = await discoverCapabilities(
      { search: searchCatalog, fetch: fetchProviders },
      { query: "doc_fetcher", tool: "fetch" },
    );
    expect(labelsOf(aliasMatch.results).sort()).toEqual([
      "fetch|fetch:docs|page",
      "fetch|fetch:docs|pdf",
    ]);

    const none = await discoverCapabilities(
      { search: searchCatalog, fetch: fetchProviders },
      { query: "海底火山养蜂指南" },
    );
    expect(none).toEqual({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] });

    const smokeOptions: Array<{
      query?: string;
      tool?: "fetch" | "search";
      match?: "regex" | "exact" | "fuzzy";
    }> = [
      {},
      { query: "文档 page" },
      { query: "doc_fetcher", match: "exact" },
      { query: "doc_fetcher", match: "regex" },
      { query: "搜索", tool: "search" },
    ];
    for (const options of smokeOptions) {
      await discoverCapabilities({ search: searchCatalog, fetch: fetchProviders }, options);
    }
    expect(calls).toEqual({ match: 0, fetch: 0 });
  });

  it("安全边界：超长查询与大字段有界输出，不崩溃", async () => {
    const longText = "长".repeat(900);
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:boundary",
          name: "boundary",
          displayName: `安全边界${longText}`,
          description: `公开说明${longText}`,
          capabilities: [
            {
              category: "general",
              description: `能力说明${longText}`,
              examples: Array.from({ length: 15 }, (_, index) => `示例${index}${longText}`),
            },
          ],
        },
      ],
    });
    const response = await discoverCapabilities(
      { search: catalog },
      { query: "安全边界", limit: 5 },
    );
    expect(response.total).toBe(1);
    expect(response.results).toHaveLength(1);
    const item = response.results[0];
    expectWithinOutputBound(item.displayName);
    expectWithinOutputBound(item.description);
    expectWithinOutputBound(item.capability.description);
    expectBoundedExamples(item.capability.examples);
    const huge = await discoverCapabilities(
      { search: catalog },
      { query: `安全边界 ${"不存在词 ".repeat(2000)}` },
    );
    expect(huge).toEqual({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] });
  });

  it("空白查询枚举全部能力，total 与 limit 契约稳定，空目录返回空结果", async () => {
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
    const omitted = await discoverCapabilities({ search: catalog }, {});
    expect(omitted.total).toBe(13);
    expect(omitted.results).toHaveLength(10);
    expect(await discoverCapabilities({ search: catalog }, { query: "" })).toEqual(omitted);
    expect(await discoverCapabilities({ search: catalog }, { query: " \t\n " })).toEqual(
      omitted,
    );

    const queried = await discoverCapabilities({ search: catalog }, { query: "批量" });
    expect(queried.total).toBe(13);
    expect(queried.results).toHaveLength(10);
    const limited = await discoverCapabilities(
      { search: catalog },
      { query: "批量", limit: 3 },
    );
    expect(limited.total).toBe(13);
    expect(limited.results).toHaveLength(3);
    expect(labelsOf(limited.results)).toEqual(labelsOf(queried.results).slice(0, 3));
    const wide = await discoverCapabilities(
      { search: catalog },
      { query: "批量", limit: 20 },
    );
    expect(wide.total).toBe(13);
    expect(wide.results).toHaveLength(13);

    const empty = await discoverCapabilities({ search: buildCatalog({ sources: [] }) }, {});
    expect(empty).toEqual({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] });
    expect(await discoverCapabilities({}, {})).toEqual({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] });
    expect(await discoverCapabilities({ fetch: [] }, { query: "任何" })).toEqual({
      page: 1,
      page_size: 10,
      total: 0,
      total_pages: 1,
      results: [],
    });
  });

  it("按工具、源与能力去重：重复声明和多重命中只保留一条", async () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:alpha",
          name: "alpha",
          displayName: "Alpha",
          capabilities: [
            { category: "general", description: "alpha duplicated match" },
            { category: "news", description: "alpha news capability" },
            { category: "general", description: "alpha second duplicate" },
          ],
        },
        {
          id: "gateway.search:beta",
          name: "beta",
          displayName: "Beta",
          capabilities: [{ category: "general", description: "beta shares alpha keyword" }],
        },
      ],
    });
    const response = await discoverCapabilities(
      { search: catalog },
      { query: "alpha", limit: 50 },
    );
    expect(response.total).toBe(2);
    expect(labelsOf(response.results).sort()).toEqual(
      [
        "search|gateway.search:alpha|general",
        "search|gateway.search:alpha|news",
      ].sort(),
    );

    const calls: ProviderCalls = { match: 0, fetch: 0 };
    const fetchProvider = fetchProviderOf(
      {
        id: "fetch:dup",
        displayName: "重复抓取",
        capabilities: [{ name: "page" }, { name: "page" }, { name: "html" }],
      },
      calls,
    );
    const fetchAll = await discoverCapabilities(
      { fetch: [fetchProvider] },
      { tool: "fetch" },
    );
    expect(fetchAll.total).toBe(2);
    expect(labelsOf(fetchAll.results).sort()).toEqual([
      "fetch|fetch:dup|html",
      "fetch|fetch:dup|page",
    ]);
    const fetchPage = await discoverCapabilities(
      { fetch: [fetchProvider] },
      { query: "page", tool: "fetch" },
    );
    expect(fetchPage.total).toBe(1);
    expect(labelsOf(fetchPage.results)).toEqual(["fetch|fetch:dup|page"]);
    expect(calls).toEqual({ match: 0, fetch: 0 });
  });

  it("结果顺序不依赖源、类别与 fetch provider 的注册顺序", async () => {
    const specs: SourceSpec[] = [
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
    const rotated = buildCatalog({
      sources: [specs[1], specs[2], specs[0]],
    });
    for (const options of [{ query: "sharedterm" }, {}]) {
      const base = await discoverCapabilities({ search: forward }, options);
      expect(await discoverCapabilities({ search: reversed }, options)).toEqual(base);
      expect(await discoverCapabilities({ search: rotated }, options)).toEqual(base);
    }

    const fetchA = fetchProviderOf({
      id: "fetch:a",
      displayName: "A 抓取",
      capabilities: [{ name: "page" }],
    });
    const fetchB = fetchProviderOf({
      id: "fetch:b",
      displayName: "B 抓取",
      capabilities: [{ name: "html" }],
    });
    const forwardFetch = await discoverCapabilities({ fetch: [fetchA, fetchB] }, {});
    expect(await discoverCapabilities({ fetch: [fetchB, fetchA] }, {})).toEqual(forwardFetch);
  });

  it("脱敏白名单：只输出规定字段，不泄漏私有元数据与密钥", async () => {
    const providerId = "gateway.search:vault";
    const searchCatalog = buildCatalog({
      categories: [{ name: "general", description: "类别公开说明" }],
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
          provider: probeProvider(providerId),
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
    const fetchProvider = Object.assign(
      fetchProviderOf({
        id: "fetch:vault",
        displayName: "安全抓取源",
        aliases: ["安全抓取别名"],
        capabilities: [{ name: "html" }],
        available: false,
      }),
      { account: "SECRET_FETCH_ACCOUNT_456", token: "SECRET_FETCH_TOKEN_789" },
    );
    const response = await discoverCapabilities(
      { search: searchCatalog, fetch: [fetchProvider] },
      { query: "安全", limit: 10 },
    );
    expect(response.total).toBe(2);
    const searchItem = response.results.find((item) => item.tool === "search")!;
    const fetchItem = response.results.find((item) => item.tool === "fetch")!;
    expect(searchItem).toMatchObject({
      tool: "search",
      sourceId: providerId,
      displayName: "安全目录源",
      description: "公开安全描述",
      available: false,
      capability: {
        category: "general",
        requiresQuery: false,
        description: "公开能力描述",
        examples: ["公开示例一", "公开示例二"],
      },
    });
    expect(fetchItem).toMatchObject({
      tool: "fetch",
      sourceId: "fetch:vault",
      displayName: "安全抓取源",
      available: false,
      capability: { name: "html" },
    });
    expect(fetchItem.capability).not.toHaveProperty("category");
    expect(fetchItem.capability).not.toHaveProperty("requiresQuery");

    const itemKeys = ["tool", "sourceId", "displayName", "description", "available", "capability"];
    const capabilityKeys = [
      "category",
      "requiresQuery",
      "description",
      "aliases",
      "examples",
      "name",
    ];
    expect(unexpectedKeys(searchItem, itemKeys)).toEqual([]);
    expect(unexpectedKeys(fetchItem, itemKeys)).toEqual([]);
    expect(unexpectedKeys(searchItem.capability, capabilityKeys)).toEqual([]);
    expect(unexpectedKeys(fetchItem.capability, capabilityKeys)).toEqual([]);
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
      expect(searchItem).not.toHaveProperty(key);
      expect(searchItem.capability).not.toHaveProperty(key);
    }
    const serialized = JSON.stringify(response);
    for (const secret of [
      "SECRET_ACCOUNT_123",
      "SECRET_AUTH_HINT_456",
      "SECRET_REQUIREMENT_789",
      "PROVIDER_SECRET_AUTH_HINT",
      "internal_secret_reason",
      "SECRET_FETCH_ACCOUNT_456",
      "SECRET_FETCH_TOKEN_789",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("纯函数：不改写输入目录，重复调用输出隔离，且不调用 match/fetch", async () => {
    const calls: ProviderCalls = { match: 0, fetch: 0 };
    const catalog = buildCatalog({
      categories: [{ name: "general", description: "通用类别" }],
      sources: [
        {
          id: "gateway.search:probe",
          name: "probe",
          displayName: "探测源",
          description: "可搜索描述",
          aliases: ["探测别名", "probe_alias"],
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
    const fetchProvider = fetchProviderOf(
      {
        id: "fetch:probe",
        displayName: "抓取探测源",
        aliases: ["fetch_alias"],
        capabilities: [{ name: "page" }],
      },
      calls,
    );
    const beforeCatalog = catalogSnapshot(catalog);
    const first = await discoverCapabilities(
      { search: catalog, fetch: [fetchProvider] },
      { query: "探测示例甲" },
    );
    expect(first.total).toBe(1);
    const examples = first.results[0]?.capability.examples;
    const catalogExamples = catalog.sources[0]?.capabilities[0]?.examples;
    expect(examples).toEqual(["探测示例甲", "探测示例乙"]);
    expect(examples).not.toBe(catalogExamples);
    const second = await discoverCapabilities(
      { search: catalog, fetch: [fetchProvider] },
      { query: "探测示例甲" },
    );
    const secondExamples = second.results[0]?.capability.examples;
    expect(secondExamples).toEqual(["探测示例甲", "探测示例乙"]);
    expect(secondExamples).not.toBe(examples);
    expect(examples).toEqual(["探测示例甲", "探测示例乙"]);
    expect(catalogSnapshot(catalog)).toEqual(beforeCatalog);
    expect(fetchProvider.capabilities).toEqual([{ name: "page" }]);
    expect(fetchProvider.aliases).toEqual(["fetch_alias"]);

    const smokeOptions: Array<{
      query?: string;
      limit?: number;
      tool?: "fetch" | "search";
      match?: "regex" | "exact" | "fuzzy";
    }> = [
      {},
      { query: "" },
      { query: "无关查询词" },
      { query: "probe_alias", limit: 1 },
      { query: "抓取探测源", tool: "fetch" },
      { query: "fetch_alias", match: "exact" },
      { query: "探测|page", match: "regex" },
    ];
    for (const options of smokeOptions) {
      await discoverCapabilities({ search: catalog, fetch: [fetchProvider] }, options);
    }
    expect(calls).toEqual({ match: 0, fetch: 0 });
  });
});

describe("默认 fuzzy 精确命中来源标识优先（#31）", () => {
  it("命中来源 ID、正式名称或正式别名时只返回该来源的全部类别，不把能力别名或说明当来源名", async () => {
    const catalog = buildCatalog({
      categories: [
        { name: "general", description: "通用检索" },
        { name: "news", description: "新闻检索", aliases: ["headline"] },
      ],
      sources: [
        {
          id: "gateway.search:alpha",
          name: "alpha",
          displayName: "Alpha 展示",
          aliases: ["alpha_alias", "共用别名"],
          capabilities: [
            { category: "general", description: "alpha 通用" },
            { category: "news", description: "alpha 新闻" },
          ],
        },
        {
          id: "gateway.search:beta",
          name: "beta",
          displayName: "Beta 展示",
          description: "说明里出现 alpha 以及能力别名",
          aliases: ["beta_alias"],
          capabilities: [
            {
              category: "general",
              description: "alpha",
              aliases: ["alpha_alias", "共用别名"],
            },
          ],
        },
        {
          id: "gateway.search:gamma",
          name: "gamma",
          displayName: "Gamma 展示",
          capabilities: [{ category: "general", description: "无关来源" }],
        },
      ],
    });
    const labels = [
      "search|gateway.search:alpha|general",
      "search|gateway.search:alpha|news",
    ];
    for (const query of [
      "gateway.search:alpha",
      "alpha",
      "ALPHA",
      "ａｌｐｈａ",
      "alpha_alias",
      "共用别名",
    ]) {
      const response = await discoverCapabilities(
        { search: catalog },
        { query, limit: 50 },
      );
      expect({ query, total: response.total, labels: labelsOf(response.results).sort() }).toEqual({
        query,
        total: 2,
        labels: [...labels].sort(),
      });
    }

    const exact = await discoverCapabilities(
      { search: catalog },
      { query: "alpha_alias", match: "exact", limit: 50 },
    );
    expect(labelsOf(exact.results).sort()).toEqual(
      [...labels, "search|gateway.search:beta|general"].sort(),
    );
    const regex = await discoverCapabilities(
      { search: catalog },
      { query: "alpha_alias|gamma", match: "regex", limit: 50 },
    );
    expect(labelsOf(regex.results).sort()).toEqual(
      [...labels, "search|gateway.search:beta|general", "search|gateway.search:gamma|general"].sort(),
    );
  });

  it("多个来源共享正式别名时返回全部精确来源，不自动选一个", async () => {
    const catalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:one",
          name: "one",
          aliases: ["shared_alias"],
          capabilities: [
            { category: "general", description: "one general" },
            { category: "news", description: "one news" },
          ],
        },
        {
          id: "gateway.search:two",
          name: "two",
          aliases: ["shared_alias"],
          capabilities: [{ category: "general", description: "two general" }],
        },
        {
          id: "gateway.search:three",
          name: "three",
          capabilities: [
            { category: "general", description: "shared_alias 仅出现在说明里" },
          ],
        },
      ],
    });
    const response = await discoverCapabilities(
      { search: catalog },
      { query: "shared_alias", limit: 50 },
    );
    expect(response.total).toBe(3);
    expect(labelsOf(response.results).sort()).toEqual(
      [
        "search|gateway.search:one|general",
        "search|gateway.search:one|news",
        "search|gateway.search:two|general",
      ].sort(),
    );
  });

  it("工具过滤只匹配所选工具内的来源标识，工具与来源精确范围互不串源", async () => {
    const searchCatalog = buildCatalog({
      sources: [
        {
          id: "gateway.search:shared",
          name: "shared",
          aliases: ["shared_tool_alias"],
          capabilities: [{ category: "general", description: "search capability" }],
        },
        {
          id: "gateway.search:other",
          name: "other",
          description: "shared_tool_alias 仅出现在说明里",
          capabilities: [{ category: "general", description: "other capability" }],
        },
      ],
    });
    const fetchProvider = fetchProviderOf({
      id: "fetch:shared",
      displayName: "共享抓取",
      aliases: ["shared_tool_alias"],
      capabilities: [{ name: "page" }, { name: "pdf" }],
    });
    const input = { search: searchCatalog, fetch: [fetchProvider] };
    const searchOnly = await discoverCapabilities(input, {
      query: "shared_tool_alias",
      tool: "search",
      limit: 50,
    });
    expect(labelsOf(searchOnly.results)).toEqual([
      "search|gateway.search:shared|general",
    ]);
    const fetchOnly = await discoverCapabilities(input, {
      query: "shared_tool_alias",
      tool: "fetch",
      limit: 50,
    });
    expect(labelsOf(fetchOnly.results).sort()).toEqual([
      "fetch|fetch:shared|page",
      "fetch|fetch:shared|pdf",
    ]);
    const all = await discoverCapabilities(input, {
      query: "shared_tool_alias",
      limit: 50,
    });
    expect(labelsOf(all.results).sort()).toEqual(
      [
        "search|gateway.search:shared|general",
        "fetch|fetch:shared|page",
        "fetch|fetch:shared|pdf",
      ].sort(),
    );
  });

  it("无精确来源命中时仍支持拼写近似、描述与类别别名模糊检索", async () => {
    const catalog = buildCatalog({
      categories: [
        { name: "general", description: "通用检索" },
        { name: "news", description: "新闻检索", aliases: ["headline_alias"] },
      ],
      sources: [
        {
          id: "gateway.search:alpha",
          name: "alpha",
          displayName: "Alpha",
          description: "海洋观测与潮汐预报",
          capabilities: [
            { category: "general", description: "支持沿海灾害预警" },
            { category: "news", description: "深度调查报道" },
          ],
        },
        {
          id: "gateway.search:ocean",
          name: "ocean",
          aliases: ["海象"],
          description: "渔业与航运",
          capabilities: [{ category: "general", description: "航运信息" }],
        },
      ],
    });
    const typo = await discoverCapabilities(
      { search: catalog },
      { query: "alpah", limit: 50 },
    );
    expect(labelsOf(typo.results)).toContain("search|gateway.search:alpha|general");
    const byDescription = await discoverCapabilities(
      { search: catalog },
      { query: "潮汐预报", limit: 50 },
    );
    expect(labelsOf(byDescription.results)).toEqual(
      expect.arrayContaining([
        "search|gateway.search:alpha|general",
        "search|gateway.search:alpha|news",
      ]),
    );
    const byCategoryAlias = await discoverCapabilities(
      { search: catalog },
      { query: "headline_alias", limit: 50 },
    );
    expect(labelsOf(byCategoryAlias.results)).toContain(
      "search|gateway.search:alpha|news",
    );
  });
});
