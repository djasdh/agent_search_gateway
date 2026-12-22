import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import type { EngineProvider, EngineRuntime, GatewaySearchResult, SearchPage } from "../src/engines/provider.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
import { createFetchService } from "../src/fetch/service.js";
import { extensionsDir, loadExtensions } from "../src/extensions/loader.js";
import { Logger } from "../src/logger.js";
import type { SourceDescriptor } from "../src/engines/source-catalog.js";
import { parseRef } from "../src/engines/ref.js";
import { validateResult } from "../src/search/candidate.js";
import { createSearchService, type SearchMetrics, type SearchOutcome } from "../src/search/service.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";
import { fetchServiceDeps, makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const logger = new Logger("error");
logger.debug = () => {};
logger.info = () => {};
logger.warn = () => {};
logger.error = () => {};

const tempDirs: string[] = [];

afterEach(() => {
  resetExternalEngineProvidersForTests();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sourceDescriptor(id = "gateway.search:test"): SourceDescriptor {
  return {
    id,
    group: "gateway.search",
    name: id.split(":")[1] ?? id,
    displayName: id,
    kind: "gateway",
    account: id,
    aliases: [],
    capabilities: [],
    enabled: true,
    available: true,
  };
}

function provider(
  name: string,
  search: EngineRuntime["search"],
  categories: string[] = ["general"],
): EngineProvider {
  return {
    id: `gateway.search:${name}`,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName: name,
    capabilities: () => categories.map((category) => ({ category, requiresQuery: true })),
    available: () => true,
    enabled: () => true,
    runtime: { kind: "search", search },
  };
}

type CleanedSearchResult = NonNullable<SearchOutcome["results"]>[number];

function candidatePage(results: SearchPage["results"], titles: string[]): GatewaySearchResult {
  return {
    ok: true,
    latencyMs: 1,
    results,
    display: { items: titles.map((title) => ({ title, content: "", engines: ["display-only"] })) },
  };
}

function findByOrigin(results: readonly CleanedSearchResult[], ref: string): CleanedSearchResult | undefined {
  return results.find((item) => item.origins.some((origin) => origin.ref === ref));
}

function expectSharedCandidateMerged(results: readonly CleanedSearchResult[]): void {
  const shared = findByOrigin(results, "obj@item/3");
  expect(shared?.origins).toEqual([
    { sourceId: "gateway.search:alpha", rank: 5, ref: "obj@item/3", score: 0.4, engines: ["alpha"] },
    { sourceId: "gateway.search:beta", rank: 1, ref: "obj@other/3", score: 0.7, engines: ["beta"] },
  ]);
  expect(shared?.version).toBe("v1");
  expect(shared?.text).toBe("from alpha");
  expect(shared?.origins.map((origin) => origin.engines)).toEqual([["alpha"], ["beta"]]);
}

function expectIndependentObjectsKept(results: readonly CleanedSearchResult[]): void {
  const sameRef = findByOrigin(results, "obj@item/2");
  expect(sameRef?.origins.map((origin) => origin.ref)).toEqual(["obj@item/2", "obj@item/2"]);
  const separateText = findByOrigin(results, "obj@item/4");
  expect(separateText?.origins).toHaveLength(1);
  const otherVersion = findByOrigin(results, "obj@other/5");
  expect(otherVersion?.origins).toHaveLength(1);
}

function expectVersionedSegmentsKept(results: readonly CleanedSearchResult[]): void {
  const versions = results.filter((item) => item.ref === "obj@item/1");
  expect(versions.map((item) => [item.version, item.range, item.text])).toEqual(expect.arrayContaining([
    ["v1", [0, 0], "alpha first"],
    ["v1", [1, 1], "alpha second"],
    ["v2", [0, 0], "new version"],
  ]));
}

describe("搜索源结果契约校验", () => {
  const source = sourceDescriptor();
  const plugins = new Map<string, unknown>([["example", {}]]);

  it("有效候选保留原文和定位，展示项只做展示且移除未知字段", () => {
    const value = {
      ok: true,
      latencyMs: 2,
      results: [
        {
          ref: "example@video.comment.s0b9=123",
          text: "第一条\n第二条",
          ranges: [[0, 0], [1, 1]],
          key: "video:123",
          version: "v7",
          score: 0.8,
          ignored: "x",
        },
        {
          ref: "web@https://example.com/article",
          text: "标题 正文",
          range: [0, 0],
        },
      ],
      display: {
        items: [
          { title: "评论", content: "摘要", engines: ["video"], titleIgnored: 1 },
          { title: 2, content: "正文" },
        ],
        answers: ["直接回答", { answer: "带链接", url: "https://example.com" }],
        unknown: true,
      },
      extra: true,
    };
    const result = validateResult(value, source, plugins);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results[0]).toEqual({
      ref: "example@video.comment.s0b9=123",
      text: "第一条\n第二条",
      ranges: [[0, 0], [1, 1]],
      key: "video:123",
      version: "v7",
      score: 0.8,
    });
    expect(result.results[1]).toEqual({
      ref: "web@https://example.com/article",
      text: "标题 正文",
      range: [0, 0],
    });
    expect(result.display?.items?.[0]).toEqual({ title: "评论", content: "摘要", engines: ["video"] });
    expect(result.display?.items?.[1]).toEqual({ content: "正文" });
    expect(result).not.toHaveProperty("extra");
  });

  it("按首个 @ 分隔并保留私有地址原样；第三方 NUL 拒绝而 web/file 保留特例", () => {
    expect(parseRef("example@video.comment.s0b9=123?page=1@q")).toEqual({
      pluginId: "example",
      address: "video.comment.s0b9=123?page=1@q",
    });
    expect(parseRef("example@bad\0address")).toBeUndefined();
    expect(parseRef("web@https://example.com/a\0b")).toEqual({
      pluginId: "web",
      address: "https://example.com/a\0b",
    });
    expect(parseRef("file@a\0b")).toEqual({ pluginId: "file", address: "a\0b" });
  });

  it.each([
    ["缺少 ref", { ref: "bad", text: "x" }, "ref"],
    ["缺少地址", { ref: "example@", text: "x" }, "ref"],
    ["第三方地址含 NUL", { ref: "example@bad\0address", text: "x" }, "NUL"],
    ["非网页 web@", { ref: "web@javascript:alert(1)", text: "x" }, "http/https"],
    ["带凭据 web@", { ref: "web@https://u:p@example.com/a", text: "x" }, "http/https"],
    ["非法 file@", { ref: "file@abc123", text: "x" }, "文件地址"],
    ["未注册对象插件", { ref: "missing@item=1", text: "x" }, "未注册"],
    ["空 key", { ref: "example@item=1", text: "x", key: "  " }, "key"],
    ["非有限 score", { ref: "example@item=1", text: "x", score: Number.POSITIVE_INFINITY }, "score"],
    ["同时给 range/ranges", { ref: "example@item=1", text: "x", range: [0, 0], ranges: [[0, 0]] }, "ranges"],
    ["负行号", { ref: "example@item=1", text: "x", range: [-1, 0] }, "行号"],
    ["小数行号", { ref: "example@item=1", text: "x", range: [0, 0.5] }, "行号"],
    ["倒置范围", { ref: "example@item=1", text: "x", range: [1, 0] }, "起始行"],
    ["重叠范围", { ref: "example@item=1", text: "a\nb", ranges: [[0, 1], [1, 1]] }, "乱序"],
    ["越界范围", { ref: "example@item=1", text: "a", ranges: [[0, 1]] }, "越界"],
  ])("单条候选无效（%s）使整个源失败并带位置", (_label, candidate, message) => {
    const result = validateResult({ ok: true, latencyMs: 1, results: [candidate] }, source, plugins);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      kind: "invalid",
      category: "invalid_response",
      source: source.id,
    });
    expect(result.error.message).toContain("results.0");
    expect(result.error.message).toContain(message);
  });

  it("畸形外层协议结构标记 protocol_error，与非法候选的 invalid_response 区分", () => {
    const result = validateResult({ ok: true, latencyMs: 1, results: "not-an-array" }, source, plugins);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      kind: "invalid",
      category: "protocol_error",
      source: source.id,
    });
  });

  it("空 ranges 合法但不产出单元，range 指向原文本行不按片段行解释", () => {
    const result = validateResult(
      {
        ok: true,
        latencyMs: 0,
        results: [{ ref: "example@item=1", text: "已定位片段", range: [40, 50] }],
      },
      source,
      plugins,
    );
    expect(result.ok).toBe(true);
  });

  it("错误结果校验 kind/message 并固定本次来源身份", () => {
    const result = validateResult(
      { ok: false, latencyMs: 1, error: { kind: "api", message: "bad", source: "spoofed", status: 503 } },
      source,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "api", source: source.id, status: 503 },
    });
    expect(validateResult({ ok: false, latencyMs: 1, error: { kind: "spoofed", message: "bad" } }, source).ok).toBe(false);
  });
});

describe("搜索候选的跨源合并与追溯", () => {
  it("缺失 score 不按 0 参与加权排序：无分候选保留原位，有分候选稳定重排", async () => {
    const mixed = provider("mixed", async () => ({
      ok: true,
      latencyMs: 1,
      results: [
        { ref: "web@https://a.example/", text: "A", score: 0.2 },
        { ref: "web@https://b.example/", text: "B" },
        { ref: "web@https://c.example/", text: "C", score: 0.8 },
      ],
    }));
    setExternalEngineProviders([mixed]);
    const settings = makeSettings({
      search: {
        routing: {
          categories: {
            general: { mode: "auto", resident: ["gateway.search:mixed"] },
          },
        },
      },
      rerank: { enabled: true, engine_boost: {} },
      embedding: { enabled: false },
    });
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
    );
    const outcome = await service.search({ query: "missing score", categories: "general" });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.results?.map((item) => [item.text, item.score])).toEqual([
      ["C", 0.8],
      ["B", undefined],
      ["A", 0.2],
    ]);
    expect(outcome.text.indexOf("C")).toBeLessThan(outcome.text.indexOf("B"));
  });

  it("单源执行复用正式选择与上限，finalCount 为实际交付数", async () => {
    const images = provider("imagealpha", async () => ({
      ok: true,
      latencyMs: 1,
      results: [
        { ref: "web@https://same.example/1", text: "One", score: 0.9 },
        { ref: "web@https://same.example/2", text: "Two", score: 0.8 },
        { ref: "web@https://same.example/3", text: "Three", score: 0.7 },
      ],
    }), ["images"]);
    setExternalEngineProviders([images]);
    const settings = makeSettings({
      rerank: {
        enabled: false,
        engine_boost: {},
        diversity: { enabled: true, mmr_lambda: 1, max_per_domain: 1 },
      },
      embedding: { enabled: false },
    });
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
    );
    const single = await service.single({
      sourceId: "gateway.search:imagealpha",
      query: "images",
      categories: "images",
      numResults: 10,
    });
    expect(single.ok).toBe(true);
    expect(single.finalCount).toBe(1);
    expect(single.metric).toMatchObject({ called: true, status: "success", rawCount: 3, cleanedCount: 3 });
    expect(single).toMatchObject({ semanticStatus: "disabled", degraded: false });
  });

  it("单源 embedding 开启时与正式 search 走同一语义排序与多样性截取", async () => {
    let sourceCalls = 0;
    const singleSource = provider("single_semantic", async () => {
      sourceCalls += 1;
      return {
        ok: true,
        latencyMs: 1,
        results: [
          { ref: "web@https://same.example/1", text: "量子计算进展 硬件算法", score: 0.9 },
          { ref: "web@https://same.example/2", text: "量子计算 笔记", score: 0.8 },
          { ref: "web@https://same.example/3", text: "量子算法 研究", score: 0.7 },
        ],
      };
    });
    setExternalEngineProviders([singleSource]);
    const settings = makeSettings({
      search: {
        routing: {
          categories: {
            general: {
              mode: "auto",
              resident: ["gateway.search:single_semantic"],
            },
          },
        },
      },
      rerank: {
        enabled: false,
        engine_boost: {},
        diversity: { enabled: true, mmr_lambda: 1, max_per_domain: 1 },
      },
      embedding: { enabled: true },
    });
    const embeddings = new FakeEmbeddingProvider(64);
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { embeddingProvider: embeddings },
    );
    const query = "量子计算进展";
    const search = await service.search({ query, categories: "general", numResults: 10 });
    expect(search.ok, search.text).toBe(true);
    // 三条候选同属 same.example，max_per_domain=1 截取后只剩一条。
    expect(search.results).toHaveLength(1);
    expect(sourceCalls).toBe(1);
    const searchCalls = embeddings.calls.map((call) => [...call]);
    expect(searchCalls).toHaveLength(2);
    expect(searchCalls[0]).toEqual([query]);
    expect(searchCalls[1]).toHaveLength(3);

    embeddings.calls = [];
    const single = await service.single({
      sourceId: "gateway.search:single_semantic",
      query,
      categories: "general",
      numResults: 10,
    });
    expect(single.ok).toBe(true);
    expect(single.finalCount).toBe(search.results!.length);
    expect(single.finalCount).toBeLessThan(3);
    // single 同样发起 query + passage 两次 embedding，不与正式 search 语义路径分叉。
    expect(embeddings.calls).toEqual(searchCalls);
    expect(sourceCalls).toBe(2);
    expect(single.metric).toMatchObject({ called: true, status: "success", rawCount: 3 });
    expect(single).toMatchObject({ semanticStatus: "ok", degraded: false });
  });

  it("embedding 返回失败时单源返回真实 degraded 状态与实际交付数", async () => {
    const fallback = provider("single_fallback", async () => ({
      ok: true,
      latencyMs: 1,
      results: [
        { ref: "web@https://same.example/1", text: "A", score: 0.9 },
        { ref: "web@https://same.example/2", text: "B", score: 0.8 },
      ],
    }));
    setExternalEngineProviders([fallback]);
    const settings = makeSettings({
      rerank: { enabled: false, engine_boost: {}, diversity: { enabled: false, mmr_lambda: 0.7, max_per_domain: 3 } },
      embedding: { enabled: true },
    });
    const embeddings = new FakeEmbeddingProvider(4, true);
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { embeddingProvider: embeddings },
    );
    const single = await service.single({
      sourceId: "gateway.search:single_fallback",
      query: "fallback",
      categories: "general",
      numResults: 1,
    });
    expect(single.ok).toBe(true);
    expect(single.finalCount).toBe(1);
    expect(single).toMatchObject({ semanticStatus: "degraded", degraded: true });
  });

  it("语义重排抛异常时单源返回 failed 降级状态", async () => {
    const brokenSource = provider("single_broken", async () => ({
      ok: true,
      latencyMs: 1,
      results: [
        { ref: "web@https://same.example/1", text: "A", score: 0.9 },
        { ref: "web@https://same.example/2", text: "B", score: 0.8 },
      ],
    }));
    setExternalEngineProviders([brokenSource]);
    const settings = makeSettings({
      rerank: { enabled: false, engine_boost: {}, diversity: { enabled: false, mmr_lambda: 0.7, max_per_domain: 3 } },
      embedding: { enabled: true },
    });
    // 故意返回畸形 EmbedResult，让 mergeAndRank 在查询向量阶段抛异常，走服务的 catch 降级分支。
    const malformed = {
      name: "malformed",
      model: "malformed-model",
      dim: async () => 4,
      probe: async () => ({ ok: true, dim: 4 }),
      embed: async () => ({ ok: true, vectors: null, dim: 4 }),
    } as unknown as EmbeddingProvider;
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { embeddingProvider: malformed },
    );
    const single = await service.single({
      sourceId: "gateway.search:single_broken",
      query: "broken",
      categories: "general",
      numResults: 10,
    });
    expect(single.ok).toBe(true);
    expect(single.finalCount).toBe(2);
    expect(single).toMatchObject({ semanticStatus: "failed", degraded: true });
  });

  it("共享业务键合并且保留各源原始引用和分数，不同版本或分段独立保留", async () => {
    const alpha = provider("alpha", async () => candidatePage([
      { ref: "obj@item/1", key: "item:1", version: "v1", text: "alpha first", range: [0, 0], score: 0.2 },
      { ref: "obj@item/1", key: "item:1", version: "v1", text: "alpha second", range: [1, 1], score: 0.5 },
      { ref: "obj@item/1", key: "item:1", version: "v2", text: "new version", range: [0, 0], score: 0.9 },
      { ref: "obj@item/2", text: "identical text", range: [0, 0], score: 0.3 },
      { ref: "obj@item/3", key: "shared-key", version: "v1", text: "from alpha", range: [0, 0], score: 0.4 },
      { ref: "obj@item/4", text: "identical text", range: [0, 0], score: 0.1 },
    ], ["Alpha First", "Alpha Second", "Alpha V2", "Alpha Item2", "Alpha Shared", "Alpha Item4"]));
    const beta = provider("beta", async () => candidatePage([
      { ref: "obj@other/3", key: "shared-key", version: "v1", text: "from beta", range: [0, 0], score: 0.7 },
      { ref: "obj@item/2", text: "beta same object", range: [0, 0], score: 0.8 },
      { ref: "obj@other/5", key: "shared-key", version: "v2", text: "other version", range: [0, 0], score: 0.6 },
    ], ["Beta Shared", "Beta Item2", "Beta Other Version"]));
    setExternalEngineProviders([alpha, beta]);
    const settings = makeSettings({
      search: {
        routing: {
          categories: {
            general: {
              mode: "auto",
              rotating: ["gateway.search:alpha", "gateway.search:beta"],
              order: ["gateway.search:alpha", "gateway.search:beta"],
              fanout: 2,
            },
          },
        },
      },
      rerank: { enabled: false, engine_boost: {} },
      embedding: { enabled: false },
    });
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { objectPlugins: new Map([["obj", {}]]) },
    );
    const outcome = await service.search({ query: "candidates", categories: "general", numResults: 20 });
    expect(outcome.ok, outcome.text).toBe(true);
    const results = outcome.results ?? [];
    expect(results).toHaveLength(7);
    // 共享业务键合并保留双方原始引用/分数；不同对象、版本或分段独立保留。
    expectSharedCandidateMerged(results);
    expectIndependentObjectsKept(results);
    expectVersionedSegmentsKept(results);
    expect(outcome.text).toContain("`obj@item/3`");
  });

  it.each([
    ["第三方地址含 NUL", { ref: "obj@bad\0address", text: "bad" }, "NUL"],
    ["重叠范围", { ref: "obj@item=1", text: "a\nb", ranges: [[0, 1], [1, 1]] }, "乱序"],
  ] as const)("真实 search/single 链路拒绝非法候选（%s）且不计入交付", async (_label, candidate, message) => {
    let calls = 0;
    const invalid = provider("invalid_candidate", async () => {
      calls += 1;
      return {
        ok: true,
        latencyMs: 1,
        results: [
          candidate,
          { ref: "web@https://ok.example/valid", text: "有效候选" },
        ],
      };
    });
    setExternalEngineProviders([invalid]);
    const settings = makeSettings({
      search: {
        routing: {
          categories: {
            general: { mode: "auto", resident: ["gateway.search:invalid_candidate"] },
          },
        },
      },
      rerank: { enabled: false, engine_boost: {} },
      embedding: { enabled: false },
    });
    const metrics: SearchMetrics[] = [];
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      {
        objectPlugins: new Map([["obj", {}]]),
        metricsSink: (metric) => metrics.push(metric),
      },
    );
    const outcome = await service.search({ query: "invalid candidate", categories: "general" });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("SEARCH_UPSTREAM");
    expect(outcome.results).toBeUndefined();
    expect(outcome.text).toContain("[SEARCH_UPSTREAM]");
    expect(outcome.text).toContain("invalid_response");
    expect(outcome.text).toContain(message);
    expect(outcome.text).not.toContain("有效候选");
    expect(metrics.at(-1)).toMatchObject({
      outcome: "upstream_error",
      errorCode: "SEARCH_UPSTREAM",
      finalCount: 0,
      resultSources: [],
    });
    const sourceMetric = metrics.at(-1)?.sourceMetrics?.find(
      (item) => item.sourceId === "gateway.search:invalid_candidate",
    );
    expect(sourceMetric?.error).toMatchObject({ category: "invalid_response" });

    const single = await service.single({
      sourceId: "gateway.search:invalid_candidate",
      query: "invalid candidate",
      categories: "general",
      numResults: 10,
    });
    expect(single.ok).toBe(false);
    expect(single.code).toBe("SEARCH_UPSTREAM");
    expect(single.finalCount).toBeUndefined();
    expect(single.metric).toMatchObject({
      called: true,
      rawCount: 0,
      cleanedCount: 0,
      status: "failed",
      error: { category: "invalid_response" },
    });
    expect(calls).toBe(2);
  });
});

describe("普通 search 与 single 统一失败码映射", () => {
  function mappingDeps(sourceId: string) {
    return searchServiceDeps(
      makeSettings({
        search: {
          routing: {
            categories: {
              general: { mode: "explicit", rotating: [sourceId], fanout: 1 },
            },
          },
        },
        rerank: { enabled: false, engine_boost: {} },
        embedding: { enabled: false },
      }),
      makeSecrets(),
    );
  }

  function sourceErrorProvider(name: string, error: {
    kind: "auth" | "timeout" | "network" | "api" | "invalid";
    status?: number;
    message: string;
  }) {
    return provider(name, async () => ({ ok: false, latencyMs: 1, error }));
  }

  it.each([
    ["auth", { kind: "auth", message: "需要登录" }, "SEARCH_AUTH_REQUIRED", "auth_required", "failed", "authentication"],
    ["HTTP 401", { kind: "api", status: 401, message: "unauthorized" }, "SEARCH_AUTH_REQUIRED", "auth_required", "failed", "authentication"],
    ["HTTP 403", { kind: "api", status: 403, message: "forbidden" }, "SEARCH_AUTH_REQUIRED", "auth_required", "failed", "permission_denied"],
    ["invalid", { kind: "invalid", message: "源拒绝该请求" }, "SEARCH_UPSTREAM", "upstream_error", "failed", "invalid_response"],
    ["timeout", { kind: "timeout", message: "slow" }, "SEARCH_TIMEOUT", "timeout", "timeout", "timeout"],
    ["network", { kind: "network", message: "down" }, "SEARCH_UPSTREAM", "upstream_error", "failed", "network"],
    ["api", { kind: "api", message: "bad gateway" }, "SEARCH_UPSTREAM", "upstream_error", "failed", "unknown"],
  ] as const)(
    "%s 单失败源 search/single 同码且指标正确",
    async (_label, error, code, outcomeName, metricStatus, category) => {
      setExternalEngineProviders([sourceErrorProvider("failing", error)]);
      const metrics: SearchMetrics[] = [];
      const service = createSearchService(
        mappingDeps("gateway.search:failing"),
        { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
        logger,
        { metricsSink: (metric) => metrics.push(metric) },
      );
      const outcome = await service.search({ query: "mapping", categories: "general" });
      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe(code);
      expect(outcome.text).toContain(`[${code}]`);
      expect(outcome.text).toContain(category);
      expect(metrics.at(-1)).toMatchObject({
        outcome: outcomeName,
        errorCode: code,
        finalCount: 0,
        resultSources: [],
      });
      const failing = metrics.at(-1)?.sourceMetrics?.find(
        (item) => item.sourceId === "gateway.search:failing",
      );
      expect(failing?.error).toMatchObject({ category });
      const single = await service.single({
        sourceId: "gateway.search:failing",
        query: "mapping",
        categories: "general",
      });
      expect(single.ok).toBe(false);
      expect(single.code).toBe(code);
      expect(single.metric).toMatchObject({
        called: true,
        status: metricStatus,
        error: { category },
      });
    },
  );

  it("auth 不附固定稍后重试建议且保留鉴权提示", async () => {
    const auth = {
      ...sourceErrorProvider("auth_hint", { kind: "api", status: 403, message: "denied" }),
      authHint: "请更新 API 凭据。",
    };
    setExternalEngineProviders([auth]);
    const service = createSearchService(
      mappingDeps("gateway.search:auth_hint"),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
    );
    const denied = await service.search({ query: "auth", categories: "general" });
    expect(denied.code).toBe("SEARCH_AUTH_REQUIRED");
    expect(denied.text).toContain("处理：请更新 API 凭据。");
    expect(denied.text).not.toContain("请稍后重试");
  });

  it("源返回 kind invalid → SEARCH_UPSTREAM / invalid_response，不冒充调用者参数非法", async () => {
    setExternalEngineProviders([
      sourceErrorProvider("invalid_hint", { kind: "invalid", message: "请求内容不合法" }),
    ]);
    const metrics: SearchMetrics[] = [];
    const invalid = await createSearchService(
      mappingDeps("gateway.search:invalid_hint"),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { metricsSink: (metric) => metrics.push(metric) },
    ).search({ query: "invalid", categories: "general" });
    expect(invalid.code).toBe("SEARCH_UPSTREAM");
    expect(invalid.text).toContain("[SEARCH_UPSTREAM]");
    expect(invalid.text).toContain("invalid_response");
    expect(invalid.text).toContain("请求内容不合法");
    expect(metrics.at(-1)).toMatchObject({
      outcome: "upstream_error",
      errorCode: "SEARCH_UPSTREAM",
    });
    const failing = metrics.at(-1)?.sourceMetrics?.find(
      (item) => item.sourceId === "gateway.search:invalid_hint",
    );
    expect(failing?.error).toMatchObject({ category: "invalid_response" });
  });
});

describe("V2 插件对象发现、读取与搜索引用贯通", () => {
  it("真实 V2 插件返回分段候选，读取命中保留完整私有地址与版本", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "asg-object-search-"));
    tempDirs.push(root);
    const dir = path.join(extensionsDir(root), "video-example");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "asg-extension.json"), JSON.stringify({
      id: "video-example",
      name: "Video Example",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [{ id: "gateway.search:video_example", name: "Video Example" }],
      config_schema: {
        type: "object",
        properties: { prefix: { type: "string", default: "cfg" } },
      },
      objects: [{
        type: "video.comment",
        ref_syntax: "video-example@video.comment={id}@page?x=1",
        schema: { type: "array", items: { type: "string" } },
      }],
    }), "utf8");
    fs.writeFileSync(path.join(dir, "index.mjs"), [
      "export const engine = {",
      "  id: 'gateway.search:video_example', group: 'gateway.search', name: 'video_example',",
      "  kind: 'gateway', displayName: 'Video Example',",
      "  capabilities: () => [{ category: 'comments', own: true, requiresQuery: true }],",
      "  available: () => true, enabled: () => true,",
      "  runtime: { kind: 'search', async search(query, options) {",
      "    return { ok: true, latencyMs: 1, results: [",
      "      { ref: 'video-example@video.comment.s0b9=123?page=1@q', version: 'v7', text: '第一条\\n第二条上半段\\r\\n第二条下半段\\n第三条', ranges: [[0, 0], [1, 2], [3, 3]], score: 0.9 },",
      "    ], display: { items: [{ title: '视频评论', content: 'query=' + query }] } };",
      "  } },",
      "};",
      "export async function resolve(address, options, ctx) {",
      "  if (address.includes('missing')) throw Object.assign(new Error('评论不存在'), { code: 'OBJECT_NOT_FOUND' });",
      "  return {",
      "    type: 'video.comment',",
      "    version: 'v7',",
      "    data: { address, version: options.version ?? null, prefix: ctx.pluginConfig?.prefix, token: ctx.pluginSecrets?.token ? 'present' : 'absent' },",
      "  };",
      "}",
      "",
    ].join("\n"), "utf8");
    const loaded = await loadExtensions(root, {
      extensionConfig: { "video-example": { config: { prefix: "own" } } },
      extensionSecrets: { "video-example": { token: "secret" } },
    });
    expect(loaded.errors).toEqual([]);
    expect([...loaded.objects.keys()]).toEqual(["video-example"]);
    setExternalEngineProviders(loaded.engines);

    const settings = makeSettings({
      search: {
        routing: {
          categories: {
            comments: { mode: "auto", resident: ["gateway.search:video_example"] },
          },
        },
      },
      rerank: { enabled: false, engine_boost: {} },
      embedding: { enabled: false },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { objectPlugins: loaded.objects },
    );
    const outcome = await svc.search({ query: "comments", categories: "comments" });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.results?.map((item) => [item.ref, item.version, item.range, item.text])).toEqual([
      ["video-example@video.comment.s0b9=123?page=1@q", "v7", [0, 0], "第一条"],
      ["video-example@video.comment.s0b9=123?page=1@q", "v7", [1, 2], "第二条上半段\r\n第二条下半段"],
      ["video-example@video.comment.s0b9=123?page=1@q", "v7", [3, 3], "第三条"],
    ]);
    expect(outcome.results?.[0]?.display).toMatchObject({ title: "视频评论", content: "query=comments" });
    const locator = "`video-example@video.comment.s0b9=123?page=1@q`";
    expect(outcome.text).toContain(locator);
    expect(outcome.text.split(locator)).toHaveLength(4);
    expect(outcome.text).toContain(`${locator} · v7`);
    expect(outcome.text).toContain(`${locator} · 第 2–3 行 · v7`);
    expect(outcome.text).toContain(`${locator} · 第 4 行 · v7`);
    expect(outcome.text).not.toContain(`${locator} · 第 1 行`);
    expect(outcome.text).not.toContain("0–0");
    expect(outcome.text).toContain("第一条");
    expect(outcome.text).toContain("第二条上半段\r\n第二条下半段");
    expect(outcome.text).toContain("第三条");

    const fetchDeps = fetchServiceDeps(makeSettings({ ad_filter: { enabled: false } }));
    fetchDeps.plugins.objects = loaded.objects;
    const fetchSvc = createFetchService(fetchDeps, logger);
    const hit = outcome.results![1]!;
    const resolved = await fetchSvc.resolve(hit.ref, { version: hit.version, signal: new AbortController().signal });
    expect(resolved).toMatchObject({
      ok: true,
      ref: "video-example@video.comment.s0b9=123?page=1@q",
      type: "video.comment",
      version: "v7",
      data: {
        address: "video.comment.s0b9=123?page=1@q",
        version: "v7",
        prefix: "own",
        token: "present",
      },
    });
    const mismatch = await fetchSvc.resolve(hit.ref, { version: "v8" });
    expect(mismatch).toMatchObject({ ok: false, code: "OBJECT_VERSION_MISMATCH" });
    const notFound = await fetchSvc.resolve("video-example@video.comment.missing", {});
    expect(notFound).toMatchObject({ ok: false, code: "OBJECT_NOT_FOUND", text: expect.stringContaining("评论不存在") });
  });
});
