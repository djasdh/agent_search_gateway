import { describe, expect, it } from "vitest";
import type { CleanedResult } from "../src/search/clean.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
import { mergeAndRank } from "../src/search/embedding/semantic.js";
import type { EmbedResult } from "../src/search/embedding/types.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";

function up(url: string, title = url, content = ""): CleanedResult {
  return { title, url, content, engines: [] };
}

const QUERY = "quantum computing advances";
const high = up(
  "https://quantum.example/advances",
  "Quantum Computing Advances",
  "quantum computing advances in hardware and algorithms",
);
const mid = up(
  "https://algorithms.example/notes",
  "Quantum Algorithm Notes",
  "quantum computing research and algorithms",
);
const low = up(
  "https://garden.example/roses",
  "Garden Flower Catalog",
  "roses tulips and seasonal gardening tips",
);

describe("mergeAndRank", () => {
  it("provider 缺失（null 或未提供）时降级并保持输入顺序", async () => {
    const upstream = [up("a"), up("b")];
    const withNull = await mergeAndRank("q", upstream, 10, { provider: null });
    expect(withNull.degraded).toBe(true);
    expect(withNull.results.map((x) => x.url)).toEqual(["a", "b"]);
    expect(withNull.total).toBe(2);

    const omitted = await mergeAndRank("q", upstream, 10, {});
    expect(omitted.degraded).toBe(true);
    expect(omitted.results.map((x) => x.url)).toEqual(["a", "b"]);
    expect(omitted.total).toBe(2);
  });

  it("provider 缺失时不等待/不消费预启动 queryEmbed", async () => {
    let awaited = false;
    const queryEmbed = {
      then: () => {
        awaited = true;
      },
    } as unknown as Promise<EmbedResult>;
    const r = await mergeAndRank("q", [up("a")], 10, { provider: null, queryEmbed });
    expect(r.degraded).toBe(true);
    expect(awaited).toBe(false);
    expect(r.results.map((x) => x.url)).toEqual(["a"]);
  });

  it("无历史索引即可用当次候选重排，只嵌入传入候选且不注入历史/不标 origin", async () => {
    const provider = new FakeEmbeddingProvider(64);
    const upstream = [low, mid, high];
    const r = await mergeAndRank(QUERY, upstream, 10, { provider });

    expect(r.degraded).toBe(false);
    expect(r.results.map((x) => x.url)).toEqual([high.url, mid.url, low.url]);
    expect(r.total).toBe(3);
    expect(r.results.map((x) => x.url)).toEqual(expect.arrayContaining([low.url, mid.url, high.url]));
    for (const item of r.results) {
      expect(item).not.toHaveProperty("origin");
    }

    // 只有 query + 当次传入候选的 passage 两次嵌入，没有历史召回/写入调用。
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]).toEqual([QUERY]);
    expect(provider.calls[1]).toEqual([
      `${low.title}\n${low.content}`,
      `${mid.title}\n${mid.content}`,
      `${high.title}\n${high.content}`,
    ]);

    const timings = r.timings!;
    expect(timings.queryVecDim).toBe(64);
    expect(timings.upstreamCount).toBe(3);
    expect(timings.mergedCount).toBe(3);
    expect(timings.passageCount).toBe(3);
    expect(timings.passageBatches).toBe(0);
    for (const value of [
      timings.queryEmbedMs,
      timings.passageEmbedMs,
      timings.rankMs,
      timings.mmrMs,
      timings.totalMs,
    ]) {
      expect(value).toBeGreaterThanOrEqual(0);
    }
    for (const key of ["corpusGetMs", "corpusGetHits", "corpusPutMs", "corpusKnnMs", "corpusKnnHits", "recallGetMs"]) {
      expect(r.timings).not.toHaveProperty(key);
    }
  });

  it("embedding 失败时退回本批输入顺序", async () => {
    const provider = new FakeEmbeddingProvider(4, true);
    const r = await mergeAndRank("q", [low, high], 10, { provider });
    expect(r.degraded).toBe(true);
    expect(r.results.map((x) => x.url)).toEqual([low.url, high.url]);
    expect(r.total).toBe(2);
    expect(provider.calls).toHaveLength(0);
  });

  it("passage 向量失败时退回本批输入顺序，且不再查询历史/KNN", async () => {
    const base = new FakeEmbeddingProvider(64);
    const provider: EmbeddingProvider = {
      name: base.name,
      model: base.model,
      dim: () => base.dim(),
      probe: () => base.probe(),
      embed: async (texts: string[], kind: "query" | "passage"): Promise<EmbedResult> => {
        if (kind === "passage") {
          return { ok: false, error: { kind: "network", message: "passage down" } };
        }
        return base.embed(texts, kind);
      },
    };
    const r = await mergeAndRank(QUERY, [low, mid, high], 10, { provider });
    expect(r.degraded).toBe(true);
    expect(r.results.map((x) => x.url)).toEqual([low.url, mid.url, high.url]);
    expect(r.total).toBe(3);
    expect(r.timings?.passageCount).toBe(3);
    expect(r.timings?.passageBatches).toBe(0);
    expect(base.calls).toHaveLength(1);
    expect(base.calls[0]).toEqual([QUERY]);
  });

  it("传入 queryEmbed 时复用预启动结果，不再重复发起 query 嵌入", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const queryEmbed = provider.embed(["q"], "query"); // 编排层预启动
    const r = await mergeAndRank("q", [up("a", "A", "aaa")], 10, { provider, queryEmbed });
    expect(r.degraded).toBe(false);
    // 仅两次 embed：预启动的 query + 一次 passage 计算（未重复发起 query）
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]).toEqual(["q"]);
    expect(provider.calls[1]).toEqual(["A\naaa"]);
  });

  it("queryEmbed 失败时整体降级，且不再自行嵌入 query", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const queryEmbed: Promise<EmbedResult> = Promise.resolve({
      ok: false,
      error: { kind: "network", message: "down" },
    });
    const r = await mergeAndRank("q", [up("a"), up("b")], 10, { provider, queryEmbed });
    expect(r.degraded).toBe(true);
    expect(r.results.map((x) => x.url)).toEqual(["a", "b"]);
    expect(provider.calls).toHaveLength(0);
  });

  it("queryEmbed Promise 拒绝时也只降级，不自行重试 query 嵌入", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const queryEmbed = Promise.reject<EmbedResult>(new Error("boom"));
    const r = await mergeAndRank("q", [up("a"), up("b")], 10, { provider, queryEmbed });
    expect(r.degraded).toBe(true);
    expect(r.results.map((x) => x.url)).toEqual(["a", "b"]);
    expect(provider.calls).toHaveLength(0);
  });

  it("total 报告截断前的候选总数，结果 slice 到 limit", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const r = await mergeAndRank("q", [up("a"), up("b"), up("c")], 2, { provider });
    expect(r.results).toHaveLength(2);
    expect(r.total).toBe(3);
  });

  it("默认纯语义排序同分稳定保持输入顺序", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const upstream = [
      up("https://x.com/1", "Same", "Same content"),
      up("https://x.com/2", "Same", "Same content"),
      up("https://y.com/3", "Same", "Same content"),
    ];
    const r = await mergeAndRank("q", upstream, 10, { provider });
    expect(r.results.map((x) => x.url)).toEqual([
      "https://x.com/1",
      "https://x.com/2",
      "https://y.com/3",
    ]);
  });

  it("diversity.enabled=false 与不传 diversity 的顺序严格一致", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const upstream = [up("https://x.com/1", "A"), up("https://x.com/2", "B"), up("https://y.com/1", "C")];
    const base = await mergeAndRank("q", upstream, 10, { provider });
    const off = await mergeAndRank("q", upstream, 10, {
      provider,
      diversity: { enabled: false, mmrLambda: 0.7, maxPerDomain: 3 },
    });
    expect(off.results.map((r) => r.url)).toEqual(base.results.map((r) => r.url));
  });

  it("diversity 开启 + 同域上限：返回结果各注册域互不相同", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const upstream = [
      up("https://x.com/1", "X1"),
      up("https://x.com/2", "X2"),
      up("https://x.com/3", "X3"),
      up("https://y.com/1", "Y1"),
      up("https://z.com/1", "Z1"),
    ];
    const r = await mergeAndRank("q", upstream, 10, {
      provider,
      diversity: { enabled: true, mmrLambda: 0.7, maxPerDomain: 1 },
    });
    expect(r.results.length).toBe(3); // x/y/z 各一条，x.com 超出被裁
  });

  it("authority.enabled=false 与不传 authority 的顺序严格一致", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const upstream = [up("https://x.com/1", "A"), up("https://y.com/2", "B"), up("https://z.com/3", "C")];
    const base = await mergeAndRank("q", upstream, 10, { provider });
    const off = await mergeAndRank("q", upstream, 10, {
      provider,
      authority: { enabled: false, weight: 1.0 },
    });
    expect(off.results.map((r) => r.url)).toEqual(base.results.map((r) => r.url));
  });

  it("authority weight=0 时顺序等于纯 cosine（min-max 单调不改序）", async () => {
    const provider = new FakeEmbeddingProvider(4);
    const upstream = [up("https://zhuanlan.zhihu.com/1", "A"), up("https://kubernetes.io/2", "B"), up("https://x.com/3", "C")];
    const base = await mergeAndRank("q", upstream, 10, { provider });
    const zero = await mergeAndRank("q", upstream, 10, {
      provider,
      authority: { enabled: true, weight: 0 },
    });
    expect(zero.results.map((r) => r.url)).toEqual(base.results.map((r) => r.url));
  });

  it("authority 开启：相关分并列时按权威重排（官方 > 未知 > UGC）", async () => {
    const provider = new FakeEmbeddingProvider(4);
    // 三段正文完全相同 → 向量/相关分完全并列，排序由 authority 决定
    const upstream = [
      up("https://zhuanlan.zhihu.com/1", "Same", "Same content"),
      up("https://docs.python.org/3/", "Same", "Same content"),
      up("https://example.com/1", "Same", "Same content"),
    ];
    const r = await mergeAndRank("q", upstream, 10, {
      provider,
      authority: { enabled: true, weight: 1.0 },
    });
    expect(r.results.map((x) => x.url)).toEqual([
      "https://docs.python.org/3/",
      "https://example.com/1",
      "https://zhuanlan.zhihu.com/1",
    ]);
  });

  it("authority(0.5) + diversity(λ=1, cap3) 组合：先综合分排序，再按同域上限选择", async () => {
    const provider = new FakeEmbeddingProvider(4);
    // 全部同正文 → 相关分并列（归一化后均 1）；排序只由 0.5·auth 决定。
    // zhihu.com 放 4 条（auth 0.35），验证先按综合分序、再被同域上限截到 3 条。
    const upstream = [
      up("https://zhuanlan.zhihu.com/1", "Same", "Same content"),
      up("https://zhuanlan.zhihu.com/2", "Same", "Same content"),
      up("https://zhuanlan.zhihu.com/3", "Same", "Same content"),
      up("https://zhuanlan.zhihu.com/4", "Same", "Same content"),
      up("https://docs.python.org/3/", "Same", "Same content"),
      up("https://example.com/1", "Same", "Same content"),
    ];
    const r = await mergeAndRank("q", upstream, 10, {
      provider,
      authority: { enabled: true, weight: 0.5 },
      diversity: { enabled: true, mmrLambda: 1.0, maxPerDomain: 3 },
    });
    // 官方 0.95 > 未知 0.5 > UGC 0.35（λ=1 时 MMR 项失效，只剩同域上限）
    expect(r.results.map((x) => x.url)).toEqual([
      "https://docs.python.org/3/",
      "https://example.com/1",
      "https://zhuanlan.zhihu.com/1",
      "https://zhuanlan.zhihu.com/2",
      "https://zhuanlan.zhihu.com/3",
    ]);
    expect(r.results).toHaveLength(5); // 第 4 条 zhihu 被同域上限截掉
  });
});
