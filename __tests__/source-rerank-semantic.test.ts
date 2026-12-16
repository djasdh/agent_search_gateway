import { afterEach, describe, expect, it } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import type { SearchMetrics, SearchOutcome, SearchParams } from "../src/search/service.js";
import type { SearxngResult } from "../src/search/searxng.js";
import type { Settings } from "../src/settings/index.js";
import { FakeCorpusStore, FakeEmbeddingProvider } from "./helpers/fakes.js";
import { makeSecrets, makeSettings, type DeepPartial } from "./helpers/settings.js";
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
 * 固定语料。FakeEmbeddingProvider(64) 按字符位置派生归一化向量：
 * 与 QUERY 的余弦分 high(0.7710) > mid(0.6342) > low(0.5994)；
 * duplicate 与 high 文本相同（余弦 1.0）；low 与 high 的文档相似度较低（0.8639），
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

const localHit: FixtureDoc = {
  url: "https://cache.example/quantum-brief",
  title: "Cached Quantum Brief",
  content: "cached local quantum computing advances summary",
};

const localDecoy: FixtureDoc = {
  url: "https://cache.example/decoy",
  title: "Cached Decoy Brief",
  content: "unrelated cached document",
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
  provider: FakeEmbeddingProvider;
  corpus: FakeCorpusStore;
  recallK?: number;
  rerank?: DeepPartial<Settings["rerank"]>;
}

function semanticSettings(
  fixture: SourceRerankFixture,
  rerank?: DeepPartial<Settings["rerank"]>,
): Settings {
  const ids = Object.values(fixture.sourceIds);
  const hasSearxng = ids.includes("searxng");
  return makeSettings({
    searxng: { url: "http://searxng.test", timeout_ms: 200 },
    rerank: {
      enabled: true,
      engine_boost: {},
      ...(rerank ?? {}),
    },
    search: {
      quota_enabled: false,
      cache_ttl_ms: 0,
      max_concurrent: 4,
      source_max_concurrent: 8,
      request_timeout_ms: 1000,
      routing: {
        default_role: "rotating",
        searxng_role: hasSearxng ? "fallback" : "exclude",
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

async function searchOn(
  fixture: SourceRerankFixture,
  semantic: SemanticOptions,
  params: Partial<SearchParams> = {},
): Promise<Snapshot> {
  const metrics: SearchMetrics[] = [];
  const service = createRuntimeSearchService(
    semanticSettings(fixture, semantic.rerank),
    makeSecrets(),
    silentLogger,
    {
      domainFilter: openFilter,
      embeddingProvider: semantic.provider,
      corpus: semantic.corpus,
      recallK: semantic.recallK ?? 10,
      metricsSink: (metric) => metrics.push(metric),
    },
  );
  const outcome = await service.search({
    query: QUERY,
    categories: "general",
    numResults: 10,
    ...params,
  });
  return snap(outcome, metrics.at(-1));
}

function semanticFixture(): { provider: FakeEmbeddingProvider; corpus: FakeCorpusStore } {
  return {
    provider: new FakeEmbeddingProvider(64),
    corpus: new FakeCorpusStore(),
  };
}

function putLocalCorpus(
  provider: FakeEmbeddingProvider,
  corpus: FakeCorpusStore,
  docs: readonly (FixtureDoc & { queryVector?: boolean })[],
): void {
  corpus.put(
    docs.map((doc) => ({
      url: doc.url,
      title: doc.title,
      content: doc.content,
      fetchedAt: 1_700_000_000_000,
      vec: provider.vecFor(doc.queryVector ? QUERY : `${doc.title}\n${doc.content}`),
    })),
  );
}

function diversity(enabled: boolean): DeepPartial<Settings["rerank"]> {
  return {
    enabled: true,
    engine_boost: {},
    diversity: { enabled, mmr_lambda: 0.3, max_per_domain: 10 },
  };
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
    expect(off.outcome.ok).toBe(true);
    expect(off.urls).toEqual([low.url, mid.url, high.url]);
    expect(off.metrics?.routePlan).toBeDefined();
    expect(off.metrics?.semanticStatus).toBe("disabled");
    expect(off.metrics?.semantic).toBeNull();
    expect(off.metrics?.resultSources).toEqual(["searxng"]);

    const on = await searchOn(fixture, semanticFixture());
    expect(on.outcome.ok).toBe(true);
    expect(on.urls).toEqual([high.url, mid.url, low.url]);
    expect(on.text).not.toBe(off.text);
    expect(on.metrics?.semanticStatus).toBe("ok");
    expect(on.metrics?.semantic?.queryVecDim).toBe(64);
    expect(on.metrics?.semantic?.upstreamCount).toBe(3);
    expect(on.metrics?.resultSources).toEqual(["searxng"]);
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

  it("单源：语料召回开启后纳入本地高相似条目并遵守 recallK，关闭时不可见", async () => {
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

    const off = await searchOff(fixture, { numResults: 3 });
    expect(off.outcome.ok).toBe(true);
    expect(off.urls).toEqual([low.url, mid.url]);
    expect(off.text).not.toContain("本地缓存");

    const semantic = semanticFixture();
    putLocalCorpus(semantic.provider, semantic.corpus, [
      { ...localHit, queryVector: true },
      localDecoy,
    ]);
    const on = await searchOn(fixture, { ...semantic, recallK: 1 }, { numResults: 3 });
    expect(on.outcome.ok).toBe(true);
    expect(on.urls).toEqual([localHit.url, mid.url, low.url]);
    expect(on.urls).not.toContain(localDecoy.url);
    expect(on.text).toContain("本地缓存");
    expect(on.metrics?.semanticStatus).toBe("ok");
    expect(on.metrics?.resultSources).toEqual(["corpus", "searxng"]);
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
    expect(off.outcome.ok).toBe(true);
    expect(off.urls).toHaveLength(3);
    // 多源融合按各源名次归一化：alpha 第二条 high 归一化分最低，排在最后。
    expect(off.urls.at(-1)).toBe(high.url);
    expect(new Set(off.urls.slice(0, 2))).toEqual(new Set([low.url, mid.url]));
    expect(off.metrics?.routePlan?.mode).toBe("auto");
    expect(off.metrics?.semanticStatus).toBe("disabled");

    const on = await searchOn(fixture, semanticFixture());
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

  it("多源：语料召回在多源合并结果中置顶并保留来源归属", async () => {
    const fixture = await makeFixture(
      [
        sourceSpec(
          BUILTIN_SOURCE,
          "builtin",
          candidates(BUILTIN_SOURCE, [{ doc: low, score: 0.9 }]),
        ),
        sourceSpec(
          "bravo",
          "builtin",
          candidates("bravo", [{ doc: mid, score: 0.8 }]),
        ),
      ],
      { fanout: 2 },
    );

    const off = await searchOff(fixture, { numResults: 3 });
    expect(off.outcome.ok).toBe(true);
    expect(new Set(off.urls)).toEqual(new Set([low.url, mid.url]));
    expect(off.text).not.toContain("本地缓存");

    const semantic = semanticFixture();
    putLocalCorpus(semantic.provider, semantic.corpus, [{ ...localHit, queryVector: true }]);
    const on = await searchOn(fixture, { ...semantic, recallK: 5 }, { numResults: 3 });
    expect(on.outcome.ok).toBe(true);
    expect(on.urls).toEqual([localHit.url, mid.url, low.url]);
    expect(on.text).toContain("本地缓存");
    expect(on.metrics?.resultSources).toEqual([
      "corpus",
      "gateway.search:alpha",
      "gateway.search:bravo",
    ]);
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

    const on = await searchOn(fixture, semanticFixture());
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

  it("插件混合：语料召回与插件/内置结果共同排序且保留本地来源标注", async () => {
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
          candidates(PLUGIN_SOURCE, [{ doc: low, score: 0.9 }]),
        ),
      ],
      { fanout: 2 },
    );

    const off = await searchOff(fixture, { numResults: 3 });
    expect(off.outcome.ok).toBe(true);
    expect(new Set(off.urls)).toEqual(new Set([low.url, mid.url]));
    expect(off.text).not.toContain("本地缓存");

    const semantic = semanticFixture();
    putLocalCorpus(semantic.provider, semantic.corpus, [{ ...localHit, queryVector: true }]);
    const on = await searchOn(fixture, { ...semantic, recallK: 5 }, { numResults: 3 });
    expect(on.outcome.ok).toBe(true);
    expect(on.urls).toEqual([localHit.url, mid.url, low.url]);
    expect(on.text).toContain("本地缓存");
    expect(on.metrics?.semanticStatus).toBe("ok");
    expect(on.metrics?.resultSources).toEqual([
      "corpus",
      "gateway.search:alpha",
      "gateway.search:omega",
    ]);
    expect(
      on.metrics?.sourceMetrics?.find(
        (metric) => metric.sourceId === `gateway.search:${PLUGIN_SOURCE}`,
      )?.status,
    ).toBe("success");
  });
});
