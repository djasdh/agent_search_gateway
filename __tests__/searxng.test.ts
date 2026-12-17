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
      { categories: ["general"], signal: new AbortController().signal },
      context(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results).toEqual([
      {
        ref: "web@https://img.example/page",
        text: "Pic desc",
        score: 0.7,
      },
      {
        ref: "web@https://n.example/page",
        text: "No Image",
      },
      {
        ref: "web@https://override.example/page",
        text: "Override",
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
      { categories: ["general"], signal: new AbortController().signal },
      context(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results.map((item) => item.ref)).toEqual([
      "web@https://ok.example/a",
      "web@https://img.example/b",
    ]);
    expect(result.display?.items?.map((item) => item?.engines ?? [])).toEqual([[], []]);
    expect(result.display?.items?.[0]).not.toHaveProperty("imgSrc");
    expect(result.display?.items?.[0]).not.toHaveProperty("imgFormat");
    expect(seen).toEqual([[[], []]]);
    expect(result.display?.answers).toBeUndefined();
    expect(result.display?.corrections).toBeUndefined();
    expect(result.display?.suggestions).toBeUndefined();
    expect(result.display?.infoboxes).toBeUndefined();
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
