import { describe, expect, it } from "vitest";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";

describe("FakeEmbeddingProvider", () => {
  it("向量顺序与入参一致，且记录调用", async () => {
    const p = new FakeEmbeddingProvider(4);
    const r = await p.embed(["a", "b"], "passage");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.vectors).toHaveLength(2);
    expect(p.calls).toEqual([["a", "b"]]);
    expect(await p.dim()).toBe(4);
  });

  it("fail 模式返回结构化错误而不抛异常", async () => {
    const p = new FakeEmbeddingProvider(4, true);
    const r = await p.embed(["x"], "query");
    expect(r.ok).toBe(false);
    expect((await p.probe()).ok).toBe(false);
  });
});
