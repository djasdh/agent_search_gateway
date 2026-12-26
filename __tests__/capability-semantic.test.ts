import { describe, expect, it, vi } from "vitest";
import { semanticRanks } from "../src/capabilities/semantic.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
import type { EmbedResult } from "../src/search/embedding/types.js";

function success(...rows: number[][]): EmbedResult {
  return { ok: true, dim: 2, vectors: rows.map((row) => new Float32Array(row)) };
}

// 直接实现 provider 契约，不探测模型，也不访问网络。
function fake(implementation: EmbeddingProvider["embed"]) {
  return {
    name: "fake", model: "same-model", embed: vi.fn(implementation),
    async dim() { throw new Error("不需要维度探针"); },
    async probe() { throw new Error("不需要健康探针"); },
  } satisfies EmbeddingProvider;
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

describe("能力目录的可选语义索引", () => {
  it("按余弦而非向量长度排序，跳过空白，重复文档保留原始下标", async () => {
    const rows: Record<string, number[]> = { 图片: [1, 0], 相册: [4, 3], 新闻: [0, 1], 其他: [-1, 0] };
    const provider = fake(async (texts, kind) => kind === "query"
      ? success([2, 0]) : success(...texts.map((text) => rows[text])));
    const docs = ["相册", "  ", "新闻", "图片", "其他", "图片"] as const;
    expect(await semanticRanks("照片", docs, provider)).toEqual([3, 5, 0]);
    expect(provider.embed).toHaveBeenCalledWith(["相册", "新闻", "图片", "其他"], "passage", expect.any(AbortSignal));
  });

  it("空输入和预取消不启动嵌入", async () => {
    const provider = fake(async () => success([1, 0]));
    expect(await semanticRanks(" ", ["文档"], provider)).toEqual([]);
    expect(await semanticRanks("查询", ["\n"], provider)).toEqual([]);
    expect(await semanticRanks("查询", ["文档"], provider, AbortSignal.abort())).toEqual([]);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it("低分或背景相似度普遍偏高且无突出候选时不强行召回", async () => {
    const provider = fake(async (texts, kind) => kind === "query" ? success([1, 0])
      : success(...texts.map((text) => [Number(text), Math.sqrt(1 - Number(text) ** 2)])));
    expect(await semanticRanks("问", ["0.13", "0.01", "-0.4"], provider)).toEqual([]);
    expect(await semanticRanks("问", ["0.783", "0.78", "0.79"], provider)).toEqual([]);
    const unrelated = Array.from({ length: 100 }, (_, i) => String(0.75 + i / 1000));
    expect(await semanticRanks("问", unrelated, provider)).toEqual([]);
    expect((await semanticRanks("问", [...unrelated, "0.98"], provider))[0]).toBe(100);
  });

  it("跨问句、顺序和子集增量复用，同名但不同实例隔离，问句和文档分开编码", async () => {
    const first = fake(async (texts) => success(...texts.map((text) => text === "甲" ? [1, 0] : [0, 1])));
    const other = fake(async (texts, kind) => kind === "query" ? success([1, 0])
      : success(...texts.map((text) => text === "甲" ? [0, 1] : [1, 0])));
    expect(await semanticRanks("甲", ["甲", "乙"], first)).toEqual([0]);
    expect(await semanticRanks("乙", ["乙", "丙", "甲"], first)).toEqual([0, 1]);
    expect(await semanticRanks("甲", ["甲"], first)).toEqual([0]);
    const calls = first.embed.mock.calls.filter(([, kind]) => kind === "passage");
    expect(calls.map(([texts]) => texts)).toEqual([["甲", "乙"], ["丙"]]);
    expect(await semanticRanks("甲", ["甲", "乙"], other)).toEqual([1]);
  });

  it("缓存满后淘汰冷文档，保留最近访问的条目", async () => {
    const provider = fake(async (texts) => success(...texts.map(() => [1, 0])));
    const docs = Array.from({ length: 2048 }, (_, i) => String(i));
    await semanticRanks("查询", docs, provider);
    await semanticRanks("查询", ["0", "新增"], provider);
    await semanticRanks("查询", ["0", "1", "新增"], provider);
    const calls = provider.embed.mock.calls.filter(([, kind]) => kind === "passage");
    expect(calls.slice(1).map(([texts]) => texts)).toEqual([["新增"], ["1"]]);
  });

  it("并发问句共享重叠文档，取消一方不打断仍在使用的批次", async () => {
    const pending = gate();
    const provider = fake(async (texts) => {
      await pending.wait;
      return success(...texts.map((text) => text === "乙" ? [0, 1] : [1, 0]));
    });
    const controller = new AbortController();
    const first = semanticRanks("照片", ["甲", "乙"], provider, controller.signal);
    const same = semanticRanks("照片", ["乙", "甲"], provider);
    const different = semanticRanks("相册", ["乙", "丙"], provider);
    controller.abort();
    expect(await first).toEqual([]);
    expect(provider.embed.mock.calls.every(([, , signal]) => !signal?.aborted)).toBe(true);
    expect(provider.embed.mock.calls.map(([texts]) => texts)).toEqual([["照片"], ["甲", "乙"], ["相册"], ["丙"]]);
    pending.open();
    expect(await same).toEqual([1]);
    expect(await different).toEqual([1]);
  });

  it("最后一个调用者取消后立即重试，忽略不响应取消的旧结果", async () => {
    const pending = gate();
    const provider = fake(async () => success([1, 0]));
    provider.embed.mockImplementationOnce(async () => { await pending.wait; throw new Error("迟到异常"); });
    provider.embed.mockImplementationOnce(async () => { await pending.wait; return success([0, 1]); });
    const controller = new AbortController();
    const first = semanticRanks("问", ["答"], provider, controller.signal);
    controller.abort();
    expect(await first).toEqual([]);
    expect(provider.embed.mock.calls.every(([, , signal]) => signal?.aborted)).toBe(true);
    expect(await semanticRanks("问", ["答"], provider)).toEqual([0]);
    pending.open();
    await pending.wait;
    expect(await semanticRanks("新问", ["答"], provider)).toEqual([0]);
    expect(provider.embed).toHaveBeenCalledTimes(5);
  });

  it.each<EmbedResult>([
    { ok: false, error: { kind: "network", message: "不可用" } },
    success(), success([0, 0]), success([NaN, 1]), success([1]),
    { ok: true, vectors: [new Float32Array([1])], dim: 1 },
  ])("文档嵌入失败或非法时降级，下次可重试（%#）", async (failure) => {
    let fail = true;
    const provider = fake(async (_, kind) => kind === "passage" && fail ? failure : success([1, 0]));
    expect(await semanticRanks("问", ["答"], provider)).toEqual([]);
    fail = false;
    expect(await semanticRanks("问", ["答"], provider)).toEqual([0]);
  });

  it("问句嵌入异常时不等待未完成的文档批次", async () => {
    const pending = gate();
    const provider = fake(async (_, kind) => {
      if (kind === "query") throw new Error("失败");
      await pending.wait;
      return success([1, 0]);
    });
    expect(await semanticRanks("问", ["答"], provider)).toEqual([]);
    expect(provider.embed.mock.calls[1][2]?.aborted).toBe(true);
    pending.open();
  });
});
