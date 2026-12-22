import { describe, expect, it } from "vitest";
import {
  CapabilityPageError,
  discoverCapabilities,
  type CapabilitySearchResult,
} from "../src/capabilities/catalog.js";
import type { SourceCatalog, SourceDescriptor } from "../src/engines/source-catalog.js";
import type { FetchProvider } from "../src/fetch/plugins/types.js";

const SOURCE_COUNT = 18;
const CAPABILITIES_PER_SOURCE = 3;

function buildBulkCatalog(reverse = false): SourceCatalog {
  const sources: SourceDescriptor[] = Array.from({ length: SOURCE_COUNT }, (_, sourceIndex) => {
    const suffix = String(sourceIndex + 1).padStart(2, "0");
    const first = {
      category: `cat_${suffix}_1`,
      requiresQuery: true,
      own: false,
      multiCategory: true,
      description: `shared-page 能力 ${suffix}-1`,
      aliases: [`alias_${suffix}_1`],
    };
    const capabilities = Array.from({ length: CAPABILITIES_PER_SOURCE }, (_, index) => ({
      category: `cat_${suffix}_${index + 1}`,
      requiresQuery: index !== 1,
      own: false,
      multiCategory: true,
      description: `shared-page 能力 ${suffix}-${index + 1}`,
      aliases: [`alias_${suffix}_${index + 1}`],
    }));
    // 重复声明同一源同一类别，目录仍应按 (sourceId, category) 去重。
    capabilities.push({ ...first });
    return {
      id: `gateway.search:bulk_${suffix}`,
      group: "gateway.search",
      name: `bulk_${suffix}`,
      displayName: `批量源 ${suffix}`,
      description: "shared-page 本地能力目录",
      kind: "gateway" as const,
      account: `bulk_${suffix}`,
      aliases: [`bulk_alias_${suffix}`],
      capabilities,
      enabled: true,
      available: true,
    };
  });
  const ordered = reverse ? [...sources].reverse() : sources;
  return {
    sources: ordered,
    byId: new Map(ordered.map((source) => [source.id, source])),
    categories: [],
    categoryByName: new Map(),
    conflicts: [],
    warnings: [],
  };
}

function bulkFetchProvider(): FetchProvider {
  return {
    id: "fetch:bulk",
    platform: "bulk",
    displayName: "批量抓取源",
    description: "shared-page 抓取能力",
    aliases: ["bulk_fetch"],
    capabilities: [
      { name: "page", description: "shared-page 网页正文" },
      { name: "pdf", description: "shared-page PDF 正文" },
    ],
    match: () => false,
    enabled: () => true,
    available: () => true,
    fetch: async () => ({ ok: false }),
  };
}

function keyOf(item: CapabilitySearchResult["results"][number]): string {
  const capability = item.capability;
  const key = "category" in capability
    ? capability.category
    : "name" in capability
      ? capability.name
      : capability.type;
  return `${item.tool}|${item.sourceId}|${key}`;
}

describe("能力目录分页", () => {
  it("固定 54+ 项本地目录分页无遗漏无重复，末页与筛选后分页一致", async () => {
    const input = { search: buildBulkCatalog(), fetch: [bulkFetchProvider()] };
    const expectedTotal = SOURCE_COUNT * CAPABILITIES_PER_SOURCE + 2;

    const firstPage = await discoverCapabilities(input, { limit: 50 });
    expect(firstPage).toMatchObject({
      page: 1,
      page_size: 50,
      total: expectedTotal,
      total_pages: 2,
    });
    expect(firstPage.results).toHaveLength(50);
    const lastPage = await discoverCapabilities(input, { limit: 50, page: 2 });
    expect(lastPage).toMatchObject({
      page: 2,
      page_size: 50,
      total: expectedTotal,
      total_pages: 2,
    });
    expect(lastPage.results).toHaveLength(expectedTotal - 50);
    const allKeys = [...firstPage.results, ...lastPage.results].map(keyOf);
    expect(new Set(allKeys).size).toBe(expectedTotal);
    expect(allKeys).toHaveLength(expectedTotal);

    const searchItems: CapabilitySearchResult["results"] = [];
    for (let page = 1; page <= 6; page += 1) {
      const chunk = await discoverCapabilities(input, { tool: "search", limit: 10, page });
      expect(chunk).toMatchObject({
        page,
        page_size: 10,
        total: SOURCE_COUNT * CAPABILITIES_PER_SOURCE,
        total_pages: 6,
      });
      searchItems.push(...chunk.results);
    }
    expect(searchItems).toHaveLength(54);
    expect(new Set(searchItems.map(keyOf)).size).toBe(54);
    expect((searchItems.at(-1)!.capability as { category: string }).category).toMatch(
      /^cat_18_3$/,
    );

    // 排序稳定：源顺序反转不改变分页内容。
    const reversed = { ...input, search: buildBulkCatalog(true) };
    for (let page = 1; page <= 2; page += 1) {
      expect(await discoverCapabilities(reversed, { limit: 50, page })).toEqual(
        page === 1 ? firstPage : lastPage,
      );
    }

    // 先匹配筛选排序去重，再分页。
    const filtered = await discoverCapabilities(input, {
      query: "bulk_07",
      match: "exact",
      tool: "search",
      limit: 50,
    });
    expect(filtered).toMatchObject({ total: 3, total_pages: 1 });
    const filteredPage = await discoverCapabilities(input, {
      query: "bulk_07",
      match: "exact",
      tool: "search",
      limit: 2,
      page: 1,
    });
    const filteredLast = await discoverCapabilities(input, {
      query: "bulk_07",
      match: "exact",
      tool: "search",
      limit: 2,
      page: 2,
    });
    expect(filteredPage).toMatchObject({ page: 1, page_size: 2, total: 3, total_pages: 2 });
    expect(filteredPage.results).toHaveLength(2);
    expect(filteredLast).toMatchObject({ page: 2, page_size: 2, total: 3, total_pages: 2 });
    expect(filteredLast.results).toHaveLength(1);
    expect([...filteredPage.results, ...filteredLast.results]).toEqual(filtered.results);

    const onePerPage = await discoverCapabilities(input, { tool: "search", limit: 1, page: 54 });
    expect(onePerPage).toMatchObject({
      page: 54,
      page_size: 1,
      total: 54,
      total_pages: 54,
    });
    expect(onePerPage.results).toHaveLength(1);
  });

  it("空目录第 1 页可读，越界与非法参数明确失败", async () => {
    const empty = await discoverCapabilities({}, {});
    expect(empty).toEqual({
      page: 1,
      page_size: 10,
      total: 0,
      total_pages: 1,
      results: [],
    });
    expect(await discoverCapabilities({ fetch: [] }, { query: "任何", page: 1 })).toEqual({
      page: 1,
      page_size: 10,
      total: 0,
      total_pages: 1,
      results: [],
    });
    await expect(discoverCapabilities({}, { page: 2 })).rejects.toMatchObject({
      name: "CapabilityPageError",
      code: "CAPABILITY_PAGE_OUT_OF_RANGE",
      page: 2,
      totalPages: 1,
      total: 0,
    });
    const catalog = buildBulkCatalog();
    await expect(
      discoverCapabilities({ search: catalog }, { limit: 50, page: 3 }),
    ).rejects.toBeInstanceOf(CapabilityPageError);
    await expect(
      discoverCapabilities({ search: catalog }, { limit: 50, page: 3 }),
    ).rejects.toThrow(/页码 3 超出.*2 页.*54 条/);
    for (const page of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        discoverCapabilities({ search: catalog }, { page: page as number }),
      ).rejects.toThrow(RangeError);
    }
  });
});
