import { afterEach, describe, expect, it } from "vitest";
import { searchCapabilityCatalog } from "../src/capabilities/tool.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import type { LoadedExtensions } from "../src/extensions/loader.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import type { SearchParams, SearchService } from "../src/search/service.js";
import type { Settings } from "../src/settings/index.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";
import { createSilentLogger } from "./helpers/logger.js";
import {
  callsByStage,
  clearObjectChainCalls,
  createObjectChainRoot,
  loadObjectChainExtensions,
  removeObjectChainRoot,
  type ObjectChainRoot,
} from "./helpers/object-chain-fixture.js";

interface SearchEnv {
  env: ObjectChainRoot;
  loaded: LoadedExtensions;
  settings: Settings;
  search: SearchService;
}

const disabledDomainFilter: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

const roots: ObjectChainRoot[] = [];

afterEach(() => {
  resetExternalEngineProvidersForTests();
  for (const root of roots.splice(0)) removeObjectChainRoot(root);
});

async function createSearchEnv(
  ids: readonly string[] = ["chain-a", "chain-b"],
): Promise<SearchEnv> {
  const env = createObjectChainRoot(ids);
  roots.push(env);
  const loaded = await loadObjectChainExtensions(env);
  expect(loaded.errors).toEqual([]);
  setExternalEngineProviders(loaded.engines);
  const settings = makeSettings({
    ad_filter: { enabled: false },
    rerank: { enabled: false, engine_boost: {} },
    search: {
      max_results: 5,
      max_results_cap: 5,
      max_concurrent: 2,
      source_max_concurrent: 4,
      request_timeout_ms: 1000,
    },
  });
  const search = createRuntimeSearchService(settings, makeSecrets(), createSilentLogger(), {
    domainFilter: disabledDomainFilter,
    objectPlugins: loaded.objects,
  });
  return { env, loaded, settings, search };
}

function searchScoped(service: SearchService, params: SearchParams) {
  return service.search(params);
}

function searchCallsOf(env: ObjectChainRoot) {
  return callsByStage(env, "search");
}

function expectScopeRejected(
  outcome: Awaited<ReturnType<SearchService["search"]>>,
  env: ObjectChainRoot,
  label: string,
): void {
  expect(outcome.ok, `${label}: ${outcome.text}`).toBe(false);
  expect(outcome.code, label).toBe("SEARCH_INVALID");
  expect(searchCallsOf(env), label).toHaveLength(0);
}

describe("SearchService.search scope 正式分发", () => {
  it("只分发至引用所属 V2 插件，其正式 search 收到 scope 且其它插件不调用", async () => {
    const { env, search } = await createSearchEnv();
    const outcome = await searchScoped(search, {
      query: "hello",
      scope: { ref: "chain-a@item=1" },
    });
    expect(outcome.ok, outcome.text).toBe(true);
    const calls = searchCallsOf(env);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      plugin: "chain-a",
      query: "hello",
      categories: ["general"],
      scope: { ref: "chain-a@item=1" },
      hasScope: true,
    });
    expect(calls[0]!.optionsKeys).toContain("scope");
    expect(outcome.results?.map((item) => item.ref)).toEqual(["chain-a@item=1"]);
    expect(outcome.text).toContain("Hit:hello");
    expect(callsByStage(env, "resolve")).toContainEqual(
      expect.objectContaining({ plugin: "chain-a", address: "item=1", version: null }),
    );
  });

  it("把 scope.version 传给插件并校验对象版本一致", async () => {
    const { env, search } = await createSearchEnv();
    const outcome = await searchScoped(search, {
      query: "hello",
      scope: { ref: "chain-a@item=1", version: "v7" },
    });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(searchCallsOf(env)).toEqual([
      expect.objectContaining({
        plugin: "chain-a",
        query: "hello",
        scope: { ref: "chain-a@item=1", version: "v7" },
      }),
    ]);
    expect(callsByStage(env, "resolve")).toContainEqual(
      expect.objectContaining({ plugin: "chain-a", address: "item=1", version: "v7" }),
    );
  });

  it("版本不符拒绝且不调用任何正式 search，也不回退", async () => {
    const { env, search } = await createSearchEnv();
    clearObjectChainCalls(env);
    const outcome = await searchScoped(search, {
      query: "hello",
      scope: { ref: "chain-a@item=1", version: "v8" },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("SEARCH_INVALID");
    expect(searchCallsOf(env)).toHaveLength(0);
  });

  it("不支持、非法引用、无引擎与不支持类别均拒绝且零分发", async () => {
    const { env, search } = await createSearchEnv(["chain-a", "chain-b", "chain-nosearch"]);
    const scenarios: Array<[string, Partial<SearchParams>]> = [
      ["未声明 searchable", { scope: { ref: "chain-a@plain" } }],
      ["未注册命名空间", { scope: { ref: "ghost@item=1" } }],
      ["保留 web 命名空间", { scope: { ref: "web@https://example.com" } }],
      ["插件无搜索引擎", { scope: { ref: "chain-nosearch@item=1" } }],
      ["非法引用格式", { scope: { ref: "missing-at" } }],
      ["空引用", { scope: { ref: "" } }],
      ["引擎不支持类别", { scope: { ref: "chain-a@item=1" }, categories: "news" }],
    ];
    for (const [label, params] of scenarios) {
      clearObjectChainCalls(env);
      const outcome = await searchScoped(search, { query: "hello", ...params });
      expectScopeRejected(outcome, env, label);
    }
  });

  it("显式指定其他源或混入其他源拒绝；显式指定所属源允许", async () => {
    const { env, search } = await createSearchEnv();
    const own = await searchScoped(search, {
      query: "hello",
      engines: "gateway.search:chain-a",
      scope: { ref: "chain-a@item=1" },
    });
    expect(own.ok, own.text).toBe(true);
    expect(searchCallsOf(env)).toEqual([
      expect.objectContaining({ plugin: "chain-a", scope: { ref: "chain-a@item=1" } }),
    ]);

    const rejected: Array<[string, Partial<SearchParams>]> = [
      ["显式其他引擎", { engines: "gateway.search:chain-b" }],
      ["混入其他引擎", { engines: "gateway.search:chain-a,gateway.search:chain-b" }],
      ["限定类别指向其他源", { categories: "gateway.search:chain-b:general" }],
    ];
    for (const [label, params] of rejected) {
      clearObjectChainCalls(env);
      const outcome = await searchScoped(search, {
        query: "hello",
        scope: { ref: "chain-a@item=1" },
        ...params,
      });
      expectScopeRejected(outcome, env, label);
      expect(callsByStage(env, "resolve"), `${label}: 应在出站前拒绝 resolve`).toHaveLength(0);
    }
  });

  it("scoped 结果仍经过正式融合与 numResults 上限", async () => {
    const { env, search } = await createSearchEnv();
    const outcome = await searchScoped(search, {
      query: "many",
      scope: { ref: "chain-a@collection" },
      numResults: 2,
    });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.results?.map((item) => item.ref)).toEqual([
      "chain-a@item=1",
      "chain-a@item=2",
    ]);
    expect(outcome.results).toHaveLength(2);
    expect(outcome.text).toContain("Hit 1 line");
    expect(outcome.text).toContain("Hit 2 line");
    expect(searchCallsOf(env)).toEqual([
      expect.objectContaining({
        plugin: "chain-a",
        query: "many",
        scope: { ref: "chain-a@collection" },
      }),
    ]);
  });
});

describe("searchable 对象能力发现", () => {
  it("search_capabilities 可按 object 发现 searchable 对象及引用元数据，并保留 search 源发现", async () => {
    const { loaded, settings } = await createSearchEnv();
    const baseOptions = {
      settings,
      secrets: makeSecrets(),
      logger: createSilentLogger(),
      objectPlugins: loaded.objects,
    };

    const objects = await searchCapabilityCatalog({
      ...baseOptions,
      tool: "object",
      query: "item",
      match: "exact",
      limit: 50,
    });
    expect(objects.structuredContent.total).toBeGreaterThanOrEqual(1);
    expect(objects.structuredContent.results.every((row) => row.tool === "object")).toBe(true);
    expect(objects.structuredContent.results).toContainEqual(
      expect.objectContaining({
        tool: "object",
        sourceId: "chain-a",
        displayName: "Chain A",
        description: "Chain A plugin",
        available: true,
        capability: expect.objectContaining({
          type: "item",
          searchable: true,
          description: "Searchable item",
          refSyntax: "chain-a@item={id}",
          examples: ["chain-a@item=1"],
        }),
      }),
    );

    const searchSources = await searchCapabilityCatalog({
      ...baseOptions,
      tool: "search",
      query: "gateway.search:chain-a",
      match: "exact",
      limit: 50,
    });
    expect(searchSources.structuredContent.results).toContainEqual(
      expect.objectContaining({
        tool: "search",
        sourceId: "gateway.search:chain-a",
        available: true,
      }),
    );
  });
});
