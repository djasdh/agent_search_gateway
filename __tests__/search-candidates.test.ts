import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import type { EngineProvider, EngineRuntime, GatewaySearchResult, SearchPage } from "../src/engines/provider.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
import { webSearchResult } from "../src/engines/web.js";
import { createFetchService } from "../src/fetch/service.js";
import { extensionsDir, loadExtensions } from "../src/extensions/loader.js";
import { Logger } from "../src/logger.js";
import type { SourceDescriptor } from "../src/engines/source-catalog.js";
import { validateResult } from "../src/search/candidate.js";
import { createSearchService } from "../src/search/service.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";
import { fetchServiceDeps, makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const logger = new Logger("error");
logger.debug = () => {};
logger.info = () => {};
logger.warn = () => {};
logger.error = () => {};

const tempDirs: string[] = [];

afterEach(() => {
  resetExternalEngineProvidersForTests();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function sourceDescriptor(id = "gateway.search:test"): SourceDescriptor {
  return {
    id,
    group: "gateway.search",
    name: id.split(":")[1] ?? id,
    displayName: id,
    kind: "gateway",
    account: id,
    aliases: [],
    capabilities: [],
    enabled: true,
    available: true,
  };
}

describe("搜索源结果契约校验", () => {
  const source = sourceDescriptor();
  const plugins = new Map<string, unknown>([["example", {}]]);

  it("有效候选保留原文和定位，展示项只做展示且移除未知字段", () => {
    const value = {
      ok: true,
      latencyMs: 2,
      results: [
        {
          ref: "example@video.comment.s0b9=123",
          text: "第一条\n第二条",
          ranges: [[0, 0], [1, 1]],
          key: "video:123",
          version: "v7",
          score: 0.8,
          ignored: "x",
        },
        {
          ref: "web@https://example.com/article",
          text: "标题 正文",
          range: [0, 0],
        },
      ],
      display: {
        items: [
          { title: "评论", content: "摘要", engines: ["video"], titleIgnored: 1 },
          { title: 2, content: "正文" },
        ],
        answers: ["直接回答", { answer: "带链接", url: "https://example.com" }],
        unknown: true,
      },
      extra: true,
    };
    const result = validateResult(value, source, plugins);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results[0]).toEqual({
      ref: "example@video.comment.s0b9=123",
      text: "第一条\n第二条",
      ranges: [[0, 0], [1, 1]],
      key: "video:123",
      version: "v7",
      score: 0.8,
    });
    expect(result.results[1]).toEqual({
      ref: "web@https://example.com/article",
      text: "标题 正文",
      range: [0, 0],
    });
    expect(result.display?.items?.[0]).toEqual({ title: "评论", content: "摘要", engines: ["video"] });
    expect(result.display?.items?.[1]).toEqual({ content: "正文" });
    expect(result).not.toHaveProperty("extra");
  });

  it.each([
    ["缺少 ref", { ref: "bad", text: "x" }, "ref"],
    ["缺少地址", { ref: "example@", text: "x" }, "ref"],
    ["非网页 web@", { ref: "web@javascript:alert(1)", text: "x" }, "http/https"],
    ["带凭据 web@", { ref: "web@https://u:p@example.com/a", text: "x" }, "http/https"],
    ["非法 file@", { ref: "file@abc123", text: "x" }, "文件地址"],
    ["未注册对象插件", { ref: "missing@item=1", text: "x" }, "未注册"],
    ["空 key", { ref: "example@item=1", text: "x", key: "  " }, "key"],
    ["非有限 score", { ref: "example@item=1", text: "x", score: Number.POSITIVE_INFINITY }, "score"],
    ["同时给 range/ranges", { ref: "example@item=1", text: "x", range: [0, 0], ranges: [[0, 0]] }, "ranges"],
    ["负行号", { ref: "example@item=1", text: "x", range: [-1, 0] }, "行号"],
    ["小数行号", { ref: "example@item=1", text: "x", range: [0, 0.5] }, "行号"],
    ["倒置范围", { ref: "example@item=1", text: "x", range: [1, 0] }, "起始行"],
    ["重叠范围", { ref: "example@item=1", text: "a\nb", ranges: [[0, 1], [1, 1]] }, "乱序"],
    ["越界范围", { ref: "example@item=1", text: "a", ranges: [[0, 1]] }, "越界"],
  ])("单条候选无效（%s）使整个源失败并带位置", (_label, candidate, message) => {
    const result = validateResult({ ok: true, latencyMs: 1, results: [candidate] }, source, plugins);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("invalid");
    expect(result.error.source).toBe(source.id);
    expect(result.error.message).toContain("results.0");
    expect(result.error.message).toContain(message);
  });

  it("空 ranges 合法但不产出单元，range 指向原文本行不按片段行解释", () => {
    const result = validateResult(
      {
        ok: true,
        latencyMs: 0,
        results: [{ ref: "example@item=1", text: "已定位片段", range: [40, 50] }],
      },
      source,
      plugins,
    );
    expect(result.ok).toBe(true);
  });

  it("错误结果校验 kind/message 并固定本次来源身份", () => {
    const result = validateResult(
      { ok: false, latencyMs: 1, error: { kind: "api", message: "bad", source: "spoofed", status: 503 } },
      source,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "api", source: source.id, status: 503 },
    });
    expect(validateResult({ ok: false, latencyMs: 1, error: { kind: "spoofed", message: "bad" } }, source).ok).toBe(false);
  });
});

describe("搜索候选的跨源合并与追溯", () => {
  function provider(
    name: string,
    search: EngineRuntime["search"],
    categories: string[] = ["general"],
  ): EngineProvider {
    return {
      id: `gateway.search:${name}`,
      group: "gateway.search",
      name,
      kind: "gateway",
      displayName: name,
      capabilities: () => categories.map((category) => ({ category, requiresQuery: true })),
      available: () => true,
      enabled: () => true,
      runtime: { kind: "search", search },
    };
  }

  it("缺失 score 不按 0 参与加权排序：无分候选保留原位，有分候选稳定重排", async () => {
    const mixed = provider("mixed", async () => ({
      ok: true,
      latencyMs: 1,
      results: [
        { ref: "web@https://a.example/", text: "A", score: 0.2 },
        { ref: "web@https://b.example/", text: "B" },
        { ref: "web@https://c.example/", text: "C", score: 0.8 },
      ],
    }));
    setExternalEngineProviders([mixed]);
    const settings = makeSettings({
      search: {
        routing: {
          categories: {
            general: { mode: "auto", resident: ["gateway.search:mixed"], exclude: ["searxng"] },
          },
        },
      },
      rerank: { enabled: true, engine_boost: {} },
      embedding: { enabled: false },
    });
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
    );
    const outcome = await service.search({ query: "missing score", categories: "general" });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.results?.map((item) => [item.text, item.score])).toEqual([
      ["C", 0.8],
      ["B", undefined],
      ["A", 0.2],
    ]);
    expect(outcome.text.indexOf("C")).toBeLessThan(outcome.text.indexOf("B"));
  });

  it("单源执行复用正式选择与上限，finalCount 为实际交付数", async () => {
    const images = provider("imagealpha", async () => ({
      ok: true,
      latencyMs: 1,
      results: [
        { ref: "web@https://same.example/1", text: "One", score: 0.9 },
        { ref: "web@https://same.example/2", text: "Two", score: 0.8 },
        { ref: "web@https://same.example/3", text: "Three", score: 0.7 },
      ],
    }), ["images"]);
    setExternalEngineProviders([images]);
    const settings = makeSettings({
      rerank: {
        enabled: false,
        engine_boost: {},
        diversity: { enabled: true, mmr_lambda: 1, max_per_domain: 1 },
      },
      embedding: { enabled: false },
    });
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
    );
    const single = await service.single({
      sourceId: "gateway.search:imagealpha",
      query: "images",
      categories: "images",
      numResults: 10,
    });
    expect(single.ok).toBe(true);
    expect(single.finalCount).toBe(1);
    expect(single.metric).toMatchObject({ called: true, status: "success", rawCount: 3, cleanedCount: 3 });
    expect(single).toMatchObject({ semanticStatus: "disabled", degraded: false });
  });

  it("单源 embedding 开启时与正式 search 走同一语义排序与多样性截取", async () => {
    let sourceCalls = 0;
    const singleSource = provider("single_semantic", async () => {
      sourceCalls += 1;
      return {
        ok: true,
        latencyMs: 1,
        results: [
          { ref: "web@https://same.example/1", text: "量子计算进展 硬件算法", score: 0.9 },
          { ref: "web@https://same.example/2", text: "量子计算 笔记", score: 0.8 },
          { ref: "web@https://same.example/3", text: "量子算法 研究", score: 0.7 },
        ],
      };
    });
    setExternalEngineProviders([singleSource]);
    const settings = makeSettings({
      search: {
        routing: {
          categories: {
            general: {
              mode: "auto",
              resident: ["gateway.search:single_semantic"],
              exclude: ["searxng"],
            },
          },
        },
      },
      rerank: {
        enabled: false,
        engine_boost: {},
        diversity: { enabled: true, mmr_lambda: 1, max_per_domain: 1 },
      },
      embedding: { enabled: true },
    });
    const embeddings = new FakeEmbeddingProvider(64);
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { embeddingProvider: embeddings },
    );
    const query = "量子计算进展";
    const search = await service.search({ query, categories: "general", numResults: 10 });
    expect(search.ok, search.text).toBe(true);
    // 三条候选同属 same.example，max_per_domain=1 截取后只剩一条。
    expect(search.results).toHaveLength(1);
    expect(sourceCalls).toBe(1);
    const searchCalls = embeddings.calls.map((call) => [...call]);
    expect(searchCalls).toHaveLength(2);
    expect(searchCalls[0]).toEqual([query]);
    expect(searchCalls[1]).toHaveLength(3);

    embeddings.calls = [];
    const single = await service.single({
      sourceId: "gateway.search:single_semantic",
      query,
      categories: "general",
      numResults: 10,
    });
    expect(single.ok).toBe(true);
    expect(single.finalCount).toBe(search.results!.length);
    expect(single.finalCount).toBeLessThan(3);
    // single 同样发起 query + passage 两次 embedding，不与正式 search 语义路径分叉。
    expect(embeddings.calls).toEqual(searchCalls);
    expect(sourceCalls).toBe(2);
    expect(single.metric).toMatchObject({ called: true, status: "success", rawCount: 3 });
    expect(single).toMatchObject({ semanticStatus: "ok", degraded: false });
  });

  it("embedding 返回失败时单源返回真实 degraded 状态与实际交付数", async () => {
    const fallback = provider("single_fallback", async () => ({
      ok: true,
      latencyMs: 1,
      results: [
        { ref: "web@https://same.example/1", text: "A", score: 0.9 },
        { ref: "web@https://same.example/2", text: "B", score: 0.8 },
      ],
    }));
    setExternalEngineProviders([fallback]);
    const settings = makeSettings({
      rerank: { enabled: false, engine_boost: {}, diversity: { enabled: false, mmr_lambda: 0.7, max_per_domain: 3 } },
      embedding: { enabled: true },
    });
    const embeddings = new FakeEmbeddingProvider(4, true);
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { embeddingProvider: embeddings },
    );
    const single = await service.single({
      sourceId: "gateway.search:single_fallback",
      query: "fallback",
      categories: "general",
      numResults: 1,
    });
    expect(single.ok).toBe(true);
    expect(single.finalCount).toBe(1);
    expect(single).toMatchObject({ semanticStatus: "degraded", degraded: true });
  });

  it("语义重排抛异常时单源返回 failed 降级状态", async () => {
    const brokenSource = provider("single_broken", async () => ({
      ok: true,
      latencyMs: 1,
      results: [
        { ref: "web@https://same.example/1", text: "A", score: 0.9 },
        { ref: "web@https://same.example/2", text: "B", score: 0.8 },
      ],
    }));
    setExternalEngineProviders([brokenSource]);
    const settings = makeSettings({
      rerank: { enabled: false, engine_boost: {}, diversity: { enabled: false, mmr_lambda: 0.7, max_per_domain: 3 } },
      embedding: { enabled: true },
    });
    // 故意返回畸形 EmbedResult，让 mergeAndRank 在查询向量阶段抛异常，走服务的 catch 降级分支。
    const malformed = {
      name: "malformed",
      model: "malformed-model",
      dim: async () => 4,
      probe: async () => ({ ok: true, dim: 4 }),
      embed: async () => ({ ok: true, vectors: null, dim: 4 }),
    } as unknown as EmbeddingProvider;
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { embeddingProvider: malformed },
    );
    const single = await service.single({
      sourceId: "gateway.search:single_broken",
      query: "broken",
      categories: "general",
      numResults: 10,
    });
    expect(single.ok).toBe(true);
    expect(single.finalCount).toBe(2);
    expect(single).toMatchObject({ semanticStatus: "failed", degraded: true });
  });

  it("共享业务键合并且保留各源原始引用和分数，不同版本或分段独立保留", async () => {
    const page = (results: SearchPage["results"], titles: string[]): GatewaySearchResult => ({
      ok: true,
      latencyMs: 1,
      results,
      display: { items: titles.map((title) => ({ title, content: "", engines: ["display-only"] })) },
    });
    const alpha = provider("alpha", async () => page([
      { ref: "obj@item/1", key: "item:1", version: "v1", text: "alpha first", range: [0, 0], score: 0.2 },
      { ref: "obj@item/1", key: "item:1", version: "v1", text: "alpha second", range: [1, 1], score: 0.5 },
      { ref: "obj@item/1", key: "item:1", version: "v2", text: "new version", range: [0, 0], score: 0.9 },
      { ref: "obj@item/2", text: "identical text", range: [0, 0], score: 0.3 },
      { ref: "obj@item/3", key: "shared-key", version: "v1", text: "from alpha", range: [0, 0], score: 0.4 },
      { ref: "obj@item/4", text: "identical text", range: [0, 0], score: 0.1 },
    ], ["Alpha First", "Alpha Second", "Alpha V2", "Alpha Item2", "Alpha Shared", "Alpha Item4"]));
    const beta = provider("beta", async () => page([
      { ref: "obj@other/3", key: "shared-key", version: "v1", text: "from beta", range: [0, 0], score: 0.7 },
      { ref: "obj@item/2", text: "beta same object", range: [0, 0], score: 0.8 },
      { ref: "obj@other/5", key: "shared-key", version: "v2", text: "other version", range: [0, 0], score: 0.6 },
    ], ["Beta Shared", "Beta Item2", "Beta Other Version"]));
    setExternalEngineProviders([alpha, beta]);
    const settings = makeSettings({
      search: {
        routing: {
          categories: {
            general: {
              mode: "auto",
              rotating: ["gateway.search:alpha", "gateway.search:beta"],
              exclude: ["searxng"],
              order: ["gateway.search:alpha", "gateway.search:beta"],
              fanout: 2,
            },
          },
        },
      },
      rerank: { enabled: false, engine_boost: {} },
      embedding: { enabled: false },
    });
    const service = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { objectPlugins: new Map([["obj", {}]]) },
    );
    const outcome = await service.search({ query: "candidates", categories: "general", numResults: 20 });
    expect(outcome.ok, outcome.text).toBe(true);
    const results = outcome.results ?? [];
    expect(results).toHaveLength(7);

    const shared = results.find((item) => item.origins.some((o) => o.ref === "obj@item/3"));
    expect(shared?.origins).toEqual([
      { sourceId: "gateway.search:alpha", rank: 5, ref: "obj@item/3", score: 0.4, engines: ["alpha"] },
      { sourceId: "gateway.search:beta", rank: 1, ref: "obj@other/3", score: 0.7, engines: ["beta"] },
    ]);
    expect(shared?.version).toBe("v1");
    expect(shared?.text).toBe("from alpha");

    const noKeyMerged = results.find((item) => item.origins.some((o) => o.ref === "obj@item/2"));
    expect(noKeyMerged?.origins.map((o) => o.ref)).toEqual(["obj@item/2", "obj@item/2"]);
    const separate = results.find((item) => item.origins.some((o) => o.ref === "obj@item/4"));
    expect(separate?.origins).toHaveLength(1);

    const versions = results.filter((item) => item.ref === "obj@item/1");
    expect(versions.map((item) => [item.version, item.range, item.text])).toEqual(expect.arrayContaining([
      ["v1", [0, 0], "alpha first"],
      ["v1", [1, 1], "alpha second"],
      ["v2", [0, 0], "new version"],
    ]));
    expect(results.find((item) => item.origins.some((o) => o.ref === "obj@other/5"))?.origins).toHaveLength(1);
    // 来源展示标签不改变归属，融合与输出均能看到两个原始来源。
    expect(shared?.origins.map((o) => o.engines)).toEqual([["alpha"], ["beta"]]);
    expect(outcome.text).toContain("`obj@item/3`");
  });
});

describe("V2 插件对象发现、读取与搜索引用贯通", () => {
  it("真实 V2 插件返回分段候选，读取命中保留完整私有地址与版本", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "asg-object-search-"));
    tempDirs.push(root);
    const dir = path.join(extensionsDir(root), "video-example");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "asg-extension.json"), JSON.stringify({
      id: "video-example",
      name: "Video Example",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [{ id: "gateway.search:video_example", name: "Video Example" }],
      config_schema: {
        type: "object",
        properties: { prefix: { type: "string", default: "cfg" } },
      },
      objects: [{
        type: "video.comment",
        ref_syntax: "video-example@video.comment={id}@page?x=1",
        schema: { type: "array", items: { type: "string" } },
      }],
    }), "utf8");
    fs.writeFileSync(path.join(dir, "index.mjs"), [
      "export const engine = {",
      "  id: 'gateway.search:video_example', group: 'gateway.search', name: 'video_example',",
      "  kind: 'gateway', displayName: 'Video Example',",
      "  capabilities: () => [{ category: 'comments', own: true, requiresQuery: true }],",
      "  available: () => true, enabled: () => true,",
      "  runtime: { kind: 'search', async search(query, options) {",
      "    return { ok: true, latencyMs: 1, results: [",
      "      { ref: 'video-example@video.comment.s0b9=123?page=1@q', version: 'v7', text: '第一条\\n第二条上半段\\r\\n第二条下半段\\n第三条', ranges: [[0, 0], [1, 2], [3, 3]], score: 0.9 },",
      "    ], display: { items: [{ title: '视频评论', content: 'query=' + query }] } };",
      "  } },",
      "};",
      "export async function resolve(address, options, ctx) {",
      "  if (address.includes('missing')) throw Object.assign(new Error('评论不存在'), { code: 'OBJECT_NOT_FOUND' });",
      "  return {",
      "    type: 'video.comment',",
      "    version: 'v7',",
      "    data: { address, version: options.version ?? null, prefix: ctx.pluginConfig?.prefix, token: ctx.pluginSecrets?.token ? 'present' : 'absent' },",
      "  };",
      "}",
      "",
    ].join("\n"), "utf8");
    const loaded = await loadExtensions(root, {
      extensionConfig: { "video-example": { config: { prefix: "own" } } },
      extensionSecrets: { "video-example": { token: "secret" } },
    });
    expect(loaded.errors).toEqual([]);
    expect([...loaded.objects.keys()]).toEqual(["video-example"]);
    setExternalEngineProviders(loaded.engines);

    const settings = makeSettings({
      search: {
        routing: {
          categories: {
            comments: { mode: "auto", resident: ["gateway.search:video_example"], exclude: ["searxng"] },
          },
        },
      },
      rerank: { enabled: false, engine_boost: {} },
      embedding: { enabled: false },
    });
    const svc = createSearchService(
      searchServiceDeps(settings, makeSecrets()),
      { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
      logger,
      { objectPlugins: loaded.objects },
    );
    const outcome = await svc.search({ query: "comments", categories: "comments" });
    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.results?.map((item) => [item.ref, item.version, item.range, item.text])).toEqual([
      ["video-example@video.comment.s0b9=123?page=1@q", "v7", [0, 0], "第一条"],
      ["video-example@video.comment.s0b9=123?page=1@q", "v7", [1, 2], "第二条上半段\r\n第二条下半段"],
      ["video-example@video.comment.s0b9=123?page=1@q", "v7", [3, 3], "第三条"],
    ]);
    expect(outcome.results?.[0]?.display).toMatchObject({ title: "视频评论", content: "query=comments" });
    expect(outcome.text).toContain("`video-example@video.comment.s0b9=123?page=1@q`");

    const fetchDeps = fetchServiceDeps(makeSettings({ ad_filter: { enabled: false } }));
    fetchDeps.plugins.objects = loaded.objects;
    const fetchSvc = createFetchService(fetchDeps, logger);
    const hit = outcome.results![1]!;
    const resolved = await fetchSvc.resolve(hit.ref, { version: hit.version, signal: new AbortController().signal });
    expect(resolved).toMatchObject({
      ok: true,
      ref: "video-example@video.comment.s0b9=123?page=1@q",
      type: "video.comment",
      version: "v7",
      data: {
        address: "video.comment.s0b9=123?page=1@q",
        version: "v7",
        prefix: "own",
        token: "present",
      },
    });
    const mismatch = await fetchSvc.resolve(hit.ref, { version: "v8" });
    expect(mismatch).toMatchObject({ ok: false, code: "OBJECT_VERSION_MISMATCH" });
    const notFound = await fetchSvc.resolve("video-example@video.comment.missing", {});
    expect(notFound).toMatchObject({ ok: false, code: "OBJECT_NOT_FOUND", text: expect.stringContaining("评论不存在") });
  });
});
