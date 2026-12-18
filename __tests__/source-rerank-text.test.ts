/**
 * 文本搜索源黑盒重排测试：
 * 相同候选分别经内置 EngineProvider / 真实 V2 搜索插件、单源 / 多源 / 混合、
 * 只一源成功，通过正式搜索服务与渲染文本验证排序变化、过滤与数量。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchMetrics, SearchOutcome } from "../src/search/service.js";
import type { SearxngResult } from "../src/search/searxng.js";
import {
  createSourceRerankFixture,
  parseRenderedResults,
  renderedResultHeader,
  type RenderedResultHeader,
  type RenderedSearchResult,
  type RerankSourceSpec,
  type SourceRerankFixtureOptions,
} from "./helpers/source-rerank.js";
import { resetExternalEngineProvidersForTests } from "../src/engines/registry.js";

/** 源 A 的标准候选：含可重排项、屏蔽域名、跨参数重复、非法协议与无标题项；内置/插件经 webSearchResult 后非法协议与无标题项在夹具源边界即被丢弃。 */
const A_RESULTS: SearxngResult[] = [
  {
    url: "https://valid.example/a-low",
    title: "A Low First",
    content: "a low",
    engine: "engine-a",
    score: 0.2,
  },
  {
    url: "https://valid.example/a-mid",
    title: "A Mid Second",
    content: "a mid",
    engine: "engine-mid",
    score: 0.6,
  },
  {
    url: "https://valid.example/a-boost",
    title: "A Boost Third",
    content: "a boost",
    engine: "engine-boost",
    score: 0.4,
  },
  {
    url: "https://ads.example/a-blocked",
    title: "A Blocked Ad",
    content: "ad",
    engine: "engine-a",
    score: 0.95,
  },
  {
    url: "https://valid.example/a-low?utm_source=dup#frag",
    title: "A Low Duplicate",
    content: "dup",
    engine: "engine-a",
    score: 0.99,
  },
  {
    url: "ftp://invalid.example/a",
    title: "A Invalid Scheme",
    content: "bad",
    engine: "engine-a",
    score: 0.99,
  },
  {
    url: "https://valid.example/a-no-title",
    content: "missing title",
    engine: "engine-a",
    score: 0.99,
  },
];

/** 源 B 的标准候选：首条原始分更低，验证跨源名次归一化；含与 A 共享 URL 与屏蔽项。 */
const B_RESULTS: SearxngResult[] = [
  {
    url: "https://valid.example/b-top",
    title: "B Top First",
    content: "b top",
    engine: "engine-winner",
    score: 0.25,
  },
  {
    url: "https://valid.example/a-mid?utm_source=cross#frag",
    title: "A Mid Second",
    content: "a mid",
    engine: "engine-b",
    score: 0.8,
  },
  {
    url: "https://ads.example/b-blocked",
    title: "B Blocked Ad",
    content: "ad",
    engine: "engine-winner",
    score: 0.99,
  },
];

/** 源短名权重对同源候选统一相乘；展示用 engines 字段不参与 boost。 */
const SINGLE_BOOST = { alpha: 3, "engine-boost": 3 };
/** SearXNG 聚合源支持按真实内部引擎名 boost。 */
const SEARXNG_ENGINE_BOOST = { "engine-boost": 3 };
/** 多源跨源 boost 只能使用真实源短名或源 id。 */
const MULTI_BOOST = { bravo: 2 };
const BLOCKED_HOSTS = ["ads.example"];
const SILENT_FAILURE = {
  kind: "api" as const,
  message: "fixture upstream failed",
  status: 500,
};

function sourceSpec(
  via: "builtin" | "plugin" | "searxng",
  name: string,
  results: SearxngResult[],
  overrides: Partial<RerankSourceSpec> = {},
): RerankSourceSpec {
  return {
    name,
    via,
    displayName: `${via === "plugin" ? "Plugin" : "Builtin"} ${name}`,
    results,
    ...overrides,
  };
}

const fixtures: Array<{ dispose(): void }> = [];

async function withFixture<T>(
  options: SourceRerankFixtureOptions,
  run: (fixture: Awaited<ReturnType<typeof createSourceRerankFixture>>) => Promise<T>,
): Promise<T> {
  const fixture = await createSourceRerankFixture(options);
  fixtures.push(fixture);
  try {
    return await run(fixture);
  } finally {
    fixture.dispose();
    const index = fixtures.indexOf(fixture);
    if (index >= 0) fixtures.splice(index, 1);
  }
}

interface SearchSnapshot {
  outcome: SearchOutcome;
  results: RenderedSearchResult[];
  header: RenderedResultHeader | undefined;
  metrics: SearchMetrics | undefined;
  pluginIds: string[];
  sourceIds: Record<string, string>;
  text: string;
}

async function runCase(
  options: Omit<SourceRerankFixtureOptions, "blockedHosts"> & { blockedHosts?: string[] },
  searchOverrides: Parameters<Awaited<ReturnType<typeof createSourceRerankFixture>>["search"]>[0] = {},
): Promise<SearchSnapshot> {
  return await withFixture(
    { blockedHosts: BLOCKED_HOSTS, query: "source rerank text case", ...options },
    async (fixture) => {
      const outcome = await fixture.search(searchOverrides);
      return {
        outcome,
        results: parseRenderedResults(outcome.text),
        header: renderedResultHeader(outcome.text),
        metrics: fixture.lastMetrics(),
        pluginIds: [...fixture.pluginIds],
        sourceIds: { ...fixture.sourceIds },
        text: outcome.text,
      };
    },
  );
}

function resultShape(results: RenderedSearchResult[]) {
  return results.map((item) => ({
    rank: item.rank,
    title: item.title,
    url: item.url,
    engines: item.engines,
    score: item.score,
  }));
}

afterEach(() => {
  for (const fixture of fixtures.splice(0).reverse()) fixture.dispose();
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
});

describe("文本源：内置/插件单源重排、过滤与数量", () => {
  it("内置单源按源内 score 重排，展示 engines 不触发 engine_boost，并过滤屏蔽域名与重复", async () => {
    const snapshot = await runCase({
      sources: [sourceSpec("builtin", "alpha", A_RESULTS)],
      query: "single builtin",
      rerank: { enabled: true, engine_boost: SINGLE_BOOST },
    });

    expect(snapshot.outcome.ok).toBe(true);
    expect(snapshot.pluginIds).toEqual([]);
    // 单源内所有候选共享同一真实源短名权重；自报的 engine-boost 只是展示字段，不能把低分项抬前。
    expect(snapshot.results.map((item) => item.title)).toEqual([
      "A Mid Second",
      "A Boost Third",
      "A Low First",
    ]);
    // engine_boost 只参与排序权重，渲染保留源内原始 score。
    expect(snapshot.results.map((item) => item.score)).toEqual([0.6, 0.4, 0.2]);
    expect(snapshot.header).toMatchObject({ count: 3, skipped: 1 });
    expect(snapshot.text).toContain("(已过滤 1 条)");
    expect(snapshot.text).not.toContain("A Blocked Ad");
    expect(snapshot.text).not.toContain("A Low Duplicate");
    expect(snapshot.text).not.toContain("A Invalid Scheme");
    expect(snapshot.text).not.toContain("missing title");

    const metric = snapshot.metrics?.sourceMetrics?.find(
      (item) => item.sourceId === "gateway.search:alpha",
    );
    // webSearchResult 在源边界丢弃非法协议与无标题项，7 条只剩 5 条进入清洗。
    expect(metric).toMatchObject({
      called: true,
      status: "success",
      rawCount: 5,
      cleanedCount: 3,
    });
    expect(snapshot.metrics?.finalCount).toBe(3);
    expect(snapshot.metrics?.resultSources).toEqual(["gateway.search:alpha"]);
  });

  it("SearXNG 单源按真实内部引擎名 boost 重排，网络线格式仍由适配器经 webSearchResult 归一", async () => {
    const snapshot = await runCase({
      sources: [sourceSpec("searxng", "searxng", A_RESULTS)],
      query: "single searxng boost",
      rerank: { enabled: true, engine_boost: SEARXNG_ENGINE_BOOST },
    });

    expect(snapshot.outcome.ok).toBe(true);
    // SearXNG 内部引擎名是真实来源，engine-boost=3 可把 0.4×3 抬到首位。
    expect(snapshot.results.map((item) => item.title)).toEqual([
      "A Boost Third",
      "A Mid Second",
      "A Low First",
    ]);
    expect(snapshot.results.map((item) => item.score)).toEqual([0.4, 0.6, 0.2]);
    expect(snapshot.header).toMatchObject({ count: 3, skipped: 1 });
    expect(snapshot.text).not.toContain("A Blocked Ad");
    expect(snapshot.text).not.toContain("A Low Duplicate");
    expect(snapshot.text).not.toContain("A Invalid Scheme");
    expect(snapshot.text).not.toContain("missing title");
    const metric = snapshot.metrics?.sourceMetrics?.find((item) => item.sourceId === "searxng");
    expect(metric).toMatchObject({
      called: true,
      status: "success",
      rawCount: 5,
      cleanedCount: 3,
    });
    expect(snapshot.metrics?.resultSources).toEqual(["searxng"]);
  });

  it("插件单源经真实 V2 插件加载，使用相同候选得到与内置单源一致的结果", async () => {
    const options = {
      query: "single parity",
      rerank: { enabled: true, engine_boost: SINGLE_BOOST },
    } as const;
    const builtin = await runCase({
      ...options,
      sources: [sourceSpec("builtin", "alpha", A_RESULTS)],
    });
    const plugin = await runCase({
      ...options,
      sources: [sourceSpec("plugin", "alpha", A_RESULTS)],
    });

    expect(builtin.outcome.ok).toBe(true);
    expect(plugin.outcome.ok).toBe(true);
    expect(plugin.pluginIds).toHaveLength(1);
    expect(plugin.sourceIds).toEqual({ alpha: "gateway.search:alpha" });
    expect(resultShape(plugin.results)).toEqual(resultShape(builtin.results));
    expect(plugin.results.map((item) => item.title)).toEqual([
      "A Mid Second",
      "A Boost Third",
      "A Low First",
    ]);
    expect(plugin.header).toMatchObject({ count: 3, skipped: 1 });
    expect(plugin.metrics?.finalCount).toBe(3);
    expect(
      plugin.metrics?.sourceMetrics?.find((item) => item.sourceId === "gateway.search:alpha"),
    ).toMatchObject({ called: true, status: "success", rawCount: 5, cleanedCount: 3 });
  });

  it("插件自报 engines 仅用于展示，不能伪造真实源身份触发 engine_boost", async () => {
    const fakeHits: SearxngResult[] = [
      {
        url: "https://fake.example/low",
        title: "Fake Low",
        content: "low",
        engine: "bravo",
        score: 0.1,
      },
      {
        url: "https://fake.example/high",
        title: "Fake High",
        content: "high",
        engine: "alpha",
        score: 0.9,
      },
    ];
    const snapshot = await runCase({
      sources: [sourceSpec("plugin", "alpha", fakeHits)],
      query: "plugin fake source boost",
      rerank: { enabled: true, engine_boost: { bravo: 100 } },
    });

    expect(snapshot.outcome.ok).toBe(true);
    expect(snapshot.results.map((item) => item.title)).toEqual(["Fake High", "Fake Low"]);
    expect(snapshot.results.map((item) => item.engines)).toEqual([["alpha"], ["bravo"]]);
  });

  it("关闭重排保持源返回顺序，开启后按源内 score 重排且展示 engines 不改变次序", async () => {
    const disabled = await runCase({
      sources: [sourceSpec("builtin", "alpha", A_RESULTS)],
      query: "rerank toggle",
      rerank: { enabled: false, engine_boost: SINGLE_BOOST },
    });
    const enabled = await runCase({
      sources: [sourceSpec("builtin", "alpha", A_RESULTS)],
      query: "rerank toggle",
      rerank: { enabled: true, engine_boost: SINGLE_BOOST },
    });

    expect(disabled.outcome.ok).toBe(true);
    expect(disabled.results.map((item) => item.title)).toEqual([
      "A Low First",
      "A Mid Second",
      "A Boost Third",
    ]);
    expect(enabled.results.map((item) => item.title)).toEqual([
      "A Mid Second",
      "A Boost Third",
      "A Low First",
    ]);
    expect(enabled.results.map((item) => item.title)).not.toEqual(
      disabled.results.map((item) => item.title),
    );
  });

  it("numResults 在重排与过滤后截断，并保留可用候选总数说明", async () => {
    const snapshot = await runCase(
      {
        sources: [sourceSpec("builtin", "alpha", A_RESULTS)],
        query: "single limit",
        rerank: { enabled: true, engine_boost: SINGLE_BOOST },
        numResults: 2,
      },
      { numResults: 2 },
    );

    expect(snapshot.outcome.ok).toBe(true);
    expect(snapshot.results.map((item) => item.title)).toEqual(["A Mid Second", "A Boost Third"]);
    expect(snapshot.results).toHaveLength(2);
    expect(snapshot.header).toMatchObject({ count: 2, skipped: 1 });
    expect(snapshot.text).toContain("(已过滤 1 条)");
    expect(snapshot.text).toContain("已显示 2/3 条");
    expect(snapshot.metrics?.finalCount).toBe(2);
    expect(
      snapshot.metrics?.sourceMetrics?.find((item) => item.sourceId === "gateway.search:alpha")
        ?.cleanedCount,
    ).toBe(3);
  });
});

describe("文本源：多源/混合融合、去重与数量", () => {
  const variants: Array<{
    label: string;
    viaA: "builtin" | "plugin";
    viaB: "builtin" | "plugin";
  }> = [
    { label: "多源（均内置）", viaA: "builtin", viaB: "builtin" },
    { label: "多源（均插件）", viaA: "plugin", viaB: "plugin" },
    { label: "混合（内置 A + 插件 B）", viaA: "builtin", viaB: "plugin" },
    { label: "混合（插件 A + 内置 B）", viaA: "plugin", viaB: "builtin" },
  ];

  for (const variant of variants) {
    it(`${variant.label}：名次归一化 + 跨源去重 + engine_boost 重排`, async () => {
      const snapshot = await runCase({
        sources: [
          sourceSpec(variant.viaA, "alpha", A_RESULTS),
          sourceSpec(variant.viaB, "bravo", B_RESULTS),
        ],
        query: `multi fusion ${variant.label}`,
        rerank: { enabled: true, engine_boost: MULTI_BOOST },
      });

      expect(snapshot.outcome.ok).toBe(true);
      expect(snapshot.pluginIds).toHaveLength(
        Number(variant.viaA === "plugin") + Number(variant.viaB === "plugin"),
      );
      // 跨源 boost 使用真实源短名 bravo：共享候选也获得其融合贡献来源的权重。
      expect(snapshot.results.map((item) => item.title)).toEqual([
        "B Top First",
        "A Mid Second",
        "A Low First",
        "A Boost Third",
      ]);
      // 多源时先做源内名次归一化，渲染显示归一化后的 score；engine_boost 只影响排序。
      expect(snapshot.results.map((item) => item.score)).toEqual([1, 0.67, 1, 0.33]);

      // 共享 URL（含 utm/fragment 变体）只出现一次，且 engines 取并集。
      const shared = snapshot.results.filter((item) => item.title === "A Mid Second");
      expect(shared).toHaveLength(1);
      expect(shared[0]!.engines).toEqual(expect.arrayContaining(["engine-mid", "engine-b"]));
      expect(snapshot.header).toMatchObject({ count: 4, skipped: 2 });
      expect(snapshot.text).not.toContain("A Blocked Ad");
      expect(snapshot.text).not.toContain("B Blocked Ad");
      expect(snapshot.text).not.toContain("A Low Duplicate");
      expect(snapshot.text).not.toContain("A Invalid Scheme");
      expect(snapshot.text).toContain("(已过滤 2 条)");

      const alphaId = "gateway.search:alpha";
      const bravoId = "gateway.search:bravo";
      const alphaMetric = snapshot.metrics?.sourceMetrics?.find((item) => item.sourceId === alphaId);
      const bravoMetric = snapshot.metrics?.sourceMetrics?.find((item) => item.sourceId === bravoId);
      expect(alphaMetric).toMatchObject({
        called: true,
        status: "success",
        rawCount: 5,
        cleanedCount: 3,
        independentContribution: 2,
        sharedCandidates: 1,
      });
      expect(bravoMetric).toMatchObject({
        called: true,
        status: "success",
        rawCount: 3,
        cleanedCount: 2,
        independentContribution: 1,
        sharedCandidates: 1,
      });
      expect(snapshot.metrics?.finalCount).toBe(4);
      expect(snapshot.metrics?.resultSources).toEqual([alphaId, bravoId]);
    });
  }

  it("关闭重排仍按名次归一化融合分稳定排序，但不应用已设置的 engine_boost", async () => {
    const snapshot = await runCase({
      sources: [
        sourceSpec("builtin", "alpha", A_RESULTS),
        sourceSpec("builtin", "bravo", B_RESULTS),
      ],
      query: "multi disabled boost",
      rerank: { enabled: false, engine_boost: MULTI_BOOST },
    });

    expect(snapshot.outcome.ok).toBe(true);
    // 两名第一（A Low 与 B Top）融合分同为 1，按计划顺序 alpha 在前；若应用 bravo boost，B Top 会被抬高到最前。
    expect(snapshot.results.map((item) => item.title)).toEqual([
      "A Low First",
      "B Top First",
      "A Mid Second",
      "A Boost Third",
    ]);
    expect(snapshot.results.map((item) => item.score)).toEqual([1, 1, 0.67, 0.33]);
    expect(snapshot.header).toMatchObject({ count: 4, skipped: 2 });
    expect(snapshot.metrics?.finalCount).toBe(4);
  });

  it("多源融合后 numResults 截断，计数基于去重/过滤后的候选", async () => {
    const snapshot = await runCase({
      sources: [
        sourceSpec("builtin", "alpha", A_RESULTS),
        sourceSpec("plugin", "bravo", B_RESULTS),
      ],
      query: "multi limit",
      rerank: { enabled: true, engine_boost: MULTI_BOOST },
      numResults: 3,
    });

    expect(snapshot.outcome.ok).toBe(true);
    expect(snapshot.results.map((item) => item.title)).toEqual([
      "B Top First",
      "A Mid Second",
      "A Low First",
    ]);
    expect(snapshot.results).toHaveLength(3);
    expect(snapshot.header).toMatchObject({ count: 3, skipped: 2 });
    expect(snapshot.text).toContain("(已过滤 2 条)");
    expect(snapshot.text).toContain("已显示 3/4 条");
    expect(snapshot.metrics?.finalCount).toBe(3);
  });
});

describe("文本源：只一源成功时与对应单源结果一致", () => {
  const singleExpectedTitles = ["A Mid Second", "A Boost Third", "A Low First"];

  const cases: Array<{
    label: string;
    viaA: "builtin" | "plugin";
    other: "builtin" | "plugin";
    otherOutcome: "failure" | "empty";
  }> = [
    {
      label: "插件 A 成功，内置 B 失败",
      viaA: "plugin",
      other: "builtin",
      otherOutcome: "failure",
    },
    {
      label: "内置 A 成功，插件 B 失败",
      viaA: "builtin",
      other: "plugin",
      otherOutcome: "failure",
    },
    {
      label: "内置 A 成功，插件 B 空结果",
      viaA: "builtin",
      other: "plugin",
      otherOutcome: "empty",
    },
    {
      label: "插件 A 成功，内置 B 空结果",
      viaA: "plugin",
      other: "builtin",
      otherOutcome: "empty",
    },
  ];

  function otherSourceSpec(item: (typeof cases)[number]): RerankSourceSpec {
    return item.otherOutcome === "empty"
      ? sourceSpec(item.other, "bravo", [])
      : sourceSpec(item.other, "bravo", [], { failure: SILENT_FAILURE });
  }

  function expectCombinedMetrics(
    combined: SearchSnapshot,
    otherOutcome: "failure" | "empty",
  ): void {
    expect(combined.metrics?.finalCount).toBe(3);
    const alphaMetric = combined.metrics?.sourceMetrics?.find(
      (metric) => metric.sourceId === "gateway.search:alpha",
    );
    const otherMetric = combined.metrics?.sourceMetrics?.find(
      (metric) => metric.sourceId === "gateway.search:bravo",
    );
    expect(alphaMetric).toMatchObject({
      called: true,
      status: "success",
      rawCount: 5,
      cleanedCount: 3,
    });
    if (otherOutcome === "empty") {
      expect(otherMetric).toMatchObject({
        called: true,
        status: "empty",
        rawCount: 0,
        cleanedCount: 0,
      });
      expect(combined.text).not.toContain("搜索失败");
      return;
    }
    expect(otherMetric).toMatchObject({ called: true, status: "failed", rawCount: 0 });
    expect(combined.text).toContain("搜索失败");
    expect(combined.text).toContain("以下结果不含");
  }

  for (const item of cases) {
    it(`${item.label}：结果与单源 A 一致，且其他源状态可解释`, async () => {
      const query = `only one success ${item.label}`;
      const single = await runCase({
        sources: [sourceSpec(item.viaA, "alpha", A_RESULTS)],
        query,
        rerank: { enabled: true, engine_boost: SINGLE_BOOST },
      });
      const combined = await runCase({
        sources: [sourceSpec(item.viaA, "alpha", A_RESULTS), otherSourceSpec(item)],
        query,
        rerank: { enabled: true, engine_boost: SINGLE_BOOST },
      });

      expect(single.outcome.ok).toBe(true);
      expect(combined.outcome.ok).toBe(true);
      expect(single.results.map((found) => found.title)).toEqual(singleExpectedTitles);
      expect(combined.results.map((found) => found.title)).toEqual(singleExpectedTitles);
      expect(resultShape(combined.results)).toEqual(resultShape(single.results));
      expect(combined.header).toMatchObject({ count: 3, skipped: 1 });
      expectCombinedMetrics(combined, item.otherOutcome);
    });
  }
});
