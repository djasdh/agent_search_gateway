import { describe, expect, it } from "vitest";
import { Logger } from "../src/logger.js";
import type { CleanedResult } from "../src/search/clean.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
import { mergeAndRank } from "../src/search/embedding/semantic.js";
import type { PreparedSearch } from "../src/search/request-plan.js";
import { rankHits, type RankedHits, type ScheduledView } from "../src/search/result-analysis.js";
import type { ScheduledSourceOutcome } from "../src/search/scheduler.js";
import type { RequestScope } from "../src/search/service-types.js";
import type { ScheduledExecution } from "../src/search/execution.js";
import { selectImageResults, selectImageResultsWithAll } from "../src/search/service-helpers.js";
import type { SourceExecutionMetric } from "../src/search/metrics.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

interface ResultInput {
  id: string;
  title?: string;
  content?: string;
  text?: string;
  url?: string;
  sourceId?: string;
  score?: number;
  rerankScore?: number;
  rank?: number;
  imgSrc?: string;
  display?: CleanedResult["display"];
}

function optionalField<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;
}

function resultRef(input: ResultInput): string {
  if (input.url) return `web@${input.url}`;
  return `web@https://example.com/${input.id}`;
}

function makeResult(input: ResultInput): CleanedResult {
  const sourceId = input.sourceId ?? "gateway.search:alpha";
  const title = input.title ?? input.id;
  const content = input.content ?? "";
  const ref = resultRef(input);
  return {
    ref,
    text: input.text ?? `${title} ${content}`.trim(),
    range: [0, 0],
    ...optionalField("score", input.score),
    ...optionalField("rerankScore", input.rerankScore),
    ...optionalField("url", input.url),
    origins: [{
      sourceId,
      rank: input.rank ?? 1,
      ref,
      ...optionalField("score", input.score),
      engines: [sourceId],
    }],
    display: input.display ?? {
      title,
      content,
      engines: [sourceId],
      ...optionalField("imgSrc", input.imgSrc),
    },
  };
}

interface RankOptions {
  results: CleanedResult[];
  outcomes?: Array<{ sourceId: string; results: CleanedResult[] }>;
  query?: string;
  limit?: number;
  imageQuery?: boolean;
  provider?: EmbeddingProvider | null;
  skipSemantic?: boolean;
  pageStore?: boolean;
  minScore?: number;
  rerankEnabled?: boolean;
  diversity?: { enabled: boolean; mmrLambda: number; maxPerDomain: number };
  authority?: { enabled: boolean; weight: number };
}

function outcomeFor(sourceId: string, results: CleanedResult[]): ScheduledSourceOutcome {
  return {
    sourceId,
    displayName: sourceId,
    role: "resident",
    ok: true,
    cleaned: { results, blockedCount: 0 },
    rawCount: results.length,
    latencyMs: 1,
    metric: { sourceId, called: true, status: "success" } as SourceExecutionMetric,
  };
}

function makeView(options: RankOptions): ScheduledView {
  const outcomes = options.outcomes ?? [{ sourceId: "gateway.search:alpha", results: options.results }];
  const successful = outcomes.map(({ sourceId, results }) => outcomeFor(sourceId, results));
  return {
    calledMetrics: successful.map((outcome) => outcome.metric),
    successful,
    failed: [],
    skippedRelevant: [],
    timedOutUncalled: [],
    usable: true,
    reverseOutcomes: [],
    upstreamBatches: 1,
    upstreamRaw: successful.reduce((sum, outcome) => sum + outcome.rawCount, 0),
    upstreamMs: 1,
  };
}

const DEFAULT_DIVERSITY = { enabled: false, mmrLambda: 0.7, maxPerDomain: 3 };
const DEFAULT_AUTHORITY = { enabled: false, weight: 1 };

function makeBareScope(options: RankOptions): RequestScope {
  const diversity = options.diversity ?? DEFAULT_DIVERSITY;
  const authority = options.authority ?? DEFAULT_AUTHORITY;
  const searchDeps = options.pageStore ? { pageStore: {} } : {};
  const rerank = {
    enabled: options.rerankEnabled ?? true,
    engine_boost: {},
    diversity: {
      enabled: diversity.enabled,
      mmr_lambda: diversity.mmrLambda,
      max_per_domain: diversity.maxPerDomain,
    },
    authority: {
      enabled: authority.enabled,
      weight: authority.weight,
    },
  };
  const runtime = {
    deps: { search: {}, rerank },
    searchDeps,
    logger: silentLogger,
    provider: options.provider ?? null,
    diversity,
    authority,
  };
  const params = {
    query: options.query ?? "topic",
    ...optionalField("minScore", options.minScore),
  };
  const budget = {
    exhausted: false,
    canceled: false,
    signal: new AbortController().signal,
    totalMs: 1000,
  };
  return {
    runtime,
    metrics: { requestId: "page-rank-test", tStart: 0, params, extra: {} },
    budget,
  } as unknown as RequestScope;
}

function makePrepared(options: RankOptions): PreparedSearch {
  return {
    query: options.query ?? "topic",
    limit: options.limit ?? 2,
    shape: { imageQuery: options.imageQuery ?? false },
  } as unknown as PreparedSearch;
}

function makeExecution(options: RankOptions): ScheduledExecution {
  return {
    cleanDurationMs: 0,
    queryEmbed: undefined,
    skipSemantic: options.skipSemantic ?? options.provider == null,
  } as unknown as ScheduledExecution;
}

async function runRank(options: RankOptions): Promise<RankedHits> {
  const result = await rankHits(
    makeBareScope(options),
    makePrepared(options),
    makeExecution(options),
    makeView(options),
  );
  if ("ok" in result) throw new Error("rankHits unexpectedly failed");
  return result;
}

const QUERY = "quantum computing advances";
const high = {
  id: "high",
  title: "Quantum Computing Advances",
  content: "quantum computing advances in hardware and algorithms",
  text: "Quantum Computing Advances\nquantum computing advances in hardware and algorithms",
  url: "https://quantum.example/advances",
  score: 0.2,
};
const mid = {
  id: "mid",
  title: "Quantum Algorithm Notes",
  content: "quantum computing research and algorithms",
  text: "Quantum Algorithm Notes\nquantum computing research and algorithms",
  url: "https://algorithms.example/notes",
  score: 0.7,
};
const low = {
  id: "low",
  title: "Garden Flower Catalog",
  content: "roses tulips and seasonal gardening tips",
  text: "Garden Flower Catalog\nroses tulips and seasonal gardening tips",
  url: "https://garden.example/roses",
  score: 0.9,
};
const duplicate = {
  id: "duplicate",
  title: "Quantum Computing Advances",
  content: "quantum computing advances in hardware and algorithms",
  text: "Quantum Computing Advances\nquantum computing advances in hardware and algorithms",
  url: "https://mirror.example/quantum-2",
  score: 0.8,
};

describe("rankHits 完整排序快照（pageStore）", () => {
  it("普通排序：allRanked 为过滤去重后的完整顺序，第一页与原行为一致", async () => {
    const results = [
      makeResult({ id: "a", url: "https://allowed.example/a", score: 0.9 }),
      makeResult({ id: "b", url: "https://other.example/b", score: 0.8 }),
      makeResult({ id: "c", url: "https://allowed.example/c", score: 0.7 }),
      makeResult({ id: "d", url: "https://allowed.example/d", score: 0.6 }),
      makeResult({ id: "e", url: "https://allowed.example/e", score: 0.5 }),
    ];
    const options: RankOptions = {
      results,
      query: "site:allowed.example topic",
      minScore: 0.6,
      limit: 2,
    };

    const baseline = await runRank(options);
    const withStore = await runRank({ ...options, pageStore: true });

    expect(withStore.ranked.map((item) => item.ref)).toEqual(baseline.ranked.map((item) => item.ref));
    expect(withStore.ranked.map((item) => item.ref)).toEqual([
      "web@https://allowed.example/a",
      "web@https://allowed.example/c",
    ]);
    expect(withStore.allRanked?.map((item) => item.ref)).toEqual([
      "web@https://allowed.example/a",
      "web@https://allowed.example/c",
      "web@https://allowed.example/d",
    ]);
    expect(withStore.allRanked?.slice(0, 2)).toEqual(withStore.ranked);
    expect(withStore.candidateCount).toBe(3);
    expect(baseline.candidateCount).toBe(3);
    expect(baseline).not.toHaveProperty("allRanked");
    expect(withStore.siteFilter).toMatchObject({ keptCount: 4, filteredCount: 1 });
  });

  it("多源去重后的 allRanked 不含重复候选，candidateCount 为可遍历总数", async () => {
    const shared = (sourceId: string, score: number) =>
      makeResult({ id: "shared", url: "https://shared.example/a", sourceId, score });
    const only = makeResult({
      id: "only",
      url: "https://only.example/b",
      sourceId: "gateway.search:bravo",
      score: 0.5,
    });
    const options: RankOptions = {
      results: [],
      outcomes: [
        {
          sourceId: "gateway.search:alpha",
          results: [shared("gateway.search:alpha", 0.9)],
        },
        {
          sourceId: "gateway.search:bravo",
          results: [shared("gateway.search:bravo", 0.8), only],
        },
      ],
      rerankEnabled: false,
      limit: 1,
      pageStore: true,
    };

    const hits = await runRank(options);

    expect(hits.allRanked).toHaveLength(2);
    expect(hits.allRanked?.[0]?.origins).toHaveLength(2);
    expect(hits.allRanked?.map((item) => item.ref)).toEqual([
      "web@https://shared.example/a",
      "web@https://only.example/b",
    ]);
    expect(hits.ranked).toEqual(hits.allRanked?.slice(0, 1));
    expect(hits.candidateCount).toBe(2);
  });

  it("语义重排成功：复用同一批嵌入得到完整语义顺序，不重复计费", async () => {
    const results = [makeResult(low), makeResult(mid), makeResult(high)];
    const baselineProvider = new FakeEmbeddingProvider(64);
    const pageProvider = new FakeEmbeddingProvider(64);
    const options: RankOptions = {
      results,
      query: QUERY,
      provider: baselineProvider,
      skipSemantic: false,
      limit: 2,
    };

    const baseline = await runRank(options);
    const withStore = await runRank({ ...options, provider: pageProvider, pageStore: true });

    expect(baseline).not.toHaveProperty("allRanked");
    expect(withStore.ranked.map((item) => item.ref)).toEqual(baseline.ranked.map((item) => item.ref));
    expect(withStore.ranked.map((item) => item.ref)).toEqual([
      "web@https://quantum.example/advances",
      "web@https://algorithms.example/notes",
    ]);
    expect(withStore.allRanked?.map((item) => item.ref)).toEqual([
      "web@https://quantum.example/advances",
      "web@https://algorithms.example/notes",
      "web@https://garden.example/roses",
    ]);
    expect(withStore.allRanked?.slice(0, 2)).toEqual(withStore.ranked);
    expect(withStore.allRanked?.every((item) => item.rerankScore !== undefined)).toBe(true);
    expect(withStore.candidateCount).toBe(3);

    // 与原路径一致：每次请求仅 query + 一次 passage 嵌入，没有为快照额外发起调用。
    expect(pageProvider.calls).toEqual(baselineProvider.calls);
    expect(pageProvider.calls).toHaveLength(2);
    expect(pageProvider.calls[1]).toHaveLength(3);
  });

  it("语义降级：allRanked 保留本批融合顺序，第一页与原行为一致", async () => {
    const results = [makeResult(low), makeResult(mid), makeResult(high)];
    const options: RankOptions = {
      results,
      query: QUERY,
      provider: new FakeEmbeddingProvider(64, true),
      skipSemantic: false,
      limit: 2,
    };

    const baseline = await runRank(options);
    const withStore = await runRank({ ...options, pageStore: true });

    const expected = [
      "web@https://garden.example/roses",
      "web@https://algorithms.example/notes",
      "web@https://quantum.example/advances",
    ];
    expect(withStore.ranked.map((item) => item.ref)).toEqual(baseline.ranked.map((item) => item.ref));
    expect(withStore.ranked.map((item) => item.ref)).toEqual(expected.slice(0, 2));
    expect(withStore.allRanked?.map((item) => item.ref)).toEqual(expected);
    expect(withStore.allRanked?.slice(0, 2)).toEqual(withStore.ranked);
    expect(withStore.candidateCount).toBe(3);
    expect(baseline).not.toHaveProperty("allRanked");
  });

  it("语义多样性：第一页与旧 MMR 一致，剩余结果按语义顺序补齐且不重复 MMR", async () => {
    const results = [makeResult(high), makeResult(duplicate), makeResult(low)];
    const options: RankOptions = {
      results,
      query: QUERY,
      rerankEnabled: false,
      provider: new FakeEmbeddingProvider(64),
      skipSemantic: false,
      diversity: { enabled: true, mmrLambda: 0.3, maxPerDomain: 10 },
      limit: 2,
    };

    const baseline = await runRank(options);
    const withStore = await runRank({ ...options, pageStore: true });

    expect(baseline.ranked.map((item) => item.ref)).toEqual([
      "web@https://quantum.example/advances",
      "web@https://garden.example/roses",
    ]);
    expect(withStore.ranked.map((item) => item.ref)).toEqual(baseline.ranked.map((item) => item.ref));
    expect(withStore.allRanked?.map((item) => item.ref)).toEqual([
      "web@https://quantum.example/advances",
      "web@https://garden.example/roses",
      "web@https://mirror.example/quantum-2",
    ]);
    expect(withStore.allRanked?.slice(0, 2)).toEqual(withStore.ranked);
    expect(withStore.candidateCount).toBe(3);
  });

  it("图片多样性：allRanked 遵守同域上限，第一页与旧选择一致且可翻完", async () => {
    const results = [
      makeResult({ id: "a1", url: "https://a.example/1", score: 0.9, imgSrc: "https://img.example/a1.jpg" }),
      makeResult({ id: "b1", url: "https://b.example/1", score: 0.8, imgSrc: "https://img.example/b1.jpg" }),
      makeResult({ id: "a2", url: "https://a.example/2", score: 0.7, imgSrc: "https://img.example/a2.jpg" }),
      makeResult({ id: "c1", url: "https://c.example/1", score: 0.6, imgSrc: "https://img.example/c1.jpg" }),
      makeResult({ id: "b2", url: "https://b.example/2", score: 0.5, imgSrc: "https://img.example/b2.jpg" }),
      makeResult({ id: "a3", url: "https://a.example/3", score: 0.4, imgSrc: "https://img.example/a3.jpg" }),
    ];
    const options: RankOptions = {
      results,
      query: "cat",
      imageQuery: true,
      rerankEnabled: false,
      diversity: { enabled: true, mmrLambda: 0.7, maxPerDomain: 2 },
      limit: 2,
    };

    const baseline = await runRank(options);
    const withStore = await runRank({ ...options, pageStore: true });

    expect(baseline.ranked.map((item) => item.ref)).toEqual([
      "web@https://a.example/1",
      "web@https://b.example/1",
    ]);
    expect(withStore.ranked.map((item) => item.ref)).toEqual(baseline.ranked.map((item) => item.ref));
    expect(withStore.allRanked?.map((item) => item.ref)).toEqual([
      "web@https://a.example/1",
      "web@https://b.example/1",
      "web@https://a.example/2",
      "web@https://c.example/1",
      "web@https://b.example/2",
    ]);
    expect(withStore.allRanked?.slice(0, 2)).toEqual(withStore.ranked);
    // a.com 第 3 条超出 maxPerDomain=2，不可遍历，也不计入 candidateCount。
    expect(withStore.candidateCount).toBe(5);
    expect(baseline.candidateCount).toBe(6);
    expect(baseline).not.toHaveProperty("allRanked");
  });

  it("大候选集：快照仅复用一次 passage 嵌入，不逐页/逐条调用 embedding", async () => {
    const results = Array.from({ length: 60 }, (_, index) =>
      makeResult({
        id: `doc-${index}`,
        url: `https://site${index % 6}.example/doc-${index}`,
        text: `document ${index} quantum computing topic ${index}`,
        score: (60 - index) / 60,
      }),
    );
    const provider = new FakeEmbeddingProvider(16);
    const hits = await runRank({
      results,
      query: QUERY,
      provider,
      skipSemantic: false,
      diversity: { enabled: false, mmrLambda: 0.7, maxPerDomain: 3 },
      limit: 5,
      pageStore: true,
    });

    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]).toHaveLength(60);
    expect(hits.ranked).toHaveLength(5);
    expect(hits.allRanked).toHaveLength(60);
    expect(new Set(hits.allRanked?.map((item) => item.ref)).size).toBe(60);
    expect(hits.allRanked?.slice(0, 5)).toEqual(hits.ranked);
    expect(hits.candidateCount).toBe(60);
  });
});

describe("完整排序辅助：图片选择与语义 mergeAndRank includeAll", () => {
  it("selectImageResultsWithAll 在缺分或关闭多样性时保持原顺序", () => {
    const missing = [
      makeResult({ id: "one", url: "https://a.example/1" }),
      makeResult({ id: "two", url: "https://a.example/2", score: 0.5, rerankScore: 0.5 }),
    ];
    const baseline = selectImageResults(missing, 1, { enabled: true, mmrLambda: 0.7, maxPerDomain: 1 });
    const withAll = selectImageResultsWithAll(missing, 1, { enabled: true, mmrLambda: 0.7, maxPerDomain: 1 });
    expect(withAll.ranked).toEqual(baseline);
    expect(withAll.allRanked.map((item) => item.ref)).toEqual(missing.map((item) => item.ref));
    expect(withAll.ranked).toEqual(withAll.allRanked.slice(0, 1));
  });

  it("mergeAndRank includeAll=false 保持原接口，不返回 allRanked", async () => {
    const provider = new FakeEmbeddingProvider(64);
    const r = await mergeAndRank(QUERY, [makeResult(high), makeResult(mid), makeResult(low)], 2, {
      provider,
    });
    expect(r).not.toHaveProperty("allRanked");
    expect(r.results).toHaveLength(2);
    expect(r.total).toBe(3);
    expect(provider.calls[1]).toHaveLength(3);
  });

  it("mergeAndRank includeAll 在降级时也返回完整入参顺序", async () => {
    const upstream = [makeResult(high), makeResult(mid)];
    const r = await mergeAndRank(QUERY, upstream, 1, {
      provider: new FakeEmbeddingProvider(4, true),
      includeAll: true,
    });
    expect(r.degraded).toBe(true);
    expect(r.results).toEqual([upstream[0]]);
    expect(r.allRanked?.map((item) => item.ref)).toEqual(upstream.map((item) => item.ref));
    expect(r.total).toBe(2);
  });
});
