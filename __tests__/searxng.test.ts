import { afterEach, describe, expect, it, vi } from "vitest";
import { createSearxngRuntime } from "../src/engines/providers/searxng.js";
import type { EngineProviderContext } from "../src/engines/provider.js";
import { Logger } from "../src/logger.js";
import { makeFetchStub, responseWithStream } from "./helpers/network.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubJson(payload: unknown) {
  const stub = makeFetchStub((_url, init) =>
    responseWithStream(init.signal, {
      headers: { "Content-Type": "application/json" },
      chunks: [{ text: JSON.stringify(payload) }],
    }),
  );
  vi.stubGlobal("fetch", stub.fetch);
  return stub;
}

function context(logger?: Logger): EngineProviderContext {
  return { config: {}, secrets: {}, ...(logger ? { logger } : {}) };
}

type SearxngOutcome = Awaited<ReturnType<ReturnType<typeof createSearxngRuntime>["search"]>>;
type SearxngSuccess = Extract<SearxngOutcome, { ok: true }>;

function expectMalformedResults(result: SearxngSuccess): void {
  expect(result.results.map((item) => item.ref)).toEqual([
    "web@https://ok.example/a",
    "web@https://img.example/b",
  ]);
}

function expectMalformedEngines(result: SearxngSuccess): void {
  expect(result.display?.items?.map((item) => item?.engines ?? [])).toEqual([[], []]);
}

function expectMalformedDisplayItem(result: SearxngSuccess): void {
  expect(result.display?.items?.[0]).not.toHaveProperty("imgSrc");
  expect(result.display?.items?.[0]).not.toHaveProperty("imgFormat");
}

function expectMalformedMetadataAbsent(result: SearxngSuccess): void {
  expect(result.display?.answers).toBeUndefined();
  expect(result.display?.corrections).toBeUndefined();
  expect(result.display?.suggestions).toBeUndefined();
  expect(result.display?.infoboxes).toBeUndefined();
}

function displayItem(result: SearxngSuccess, index: number) {
  return result.display?.items?.[index];
}

function expectImageFallbackDisplay(result: SearxngSuccess): void {
  expect(displayItem(result, 2)).toMatchObject({
    title: "Thumb Fallback",
    thumbnailSrc: "https://img.example/thumb.jpg",
  });
  expect(displayItem(result, 2)).not.toHaveProperty("imgSrc");
  expect(displayItem(result, 3)).toMatchObject({
    title: "Bad Img Fallback",
    thumbnailSrc: "https://img.example/fallback.jpg",
  });
  expect(displayItem(result, 3)).not.toHaveProperty("imgSrc");
  expect(displayItem(result, 4)).not.toHaveProperty("imgSrc");
  expect(displayItem(result, 4)).not.toHaveProperty("thumbnailSrc");
}

describe("createSearxngRuntime", () => {
  it("按 input 限定范围发送 categories/engines，使用统一调用 query/recallLimit/signal", async () => {
    const stub = stubJson({ results: [] });
    const seen: string[][][] = [];
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      language: "zh-CN",
      safeSearch: "1",
      categories: "news,general",
      onEngines: (labels) => seen.push(labels),
    });
    expect(runtime.kind).toBe("search");

    const controller = new AbortController();
    const result = await runtime.search(
      "actual query",
      { categories: ["images"], recallLimit: 2, signal: controller.signal },
      context(),
    );
    expect(result.ok).toBe(true);
    expect(seen).toEqual([[]]);
    expect(stub.calls).toHaveLength(1);
    const url = new URL(stub.calls[0]!.url);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: "actual query",
      format: "json",
      language: "zh-CN",
      safesearch: "1",
      categories: "news,general",
    });
  });

  it("显式 engines 时不额外发送 categories", async () => {
    const stub = stubJson({ results: [] });
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      engines: "bing",
      onEngines: () => {},
    });
    await runtime.search("q", { categories: ["news"], signal: new AbortController().signal }, context());
    const url = new URL(stub.calls[0]!.url);
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: "q", format: "json", engines: "bing" });
  });

  it("原生命名转 camel，保留图片告示与 answers/corrections/suggestions/infoboxes，真实引擎同序回调", async () => {
    const payload = {
      results: [
        {
          url: "https://img.example/page",
          title: "Pic",
          content: "desc",
          engine: "tineye",
          score: 0.7,
          img_src: "https://img.example/pic.jpg",
          thumbnail_src: "https://img.example/thumb.jpg",
          width: "1280",
          height: 720,
          format: "jpeg",
          source: "Example",
          publishedDate: "2025-01-02T00:00:00Z",
        },
        {
          url: "https://n.example/page",
          title: "No Image",
          engine: "bing",
          engines: ["bing", "duckduckgo"],
          width: 100,
          height: 200,
          format: "png",
        },
        {
          url: "https://override.example/page",
          title: "Override",
          engine: "bing",
          img_src: "https://override.example/pic.jpg",
          resolution: "1920 x 1080",
          img_format: "webp",
          width: 10,
          height: 10,
          format: "jpg",
        },
      ],
      answers: [
        "plain answer",
        { answer: "structured", url: "https://answer.example", template: "x" },
      ],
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
    stubJson(payload);
    const seen: string[][][] = [];
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      onEngines: (labels) => seen.push(labels),
    });

    const result = await runtime.search(
      "q",
      { categories: ["images"], signal: new AbortController().signal },
      context(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results).toEqual([
      {
        ref: "web@https://img.example/page",
        text: "Pic desc",
        key: "web@image:https://img.example/pic.jpg",
        score: 0.7,
      },
      {
        ref: "web@https://n.example/page",
        text: "No Image",
      },
      {
        ref: "web@https://override.example/page",
        text: "Override",
        key: "web@image:https://override.example/pic.jpg",
      },
    ]);
    expect(result.display?.items).toEqual([
      {
        title: "Pic",
        content: "desc",
        engines: ["tineye"],
        publishedDate: "2025-01-02T00:00:00Z",
        imgSrc: "https://img.example/pic.jpg",
        thumbnailSrc: "https://img.example/thumb.jpg",
        resolution: "1280 x 720",
        imgFormat: "jpeg",
        imgSource: "Example",
      },
      {
        title: "No Image",
        content: "",
        engines: ["bing", "duckduckgo"],
      },
      {
        title: "Override",
        content: "",
        engines: ["bing"],
        imgSrc: "https://override.example/pic.jpg",
        resolution: "1920 x 1080",
        imgFormat: "webp",
      },
    ]);
    expect(seen).toEqual([[["tineye"], ["bing", "duckduckgo"], ["bing"]]]);
    expect(result.display?.answers).toEqual(payload.answers);
    expect(result.display?.corrections).toEqual(payload.corrections);
    expect(result.display?.suggestions).toEqual(payload.suggestions);
    expect(result.display?.infoboxes).toEqual(payload.infoboxes);
  });

  it("同页不同 img_src 按原始图片身份生成独立 key；缩略图兜底与无效链接回退", async () => {
    stubJson({
      results: [
        {
          url: "https://same.example/page",
          title: "Image One",
          img_src: "https://img.example/one.jpg?utm_source=a#x",
          thumbnail_src: "https://img.example/one-thumb.jpg",
          engine: "bing",
        },
        {
          url: "https://same.example/page",
          title: "Image Two",
          img_src: "https://img.example/two.jpg",
          thumbnail_src: "https://img.example/two-thumb.jpg",
          engine: "bing",
        },
        {
          url: "https://thumb.example/page",
          title: "Thumb Fallback",
          img_src: 42,
          thumbnail_src: "https://img.example/thumb.jpg",
          engine: "bing",
        },
        {
          url: "https://invalid-src.example/page",
          title: "Bad Img Fallback",
          img_src: "javascript:alert(1)",
          thumbnail_src: "https://img.example/fallback.jpg",
          engine: "bing",
        },
        {
          url: "https://invalid-both.example/page",
          title: "Invalid Images",
          img_src: "ftp://bad.example/x.jpg",
          thumbnail_src: "javascript:alert(2)",
          engine: "bing",
        },
        {
          url: "javascript:alert(3)",
          title: "Image Ref Fallback",
          img_src: "https://img.example/ref.jpg",
          engine: "bing",
        },
        {
          url: "https://invalid-both.example/page",
          title: "",
          img_src: "not a url",
          thumbnail_src: "ftp://bad.example/y.jpg",
          engine: "bing",
        },
      ],
    });
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      onEngines: () => {},
    });

    const result = await runtime.search(
      "q",
      { categories: ["images"], signal: new AbortController().signal },
      context(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results).toEqual([
      {
        ref: "web@https://same.example/page",
        text: "Image One",
        key: "web@image:https://img.example/one.jpg",
      },
      {
        ref: "web@https://same.example/page",
        text: "Image Two",
        key: "web@image:https://img.example/two.jpg",
      },
      {
        ref: "web@https://thumb.example/page",
        text: "Thumb Fallback",
        key: "web@image:https://img.example/thumb.jpg",
      },
      {
        ref: "web@https://invalid-src.example/page",
        text: "Bad Img Fallback",
        key: "web@image:https://img.example/fallback.jpg",
      },
      {
        ref: "web@https://invalid-both.example/page",
        text: "Invalid Images",
      },
      {
        ref: "web@https://img.example/ref.jpg",
        text: "Image Ref Fallback",
        key: "web@image:https://img.example/ref.jpg",
      },
    ]);
    expectImageFallbackDisplay(result);
  });

  it("通用/新闻网页配图不改页面身份且不冒充图片主体；上游图片类型仍识别", async () => {
    stubJson({
      results: [
        {
          url: "https://news.example/a",
          title: "News A",
          content: "a",
          engine: "bing",
          img_src: "https://img.example/shared.jpg",
          thumbnail_src: "https://img.example/shared-thumb.jpg",
        },
        {
          url: "https://news.example/b",
          title: "News B",
          content: "b",
          engine: "bing",
          img_src: "https://img.example/shared.jpg",
        },
        {
          url: "https://news.example/a",
          title: "News A Duplicate",
          content: "dup",
          engine: "bing",
        },
        {
          url: "https://typed.example/template",
          title: "Template Image",
          template: "images.html",
          img_src: "https://img.example/template.jpg",
          engine: "bing",
        },
        {
          url: "https://typed.example/category",
          title: "Category Image",
          category: "images",
          img_src: "https://img.example/category.jpg",
          engine: "bing",
        },
      ],
    });
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      onEngines: () => {},
    });
    const result = await runtime.search(
      "q",
      { categories: ["news"], signal: new AbortController().signal },
      context(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const results = result.results;
    const items = result.display!.items!;
    expect(results).toEqual([
      { ref: "web@https://news.example/a", text: "News A a" },
      { ref: "web@https://news.example/b", text: "News B b" },
      { ref: "web@https://news.example/a", text: "News A Duplicate dup" },
      {
        ref: "web@https://typed.example/template",
        text: "Template Image",
        key: "web@image:https://img.example/template.jpg",
      },
      {
        ref: "web@https://typed.example/category",
        text: "Category Image",
        key: "web@image:https://img.example/category.jpg",
      },
    ]);
    expect(items[0]).toEqual({ title: "News A", content: "a", engines: ["bing"] });
    expect(items[1]).toEqual({ title: "News B", content: "b", engines: ["bing"] });
    expect(items[2]).toEqual({
      title: "News A Duplicate",
      content: "dup",
      engines: ["bing"],
    });
    expect(items[3]).toMatchObject({ imgSrc: "https://img.example/template.jpg" });
    expect(items[4]).toMatchObject({ imgSrc: "https://img.example/category.jpg" });
  });

  it("实际调度类别为反图或自定义反图能力时按图片主对象生成 key", async () => {
    stubJson({
      results: [
        {
          url: "https://rev.example/a",
          title: "Reverse A",
          img_src: "https://img.example/rev-a.jpg",
          engine: "tineye",
        },
        {
          url: "https://rev.example/b",
          title: "Reverse B",
          img_src: "https://img.example/rev-b.jpg",
          engine: "tineye",
        },
      ],
    });
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      onEngines: () => {},
    });
    const customContext: EngineProviderContext = {
      config: { search: { reverse_image: { category: "image_search" } } },
      secrets: {},
    };
    const custom = await runtime.search(
      "q",
      { categories: ["image_search"], signal: new AbortController().signal },
      customContext,
    );
    expect(custom.ok).toBe(true);
    if (!custom.ok) return;
    expect(custom.results.map((item) => item.key)).toEqual([
      "web@image:https://img.example/rev-a.jpg",
      "web@image:https://img.example/rev-b.jpg",
    ]);
    const standard = await runtime.search(
      "q",
      { categories: ["search_by_image"], signal: new AbortController().signal },
      context(),
    );
    expect(standard.ok).toBe(true);
    if (!standard.ok) return;
    expect(standard.results.map((item) => item.key)).toEqual([
      "web@image:https://img.example/rev-a.jpg",
      "web@image:https://img.example/rev-b.jpg",
    ]);
  });

  it("过滤已退出的商业引擎结果并发出警告", async () => {
    stubJson({
      results: [
        { url: "https://retired.example/a", title: "Retired", engine: "exaapi" },
        { url: "https://retired.example/b", title: "Retired List", engines: ["tavily"] },
        { url: "https://ok.example/a", title: "Kept", engine: "bing" },
      ],
    });
    const warnings: string[] = [];
    const logger = new Logger("error");
    logger.warn = (message: string) => warnings.push(message);
    const seen: string[][][] = [];
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      onEngines: (labels) => seen.push(labels),
    });
    const result = await runtime.search(
      "q",
      { categories: ["general"], signal: new AbortController().signal },
      context(logger),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results.map((item) => item.ref)).toEqual(["web@https://ok.example/a"]);
    expect(seen).toEqual([[["bing"]]]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("已退出的商业引擎");
  });

  it("非法与已退出条目过滤后，权重引擎标签仍按有效候选原始序号对齐", async () => {
    stubJson({
      results: [
        null,
        { url: "javascript:alert(1)", title: "Bad", engine: "bad-eng" },
        { url: "https://ok.example/a", title: "OK A", engine: "good-a" },
        { url: "https://retired.example/a", title: "Retired", engine: "exaapi" },
        { url: "https://missing-title.example/a", content: "no title", engine: "missing-eng" },
        {
          url: "https://ok.example/b",
          title: "OK B",
          engine: "good-b",
          engines: ["good-b", "good-c"],
        },
      ],
    });
    const seen: string[][][] = [];
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      onEngines: (labels) => seen.push(labels),
    });
    const result = await runtime.search(
      "q",
      { categories: ["general"], signal: new AbortController().signal },
      context(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results.map((item) => item.ref)).toEqual([
      "web@https://ok.example/a",
      "web@https://ok.example/b",
    ]);
    expect(seen).toEqual([[["good-a"], ["good-b", "good-c"]]]);
  });

  it("权重引擎标签来自原始标签且与展示数组相互独立", async () => {
    stubJson({
      results: [
        {
          url: "https://a.example/1",
          title: "A",
          engine: "orig-a",
          engines: ["orig-a", "extra"],
        },
        { url: "https://b.example/2", title: "B", engine: "orig-b" },
      ],
    });
    const seen: string[][][] = [];
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      onEngines: (labels) => seen.push(labels),
    });
    const result = await runtime.search(
      "q",
      { categories: ["general"], signal: new AbortController().signal },
      context(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const labels = seen[0]!;
    const items = result.display!.items!;
    expect(labels).toEqual([["orig-a", "extra"], ["orig-b"]]);
    expect(items.map((item) => item?.engines ?? [])).toEqual(labels);
    expect(labels[0]).not.toBe(items[0]?.engines);
    expect(labels[1]).not.toBe(items[1]?.engines);
    items[0]!.engines!.push("display-forged");
    expect(labels[0]).toEqual(["orig-a", "extra"]);
    labels[1]!.push("label-forged");
    expect(items[1]!.engines).toEqual(["orig-b"]);
  });

  it("安全处理畸形响应字段与原生展示元数据", async () => {
    stubJson({
      results: [
        null,
        123,
        {},
        { url: "not a url", title: "Bad URL" },
        { url: "javascript:alert(1)", title: "Bad Proto" },
        {
          url: "https://ok.example/a",
          title: "OK",
          img_src: 123,
          thumbnail_src: {},
          width: "x",
          height: null,
          score: "0.5",
          engine: 7,
          engines: "bad",
          imgSrc: "https://ignored.example/pic.jpg",
          imgFormat: "png",
        },
        { url: "https://img.example/b", img_src: "https://img.example/b.jpg", thumbnail_src: "https://img.example/b.jpg" },
      ],
      answers: "not an array",
      corrections: 42,
      suggestions: { nope: true },
      infoboxes: null,
    });
    const seen: string[][][] = [];
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      onEngines: (labels) => seen.push(labels),
    });
    const result = await runtime.search(
      "q",
      { categories: ["images"], signal: new AbortController().signal },
      context(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expectMalformedResults(result);
    expectMalformedEngines(result);
    expectMalformedDisplayItem(result);
    expect(seen).toEqual([[[], []]]);
    expectMalformedMetadataAbsent(result);
  });

  it("错误映射保持既有分类与可重试语义", async () => {
    const runtime = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      onEngines: () => {},
    });
    vi.stubGlobal(
      "fetch",
      makeFetchStub(() => new Response("nope", { status: 503 })).fetch,
    );
    const http = await runtime.search(
      "q",
      { categories: ["general"], signal: new AbortController().signal },
      context(),
    );
    expect(http).toMatchObject({
      ok: false,
      error: { kind: "api", status: 503, retryable: true },
    });

    const controller = new AbortController();
    controller.abort();
    const timedOut = await runtime.search(
      "q",
      { categories: ["general"], signal: controller.signal },
      context(),
    );
    expect(timedOut).toMatchObject({
      ok: false,
      error: { kind: "timeout", retryable: true },
    });

    const retired = createSearxngRuntime({
      url: "http://searx.test",
      timeoutMs: 500,
      engines: "tavily",
      onEngines: () => {},
    });
    const invalid = await retired.search(
      "q",
      { categories: ["general"], signal: new AbortController().signal },
      context(),
    );
    expect(invalid).toMatchObject({
      ok: false,
      error: { kind: "invalid", retryable: false },
    });
  });
});
