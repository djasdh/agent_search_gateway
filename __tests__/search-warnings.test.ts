import { afterEach, expect, it } from "vitest";
import type { EngineProvider, GatewaySearchResult, SearchCandidate } from "../src/engines/provider.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import type { SearchPageStore } from "../src/search/page-store.js";
import { readSearchPage } from "../src/search/pagination.js";
import { createSearchService } from "../src/search/service.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const openFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };

function memoryPageStore(): SearchPageStore {
  const pages = new Map<string, string[]>();
  let seq = 0;
  return {
    save(items) {
      const id = `warn-page-${++seq}`;
      pages.set(id, [...items]);
      return id;
    },
    read(id, page) {
      const stored = pages.get(id);
      if (!stored) return undefined;
      if (!Number.isSafeInteger(page) || page < 1 || page > stored.length) {
        throw new RangeError("页码超出范围");
      }
      return stored[page - 1];
    },
    close() {},
  };
}

function pageProvider(): EngineProvider {
  const results: SearchCandidate[] = [
    { ref: "web@https://example.test/1", text: "First result" },
    { ref: "web@https://example.test/2", text: "Second result" },
  ];
  return {
    id: "gateway.search:alpha",
    group: "gateway.search",
    name: "alpha",
    kind: "gateway",
    displayName: "alpha",
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    enabled: () => true,
    runtime: {
      kind: "search",
      async search(): Promise<GatewaySearchResult> {
        return { ok: true, latencyMs: 1, results };
      },
    },
  };
}

function makeService(pageStore: SearchPageStore) {
  setExternalEngineProviders([pageProvider()]);
  const settings = makeSettings({
    search: {
      routing: {
        categories: { general: { mode: "auto", resident: ["gateway.search:alpha"] } },
      },
    },
    rerank: { enabled: false, engine_boost: {} },
    embedding: { enabled: false },
  });
  return createSearchService(
    searchServiceDeps(settings, makeSecrets()),
    openFilter,
    silentLogger,
    { pageStore },
  );
}

afterEach(() => {
  resetExternalEngineProvidersForTests();
});

it("成功结果的必要警告随分页快照保存并在显式翻页时读回", async () => {
  const store = memoryPageStore();
  const service = makeService(store);
  const first = await service.search({ query: "alpha site:example.test", numResults: 1 });
  expect(first.ok, first.text).toBe(true);
  const warning = "已执行 site: 主机名约束（example.test）。";
  expect(first.warnings).toContain(warning);
  expect(first.partial).toBe(false);
  expect(first.text).toContain(`> ${warning}`);
  const id = first.pagination?.search_id;
  expect(id).toBeTruthy();

  const second = readSearchPage(store, { query: id!, page: 2 });
  expect(second.ok, second.text).toBe(true);
  expect(second.warnings).toEqual(first.warnings);
  expect(second.partial).toBe(false);
  expect(second.pagination).toMatchObject({ page: 2, total: 2, total_pages: 2, partial: false });
  expect(second.text).toContain(`> ${warning}`);
  expect(second.results).toHaveLength(1);
});

it("旧分页快照缺少 warnings 时按无警告读取", () => {
  const id = "legacy";
  const legacy = {
    page: 1,
    page_size: 1,
    total: 1,
    total_pages: 1,
    text: "old",
    results: [],
  };
  const store: SearchPageStore = {
    save: () => id,
    read: (requested, page) => requested === id && page === 1 ? JSON.stringify(legacy) : undefined,
    close: () => {},
  };
  const outcome = readSearchPage(store, { query: id, page: 1 });
  expect(outcome.ok, outcome.text).toBe(true);
  expect(outcome.warnings).toEqual([]);
  expect(outcome.partial).toBe(false);
});
