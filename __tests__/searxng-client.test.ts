import { afterEach, describe, expect, it, vi } from "vitest";
import { searchSearxng } from "../src/search/searxng.js";
import { makeFetchStub, responseWithStream } from "./helpers/network.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 构造包含多条候选及 answers/corrections 等元数据的完整 SearXNG 单页响应。 */
function searxngPayload() {
  return {
    query: "origin query",
    results: [
      {
        url: "https://source.example/1",
        title: "Source Order 1",
        content: "first",
        engine: "mock",
        score: 0.9,
      },
      {
        url: "https://source.example/2",
        title: "Source Order 2",
        content: "second",
        engine: "mock",
        score: 0.8,
      },
      {
        url: "https://source.example/3",
        title: "Source Order 3",
        content: "third",
        engine: "mock",
        score: 0.7,
      },
      {
        url: "https://source.example/4",
        title: "Source Order 4",
        content: "fourth",
        engine: "mock",
        score: 0.6,
      },
    ],
    answers: [{ answer: "raw answer", url: "https://answer.example", template: "mock" }],
    corrections: ["corrected query"],
    suggestions: ["suggested query"],
    infoboxes: [
      {
        infobox: "mock",
        content: "raw infobox",
        urls: [{ title: "info", url: "https://info.example" }],
      },
    ],
    unresponsive_engines: [["mock", "timeout"]],
  };
}

function stubSearxngJson(payload: unknown) {
  const stub = makeFetchStub((_url, init) =>
    responseWithStream(init.signal, {
      headers: { "Content-Type": "application/json" },
      chunks: [{ text: JSON.stringify(payload) }],
    }),
  );
  vi.stubGlobal("fetch", stub.fetch);
  return stub;
}

describe("searchSearxng page 召回与原始元数据", () => {
  it("未传 recallLimit 时不补默认截取，保留完整单页候选与元数据", async () => {
    const payload = searxngPayload();
    const stub = stubSearxngJson(payload);

    const result = await searchSearxng("http://searx.test", 500, { query: "origin query" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.results.map((item) => item.title)).toEqual([
      "Source Order 1",
      "Source Order 2",
      "Source Order 3",
      "Source Order 4",
    ]);
    expect(result.data.answers).toEqual(payload.answers);
    expect(result.data.corrections).toEqual(payload.corrections);
    expect(result.data.suggestions).toEqual(payload.suggestions);
    expect(result.data.infoboxes).toEqual(payload.infoboxes);
    expect(result.data.unresponsive_engines).toEqual(payload.unresponsive_engines);
    expect(stub.calls).toHaveLength(1);
    const url = new URL(stub.calls[0]!.url);
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: "origin query", format: "json" });
  });

  it("显式 recallLimit 仅在本地按源内顺序截取单页候选：远端原始 4 条，本地 2 条", async () => {
    const payload = searxngPayload();
    const stub = stubSearxngJson(payload);

    const result = await searchSearxng("http://searx.test", 500, {
      query: "origin query",
      recallLimit: 2,
      categories: "general",
      engines: "mock",
      language: "zh-CN",
      safeSearch: "1",
      pageno: 2,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 远端响应原始 4 条；本地候选按源内顺序截取为前 2 条。
    expect(payload.results).toHaveLength(4);
    expect(result.data.results).toHaveLength(2);
    expect(result.data.results.map((item) => item.title)).toEqual(["Source Order 1", "Source Order 2"]);
    // answers/corrections/suggestions/infoboxes/unresponsive_engines 等原始元数据完整保留。
    expect(result.data.answers).toEqual(payload.answers);
    expect(result.data.corrections).toEqual(payload.corrections);
    expect(result.data.suggestions).toEqual(payload.suggestions);
    expect(result.data.infoboxes).toEqual(payload.infoboxes);
    expect(result.data.unresponsive_engines).toEqual(payload.unresponsive_engines);
    // 不追加请求/翻页，也不向 SearXNG 发送其不支持的召回数量参数。
    expect(stub.calls).toHaveLength(1);
    const url = new URL(stub.calls[0]!.url);
    expect([...url.searchParams.keys()].sort()).toEqual(
      ["q", "format", "categories", "engines", "language", "pageno", "safesearch"].sort(),
    );
    expect(url.searchParams.get("pageno")).toBe("2");
    expect(url.searchParams.get("recallLimit")).toBeNull();
    expect(url.searchParams.get("recall_limit")).toBeNull();
    expect(url.searchParams.get("limit")).toBeNull();
    expect(url.searchParams.get("num_results")).toBeNull();
  });

  it("recallLimit 超过单页候选数或为小数时按归一化结果截取，不新增请求", async () => {
    const payload = searxngPayload();
    const stub = stubSearxngJson(payload);

    const larger = await searchSearxng("http://searx.test", 500, { query: "q", recallLimit: 10 });
    expect(larger.ok).toBe(true);
    if (larger.ok) expect(larger.data.results).toHaveLength(4);

    const fractional = await searchSearxng("http://searx.test", 500, { query: "q", recallLimit: 2.9 });
    expect(fractional.ok).toBe(true);
    if (fractional.ok) {
      expect(fractional.data.results.map((item) => item.title)).toEqual(["Source Order 1", "Source Order 2"]);
    }
    expect(stub.calls).toHaveLength(2);
    for (const call of stub.calls) {
      const url = new URL(call.url);
      expect(url.searchParams.has("pageno")).toBe(false);
      expect(url.searchParams.has("recall_limit")).toBe(false);
    }
  });

  it("保留已有商业引擎范围校验：即使传入 recallLimit 也直接拒绝且不发起网络请求", async () => {
    const stub = stubSearxngJson(searxngPayload());

    const result = await searchSearxng("http://searx.test", 500, {
      query: "q",
      engines: "tavily",
      recallLimit: 2,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("invalid");
      expect(result.error.message).toContain("商业引擎已退出 SearXNG");
    }
    expect(stub.calls).toHaveLength(0);
  });
});
