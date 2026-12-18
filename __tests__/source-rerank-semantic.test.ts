import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
import type { EmbedKind, EmbedResult } from "../src/search/embedding/types.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import type { SearchMetrics, SearchOutcome, SearchParams } from "../src/search/service.js";
import type { SearxngResult } from "../src/search/searxng.js";
import type { Settings } from "../src/settings/index.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";
import { configureWeb, makeSecrets, makeSettings, type DeepPartial } from "./helpers/settings.js";
import {
  createSourceRerankFixture,
  parseRenderedResults,
  type RerankSourceSpec,
  type RenderedSearchResult,
  type SourceRerankFixture,
  type SourceRerankFixtureOptions,
} from "./helpers/source-rerank.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const openFilter: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

const QUERY = "quantum computing advances";
const PLUGIN_SOURCE = "omega";
const BUILTIN_SOURCE = "alpha";

interface FixtureDoc {
  url: string;
  title: string;
  content: string;
}

/**
 * 固定当次候选。候选 text 由 webSearchResult 生成「标题 + 空格 + 内容」单行文本；
 * FakeEmbeddingProvider(64) 按字符位置派生归一化向量：
 * 与 QUERY 的余弦分 high(0.7706) > mid(0.6386) > low(0.6040)；
 * duplicate 与 high 文本相同（余弦 1.0）；low 与 high 的文档相似度较低（0.8684），
 * 用于观察语义重排与 MMR 去冗余。
 */
const high: FixtureDoc = {
  url: "https://quantum.example/advances",
  title: "Quantum Computing Advances",
  content: "quantum computing advances in hardware and algorithms",
};

const mid: FixtureDoc = {
  url: "https://algorithms.example/notes",
  title: "Quantum Algorithm Notes",
  content: "quantum computing research and algorithms",
};

const low: FixtureDoc = {
  url: "https://garden.example/roses",
  title: "Garden Flower Catalog",
  content: "roses tulips and seasonal gardening tips",
};

const duplicate: FixtureDoc = {
  url: "https://mirror.example/quantum-2",
  title: "Quantum Computing Advances",
  content: "quantum computing advances in hardware and algorithms",
};

interface ScoredDoc {
  doc: FixtureDoc;
  score: number;
}

function candidates(engine: string, docs: readonly ScoredDoc[]): SearxngResult[] {
  return docs.map(({ doc, score }) => ({ ...doc, engine, score }));
}

function sourceSpec(
  name: string,
  via: "builtin" | "plugin" | "searxng",
  results: SearxngResult[],
  overrides: Partial<RerankSourceSpec> = {},
): RerankSourceSpec {
  return {
    name,
    via,
    displayName: `Fixture ${via} ${name}`,
    results,
    ...overrides,
  };
}

const fixtures: SourceRerankFixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0).reverse()) fixture.dispose();
  vi.useRealTimers();
});

async function makeFixture(
  sources: RerankSourceSpec[],
  options: Partial<SourceRerankFixtureOptions> = {},
): Promise<SourceRerankFixture> {
  const fixture = await createSourceRerankFixture({
    sources,
    query: QUERY,
    numResults: 10,
    ...options,
  });
  fixtures.push(fixture);
  return fixture;
}

interface Snapshot {
  outcome: SearchOutcome;
  text: string;
  results: RenderedSearchResult[];
  urls: Array<string | undefined>;
  metrics: SearchMetrics | undefined;
}

function snap(outcome: SearchOutcome, metrics: SearchMetrics | undefined): Snapshot {
  const results = parseRenderedResults(outcome.text);
  return {
    outcome,
    text: outcome.text,
    results,
    urls: results.map((item) => item.url),
    metrics,
  };
}

interface SemanticOptions {
  provider: EmbeddingProvider;
  rerank?: DeepPartial<Settings["rerank"]>;
}

interface MutableSearchSources {
  sources?: Record<string, { type: "searxng"; url: string; timeout_ms: number }>;
}

function registerSemanticWeb(settings: Settings): void {
  const search = settings.search as unknown as MutableSearchSources;
  search.sources ??= {};
  search.sources.searxng = {
    type: "searxng",
    url: "http://searxng.test",
    timeout_ms: 5000,
  };
  configureWeb(settings, "fallback");
}

function semanticSettings(
  fixture: SourceRerankFixture,
  rerank?: DeepPartial<Settings["rerank"]>,
): Settings {
  const ids = Object.values(fixture.sourceIds);
  const hasSearxng = ids.includes("searxng");
  const settings = makeSettings({
    rerank: {
      enabled: true,
      engine_boost: {},
      ...(rerank ?? {}),
    },
    search: {
      max_concurrent: 4,
      source_max_concurrent: 8,
      request_timeout_ms: 1000,
      routing: {
        default_role: "rotating",
        categories: {
          general: {
            mode: "auto",
            rotating: ids,
            order: ids,
            exclude: [],
            fanout: Math.max(1, Math.min(8, ids.length)),
          },
        },
      },
    },
    ad_filter: { enabled: false, level: "off" },
  });
  if (hasSearxng) registerSemanticWeb(settings);
  return settings;
}

/**
 * 共享夹具负责安装源（内置 / 真实 V2 插件 / SearXNG 网络夹具）与路由；
 * 语义关闭时直接用其正式服务，开启时在同一源集合上注入现有向量夹具。
 */
async function searchOff(
  fixture: SourceRerankFixture,
  params: Partial<SearchParams> = {},
): Promise<Snapshot> {
  const outcome = await fixture.search(params);
  return snap(outcome, fixture.lastMetrics());
}

function createSemanticService(
  fixture: SourceRerankFixture,
  semantic: SemanticOptions,
  metrics: SearchMetrics[],
) {
  return createRuntimeSearchService(
    semanticSettings(fixture, semantic.rerank),
    makeSecrets(),
    silentLogger,
    {
      domainFilter: openFilter,
      embeddingProvider: semantic.provider,
      metricsSink: (metric) => metrics.push(metric),
    },
  );
}

async function searchOn(
  fixture: SourceRerankFixture,
  semantic: SemanticOptions,
  params: Partial<SearchParams> = {},
): Promise<Snapshot> {
  const metrics: SearchMetrics[] = [];
  const service = createSemanticService(fixture, semantic, metrics);
  const outcome = await service.search({
    query: QUERY,
    categories: "general",
    numResults: 10,
    ...params,
  });
  return snap(outcome, metrics.at(-1));
}

function semanticFixture(): { provider: FakeEmbeddingProvider } {
  return { provider: new FakeEmbeddingProvider(64) };
}

interface EmbedCall {
  texts: string[];
  kind: EmbedKind;
  signal: AbortSignal | undefined;
}

/**
 * query 向量立即成功、passage 向量永久悬挂的向量接口：
 * 记录每次调用及收到的 AbortSignal，并用 passageStarted 表示当次候选已进入语义重排。
 */
function hangingPassageEmbedding() {
  const base = new FakeEmbeddingProvider(64);
  const calls: EmbedCall[] = [];
  let markStarted!: () => void;
  const passageStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const provider: EmbeddingProvider = {
    name: "hanging-passage",
    model: "hanging-passage-model",
    dim: () => base.dim(),
    probe: () => base.probe(),
    embed(texts, kind, signal) {
      calls.push({ texts: [...texts], kind, signal });
      if (kind === "passage") {
        markStarted();
        return new Promise<EmbedResult>(() => {});
      }
      return base.embed(texts, kind);
    },
  };
  return { provider, calls, passageStarted };
}

function fusedFixture(): Promise<SourceRerankFixture> {
  return makeFixture(
    [
      sourceSpec(
        BUILTIN_SOURCE,
        "builtin",
        candidates(BUILTIN_SOURCE, [
          { doc: low, score: 0.9 },
          { doc: high, score: 0.2 },
        ]),
      ),
      sourceSpec("bravo", "builtin", candidates("bravo", [{ doc: mid, score: 0.8 }])),
    ],
    { fanout: 2 },
  );
}

function diversity(enabled: boolean): DeepPartial<Settings["rerank"]> {
  return {
    enabled: true,
    engine_boost: {},
    diversity: { enabled, mmr_lambda: 0.3, max_per_domain: 10 },
  };
}

function expectSearxngOff(off: Snapshot): void {
  expect(off.outcome.ok).toBe(true);
  expect(off.urls).toEqual([low.url, mid.url, high.url]);
  expect(off.metrics?.routePlan).toBeDefined();
  expect(off.metrics?.semanticStatus).toBe("disabled");
  expect(off.metrics?.semantic).toBeNull();
  expect(off.metrics?.resultSources).toEqual(["searxng"]);
}

function expectSearxngOn(on: Snapshot, off: Snapshot): void {
  expect(on.outcome.ok).toBe(true);
  expect(on.urls).toEqual([high.url, mid.url, low.url]);
  expect(on.text).not.toBe(off.text);
  expect(on.metrics?.semanticStatus).toBe("ok");
  expect(on.metrics?.semantic).toMatchObject({ queryVecDim: 64, upstreamCount: 3 });
  expect(on.metrics?.resultSources).toEqual(["searxng"]);
}

function expectFusedOff(off: Snapshot): void {
  expect(off.outcome.ok).toBe(true);
  expect(off.urls).toHaveLength(3);
  expect(off.urls.at(-1)).toBe(high.url);
  expect(new Set(off.urls.slice(0, 2))).toEqual(new Set([low.url, mid.url]));
  expect(off.metrics?.routePlan?.mode).toBe("auto");
  expect(off.metrics?.semanticStatus).toBe("disabled");
}

function expectFusedOn(on: Snapshot): void {
  expect(on.outcome.ok).toBe(true);
  expect(on.urls).toEqual([high.url, mid.url, low.url]);
  expect(on.metrics?.semanticStatus).toBe("ok");
  expect(on.metrics?.resultSources).toEqual([
    "gateway.search:alpha",
    "gateway.search:bravo",
  ]);
  expect(
    on.metrics?.sourceMetrics?.filter(
      (metric) => metric.called && metric.status === "success",
    ),
  ).toHaveLength(2);
}

function expectPluginMixedOff(off: Snapshot): void {
  expect(off.outcome.ok).toBe(true);
  expect(off.urls).toHaveLength(3);
  expect(off.urls.at(-1)).toBe(high.url);
  expect(new Set(off.urls.slice(0, 2))).toEqual(new Set([mid.url, low.url]));
  expect(off.metrics?.semanticStatus).toBe("disabled");
  expect(
    off.metrics?.sourceMetrics?.find(
      (metric) => metric.sourceId === `gateway.search:${PLUGIN_SOURCE}`,
    )?.called,
  ).toBe(true);
}

function expectPluginMixedOn(on: Snapshot): void {
  expect(on.outcome.ok).toBe(true);
  expect(on.urls).toEqual([high.url, mid.url, low.url]);
  expect(on.metrics?.semanticStatus).toBe("ok");
  expect(on.metrics?.resultSources).toEqual([
    "gateway.search:alpha",
    "gateway.search:omega",
  ]);
  expect(
    on.metrics?.sourceMetrics?.find(
      (metric) => metric.sourceId === `gateway.search:${PLUGIN_SOURCE}`,
    ),
  ).toMatchObject({ called: true, status: "success" });
}

function expectHangingPassageStarted(calls: EmbedCall[]): void {
  expect(calls.map((call) => call.kind)).toEqual(["query", "passage"]);
  expect(calls[1]?.texts).toHaveLength(3);
  expect(calls[1]?.signal?.aborted).toBe(false);
}

function expectHangingPassageAborted(calls: EmbedCall[]): void {
  expect(calls).toHaveLength(2);
  expect(calls[1]?.signal?.aborted).toBe(true);
}

function expectBudgetExhaustedResult(
  result: Snapshot,
  off: Snapshot,
  calls: EmbedCall[],
): void {
  expect(result.outcome.ok).toBe(true);
  expect(result.urls).toEqual(off.urls);
  expect(result.text).toContain("请求预算已耗尽，结果可能不完整。");
  expect(result.metrics).toMatchObject({
    outcome: "success",
    semanticStatus: "failed",
    degraded: true,
    incomplete: true,
    finalCount: off.urls.length,
    resultSources: off.metrics?.resultSources,
  });
  expect(result.metrics?.semantic).toBeNull();
  expectHangingPassageAborted(calls);
  expect(vi.getTimerCount()).toBe(0);
}

describe("统一源抽象下的语义重排：单源 / 多源 / 插件混合", () => {
  it("单源（SearXNG 网络夹具）：关闭语义层保持源顺序，开启后按查询相似度重排", async () => {
    const fixture = await makeFixture([
      sourceSpec(
        "web",
        "searxng",
        candidates("mock", [
          { doc: low, score: 0.9 },
          { doc: mid, score: 0.7 },
          { doc: high, score: 0.3 },
        ]),
      ),
    ]);

    const off = await searchOff(fixture);
    expectSearxngOff(off);

    const on = await searchOn(fixture, semanticFixture());
    expectSearxngOn(on, off);
    expect(fixture.networkCalls.some((call) => call.url.includes("searxng.test"))).toBe(true);
  });

  it("单源：开启 MMR 后 3 条内用低冗余候选替换近重复高分候选", async () => {
    const fixture = await makeFixture([
      sourceSpec(
        "web",
        "searxng",
        candidates("mock", [
          { doc: high, score: 0.9 },
          { doc: duplicate, score: 0.8 },
          { doc: low, score: 0.1 },
        ]),
      ),
    ]);

    const off = await searchOn(fixture, {
      ...semanticFixture(),
      rerank: diversity(false),
    });
    expect(off.outcome.ok).toBe(true);
    expect(off.urls).toEqual([high.url, duplicate.url, low.url]);

    const on = await searchOn(fixture, {
      ...semanticFixture(),
      rerank: diversity(true),
    });
    expect(on.outcome.ok).toBe(true);
    // duplicate 与 high 文本相同（余弦 1.0），MMR 在近重复与低相似候选之间选择后者。
    expect(on.urls).toEqual([high.url, low.url, duplicate.url]);
  });

  it("多源：两个独立内置源融合后按统一语义顺序重排，保留两个来源并关闭对照", async () => {
    const fixture = await makeFixture(
      [
        sourceSpec(
          BUILTIN_SOURCE,
          "builtin",
          candidates(BUILTIN_SOURCE, [
            { doc: low, score: 0.9 },
            { doc: high, score: 0.2 },
          ]),
        ),
        sourceSpec(
          "bravo",
          "builtin",
          candidates("bravo", [{ doc: mid, score: 0.8 }]),
        ),
      ],
      { fanout: 2 },
    );

    const off = await searchOff(fixture);
    // 多源融合按各源名次归一化：alpha 第二条 high 归一化分最低，排在最后。
    expectFusedOff(off);

    const on = await searchOn(fixture, semanticFixture());
    expectFusedOn(on);
  });

  it("多源：MMR 跨源候选统一去冗余，近重复结果让位给低相似候选", async () => {
    const fixture = await makeFixture(
      [
        sourceSpec(
          BUILTIN_SOURCE,
          "builtin",
          candidates(BUILTIN_SOURCE, [
            { doc: high, score: 0.9 },
            { doc: duplicate, score: 0.8 },
          ]),
        ),
        sourceSpec(
          "bravo",
          "builtin",
          candidates("bravo", [{ doc: low, score: 0.6 }]),
        ),
      ],
      { fanout: 2 },
    );

    const off = await searchOn(fixture, {
      ...semanticFixture(),
      rerank: diversity(false),
    });
    expect(off.outcome.ok).toBe(true);
    expect(off.urls).toEqual([high.url, duplicate.url, low.url]);

    const on = await searchOn(fixture, {
      ...semanticFixture(),
      rerank: diversity(true),
    });
    expect(on.outcome.ok).toBe(true);
    expect(on.urls).toEqual([high.url, low.url, duplicate.url]);
  });

  it("插件混合：真实 V2 搜索插件与内置源同批执行后按语义重排，插件高相关结果置顶", async () => {
    const fixture = await makeFixture(
      [
        sourceSpec(
          BUILTIN_SOURCE,
          "builtin",
          candidates(BUILTIN_SOURCE, [{ doc: mid, score: 0.8 }]),
        ),
        sourceSpec(
          PLUGIN_SOURCE,
          "plugin",
          candidates(PLUGIN_SOURCE, [
            { doc: low, score: 0.9 },
            { doc: high, score: 0.2 },
          ]),
        ),
      ],
      { fanout: 2 },
    );
    expect(fixture.pluginIds).toHaveLength(1);

    const off = await searchOff(fixture);
    expectPluginMixedOff(off);

    const on = await searchOn(fixture, semanticFixture());
    expectPluginMixedOn(on);
  });

  it("插件混合：MMR 对插件与内置候选统一去冗余，开启后替换插件近重复结果", async () => {
    const fixture = await makeFixture(
      [
        sourceSpec(
          BUILTIN_SOURCE,
          "builtin",
          candidates(BUILTIN_SOURCE, [{ doc: low, score: 0.6 }]),
        ),
        sourceSpec(
          PLUGIN_SOURCE,
          "plugin",
          candidates(PLUGIN_SOURCE, [
            { doc: high, score: 0.9 },
            { doc: duplicate, score: 0.8 },
          ]),
        ),
      ],
      { fanout: 2 },
    );

    const off = await searchOn(fixture, {
      ...semanticFixture(),
      rerank: diversity(false),
    });
    expect(off.outcome.ok).toBe(true);
    expect(off.urls).toEqual([high.url, duplicate.url, low.url]);

    const on = await searchOn(fixture, {
      ...semanticFixture(),
      rerank: diversity(true),
    });
    expect(on.outcome.ok).toBe(true);
    expect(on.urls).toEqual([high.url, low.url, duplicate.url]);
    expect(on.metrics?.resultSources).toEqual([
      "gateway.search:alpha",
      "gateway.search:omega",
    ]);
  });

  it("连续搜索不写入/注入历史：每次只重排当次候选且不附加本地缓存来源", async () => {
    const fixture = await makeFixture([
      sourceSpec(
        "web",
        "searxng",
        candidates("mock", [
          { doc: low, score: 0.9 },
          { doc: mid, score: 0.7 },
        ]),
      ),
    ]);
    const semantic = semanticFixture();
    const metrics: SearchMetrics[] = [];
    const service = createSemanticService(fixture, semantic, metrics);
    const params: SearchParams = { query: QUERY, categories: "general", numResults: 10 };

    const first = await service.search(params);
    const second = await service.search(params);
    const firstSnap = snap(first, metrics[0]);
    const secondSnap = snap(second, metrics.at(-1));

    expect(firstSnap.outcome.ok).toBe(true);
    expect(secondSnap.outcome.ok).toBe(true);
    expect(firstSnap.urls).toEqual([mid.url, low.url]);
    expect(secondSnap.urls).toEqual(firstSnap.urls);
    expect(secondSnap.text).not.toContain("本地缓存");
    expect(secondSnap.metrics?.semanticStatus).toBe("ok");
    expect(secondSnap.metrics?.resultSources).toEqual(["searxng"]);
    expect(secondSnap.metrics?.semantic?.upstreamCount).toBe(2);
    expect(secondSnap.metrics?.semantic?.mergedCount).toBe(2);
    // 两次请求各自只有 query + 当次两条 passage 的嵌入，没有额外历史召回/写入。
    expect(semantic.provider.calls).toHaveLength(4);
    expect(semantic.provider.calls[0]).toEqual([QUERY]);
    expect(semantic.provider.calls[1]).toEqual([
      `${low.title} ${low.content}`,
      `${mid.title} ${mid.content}`,
    ]);
    expect(semantic.provider.calls[2]).toEqual([QUERY]);
    expect(semantic.provider.calls[3]).toEqual(semantic.provider.calls[1]);
  });

  it("向量失败：只退回本批次已有融合顺序（与关闭语义层一致）", async () => {
    const fixture = await fusedFixture();

    const off = await searchOff(fixture);
    expect(off.outcome.ok).toBe(true);
    expect(off.urls).toHaveLength(3);

    const failingProvider = new FakeEmbeddingProvider(64, true);
    const on = await searchOn(fixture, { provider: failingProvider });
    expect(on.outcome.ok).toBe(true);
    expect(on.urls).toEqual(off.urls);
    expect(on.metrics?.semanticStatus).toBe("degraded");
    expect(on.metrics?.degraded).toBe(true);
    expect(on.metrics?.resultSources).toEqual(off.metrics?.resultSources);
    expect(failingProvider.calls).toHaveLength(0);
  });

  it("已有本次源候选且向量接口悬挂时，外部取消立即结束且不返回候选", async () => {
    const fixture = await fusedFixture();
    vi.useFakeTimers();
    const { provider, calls, passageStarted } = hangingPassageEmbedding();
    const metrics: SearchMetrics[] = [];
    const service = createSemanticService(fixture, { provider }, metrics);
    const controller = new AbortController();
    const pending = service.search({
      query: QUERY,
      categories: "general",
      numResults: 10,
      timeoutMs: 1_000,
      signal: controller.signal,
    });

    await passageStarted;
    // 悬挂发生在向量重排阶段，此时两个源已实际调用并产出 3 条当次候选。
    expect(fixture.sourceCalls[BUILTIN_SOURCE]).toHaveLength(1);
    expect(fixture.sourceCalls.bravo).toHaveLength(1);
    expectHangingPassageStarted(calls);

    controller.abort();
    const result = snap(await pending, metrics.at(-1));
    expect(result.outcome.ok).toBe(false);
    expect(result.outcome.code).toBe(ErrorCodes.SEARCH_TIMEOUT);
    expect(result.outcome.text).toContain("请求已取消");
    expect(result.results).toEqual([]);
    expect(result.metrics).toMatchObject({
      outcome: "cancelled",
      errorCode: ErrorCodes.SEARCH_TIMEOUT,
      incomplete: true,
      finalCount: 0,
      resultSources: [],
    });
    expectHangingPassageAborted(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("仅总预算耗尽时保留本次融合结果、标不完整并停止悬挂的向量请求", async () => {
    const fixture = await fusedFixture();
    const off = await searchOff(fixture);
    expect(off.outcome.ok).toBe(true);
    expect(off.urls).toHaveLength(3);

    vi.useFakeTimers();
    const { provider, calls, passageStarted } = hangingPassageEmbedding();
    const metrics: SearchMetrics[] = [];
    const service = createSemanticService(fixture, { provider }, metrics);
    const pending = service.search({
      query: QUERY,
      categories: "general",
      numResults: 10,
      timeoutMs: 100,
    });

    await passageStarted;
    expectHangingPassageStarted(calls);

    await vi.advanceTimersByTimeAsync(100);
    const result = snap(await pending, metrics.at(-1));
    expectBudgetExhaustedResult(result, off, calls);
  });
});
