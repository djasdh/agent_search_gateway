import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setEngines } from "../src/cli/engines/catalog.js";
import { loadExtensions } from "../src/extensions/loader.js";
import type { EngineProvider, EngineProviderContext, GatewaySearchResult, SourceSearchOptions } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import type { SearxngResult } from "../src/search/searxng.js";
import { createSearchService, type SearchMetrics, type SearchOutcome } from "../src/search/service.js";
import { settingsSchema } from "../src/settings/schema.js";
import type { Settings } from "../src/settings/index.js";
import { webSearchResult } from "../src/engines/web.js";
import { hangUntilAbort, makeFetchStub } from "./helpers/network.js";
import {
  candidateToWebHit,
  createSourceRerankFixture,
  parseRenderedResults,
} from "./helpers/source-rerank.js";
import {
  configureWeb,
  deepMerge,
  makeSecrets,
  makeSettings,
  searchServiceDeps,
  type DeepPartial,
} from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };

const IMG = "https://img.example/cat.jpg";
const LOCAL_JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
  Buffer.alloc(64, 0x5a),
]);

const tempDirs: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-source-rerank-image-"));
  tempDirs.push(dir);
  return dir;
}

function writeSearchExtension(
  root: string,
  id: string,
  engineId: string,
  entry: string,
): void {
  const dir = path.join(root, "data", "extensions", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "asg-extension.json"),
    JSON.stringify({
      id,
      name: `Demo ${id}`,
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [{ id: engineId, name: `Demo ${id}` }],
    }),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "index.mjs"), entry, "utf8");
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

interface FixtureSearchSources {
  sources?: Record<string, { type: "searxng"; url: string; timeout_ms: number }>;
}

function registerImageFixtureWeb(settings: Settings): void {
  const search = settings.search as unknown as FixtureSearchSources;
  search.sources ??= {};
  search.sources.searxng = {
    type: "searxng",
    url: "http://searxng.test",
    timeout_ms: 5000,
  };
  configureWeb(settings, "resident");
}

function makeSvc(options: {
  search?: DeepPartial<Settings["search"]>;
  rerank?: DeepPartial<Settings["rerank"]>;
  metricsSink?: (metrics: SearchMetrics) => void;
} = {}) {
  const base: DeepPartial<Settings> = {
    rerank: { enabled: false, engine_boost: {} },
    search: {
      max_concurrent: 4,
      request_timeout_ms: 1000,
      routing: { default_role: "resident" },
    },
  };
  const settings = makeSettings(
    deepMerge(base, {
      ...(options.search ? { search: options.search } : {}),
      ...(options.rerank ? { rerank: options.rerank } : {}),
    }),
  );
  registerImageFixtureWeb(settings);
  return createSearchService(
    searchServiceDeps(settings, makeSecrets()),
    domainFilter,
    silentLogger,
    options.metricsSink ? { metricsSink: options.metricsSink } : {},
  );
}

function imageCandidate(overrides: Partial<SearxngResult> = {}): SearxngResult {
  return {
    url: "https://page.example/a",
    title: "Image A",
    content: "",
    engine: "engine-a",
    score: 0.5,
    category: "images",
    img_src: "https://img.example/a.jpg",
    thumbnail_src: "https://img.example/a-thumb.jpg",
    resolution: "1200 x 800",
    img_format: "jpg",
    source: "ExampleSite",
    ...overrides,
  };
}

/** 反向图搜模拟源同样经 webSearchResult 产出统一候选与展示页。 */
function webResult(results: SearxngResult[], latencyMs = 1) {
  return webSearchResult(results.map(candidateToWebHit), latencyMs);
}

function reversePluginCandidate(
  prefix: string,
  title: string,
  index: number,
  score?: number,
): SearxngResult {
  const base = `https://${prefix}.example`;
  return imageCandidate({
    url: `${base}/${index}`,
    title,
    engine: `${prefix}-engine`,
    score,
    category: "search_by_image",
    img_src: `${base}/${index}.jpg`,
  });
}

function expectImageRendered(text: string, candidate: SearxngResult): void {
  expect(text).toContain(`![${candidate.title}](${candidate.img_src})`);
  if (candidate.resolution) expect(text).toContain(candidate.resolution);
  if (candidate.img_format) expect(text).toContain(candidate.img_format);
  if (candidate.source) expect(text).toContain(candidate.source);
}

function expectSourceMetric(
  metrics: SearchMetrics | undefined,
  sourceId: string,
  expected: Record<string, unknown>,
): void {
  expect(metrics).toBeDefined();
  const metric = metrics!.sourceMetrics?.find((item) => item.sourceId === sourceId);
  expect(metric).toMatchObject(expected);
}

function expectOriginOf(
  res: SearchOutcome,
  ref: string,
  expected: Record<string, unknown>,
): void {
  expect(res.results).toBeDefined();
  const origins = res.results!.flatMap((item) => item.origins);
  expect(origins.find((origin) => origin.ref === ref)).toMatchObject(expected);
}

function fixedReverseProvider(
  name: string,
  search: (
    query: string,
    options: SourceSearchOptions,
    ctx: EngineProviderContext,
  ) => GatewaySearchResult | Promise<GatewaySearchResult>,
  options: Partial<EngineProvider> = {},
): EngineProvider {
  return {
    id: `gateway.reverse_image:${name}`,
    group: "gateway.reverse_image",
    name,
    kind: "gateway",
    displayName: `Reverse ${name}`,
    capabilities: options.capabilities ?? (() => [{ category: "search_by_image", requiresQuery: false }]),
    available: options.available ?? (() => true),
    ...(options.enabled ? { enabled: options.enabled } : {}),
    runtime: {
      kind: "reverse_image",
      search: async (query, sourceOptions, ctx) => await search(query, sourceOptions, ctx),
    },
  };
}

function reverseImageSearchConfig(
  sources: readonly string[],
  overrides: DeepPartial<Settings["search"]> = {},
): DeepPartial<Settings["search"]> {
  return deepMerge(
    {
      reverse_image: {
        enabled: true,
        category: "search_by_image",
        sources: [...sources],
        publish: { enabled: false },
        tracemoe_url: "http://tracemoe.test",
        tracemoe_timeout_ms: 300,
        tracemoe_max_results: 8,
      },
    },
    overrides,
  );
}

function stubSearxng(
  results: SearxngResult[],
  hooks: { traceMoe?: (url: URL) => Response | Promise<Response> } = {},
) {
  const stub = makeFetchStub(async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.origin === "http://searxng.test") {
      if (url.pathname === "/config") {
        return jsonResponse({
          engines: [{ name: "mock", enabled: true }],
          categories: ["images", "search_by_image"],
        });
      }
      if (url.pathname === "/search") return jsonResponse({ results });
    }
    if (url.origin === "http://tracemoe.test" && url.pathname === "/search" && hooks.traceMoe) {
      return await hooks.traceMoe(url);
    }
    throw new Error(`unexpected fetch: ${rawUrl}`);
  });
  vi.stubGlobal("fetch", stub.fetch);
  return stub;
}

afterEach(() => {
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("images 类别：统一 EngineProvider 抽象（内置 SearXNG / 插件）", () => {
  const low = imageCandidate({
    url: "https://page.example/low",
    title: "Low Image",
    engine: "mock",
    score: 0.2,
    img_src: "https://img.example/low.jpg",
    thumbnail_src: "https://img.example/low-thumb.jpg",
    resolution: "100 x 100",
    img_format: "jpg",
    source: "LowSite",
  });
  const high = imageCandidate({
    url: "https://page.example/high",
    title: "High Image",
    engine: "mock",
    score: 0.8,
    img_src: "https://img.example/high.jpg",
    thumbnail_src: "https://img.example/high-thumb.jpg",
    resolution: "800 x 600",
    img_format: "png",
    source: "HighSite",
  });

  it("内置 EngineProvider 单源固定候选：rerank 开关决定实际顺序并保留图片元数据", async () => {
    const offFixture = await createSourceRerankFixture({
      sources: [{ name: "imgbuiltin", via: "builtin", categories: ["images"], results: [low, high] }],
      category: "images",
      query: "cat",
      numResults: 10,
      rerank: { enabled: false, engine_boost: {} },
    });
    try {
      const off = await offFixture.search();
      expect(off.ok).toBe(true);
      const parsed = parseRenderedResults(off.text);
      expect(parsed.map((item) => item.title)).toEqual(["Low Image", "High Image"]);
      expect(parsed.map((item) => item.imageSrc)).toEqual([low.img_src, high.img_src]);
      expect(off.text).toContain("· mock ·");
      expectImageRendered(off.text, low);
      expectImageRendered(off.text, high);
      expect(offFixture.lastMetrics()?.resultSources).toEqual(["gateway.search:imgbuiltin"]);
    } finally {
      offFixture.dispose();
    }

    const onFixture = await createSourceRerankFixture({
      sources: [{ name: "imgbuiltin", via: "builtin", categories: ["images"], results: [low, high] }],
      category: "images",
      query: "cat",
      numResults: 10,
      rerank: { enabled: true, engine_boost: {} },
    });
    try {
      const on = await onFixture.search();
      expect(on.ok).toBe(true);
      expect(parseRenderedResults(on.text).map((item) => item.title)).toEqual(["High Image", "Low Image"]);
      expectImageRendered(on.text, high);
      expectImageRendered(on.text, low);
    } finally {
      onFixture.dispose();
    }
  });

  it("SearXNG 网络夹具单源固定候选：rerank 开关、类别转发与图片来源元数据保留", async () => {
    const offFixture = await createSourceRerankFixture({
      sources: [{ name: "searxng", via: "searxng", categories: ["images"], results: [low, high] }],
      category: "images",
      query: "cat",
      numResults: 10,
      rerank: { enabled: false, engine_boost: {} },
    });
    try {
      const off = await offFixture.search();
      expect(off.ok).toBe(true);
      expect(parseRenderedResults(off.text).map((item) => item.title)).toEqual(["Low Image", "High Image"]);
      expectImageRendered(off.text, low);
      expectImageRendered(off.text, high);
      expect(offFixture.lastMetrics()?.resultSources).toEqual(["searxng"]);
      const searchCall = offFixture.networkCalls.find((call) => call.url.includes("http://searxng.test/search"));
      expect(searchCall).toBeDefined();
      expect(new URL(searchCall!.url).searchParams.get("categories")).toBe("images");
    } finally {
      offFixture.dispose();
    }

    const onFixture = await createSourceRerankFixture({
      sources: [{ name: "searxng", via: "searxng", categories: ["images"], results: [low, high] }],
      category: "images",
      query: "cat",
      numResults: 10,
      rerank: { enabled: true, engine_boost: {} },
    });
    try {
      const on = await onFixture.search();
      expect(on.ok).toBe(true);
      expect(parseRenderedResults(on.text).map((item) => item.title)).toEqual(["High Image", "Low Image"]);
      expectImageRendered(on.text, high);
      expectImageRendered(on.text, low);
    } finally {
      onFixture.dispose();
    }
  });

  it("换为真实 V2 search 插件单源：固定候选、重排开关、来源与图片元数据同级保留", async () => {
    const pluginLow = imageCandidate({
      ...low,
      title: "Plugin Low",
      engine: "imgplug",
      img_src: "https://plugin.example/low.jpg",
      source: "PluginLowSite",
    });
    const pluginHigh = imageCandidate({
      ...high,
      title: "Plugin High",
      engine: "imgplug",
      img_src: "https://plugin.example/high.jpg",
      source: "PluginHighSite",
    });
    const offFixture = await createSourceRerankFixture({
      sources: [{ name: "imgplug", via: "plugin", categories: ["images"], results: [pluginLow, pluginHigh] }],
      category: "images",
      query: "cat",
      numResults: 10,
      rerank: { enabled: false, engine_boost: {} },
    });
    try {
      expect(offFixture.pluginIds).toHaveLength(1);
      const off = await offFixture.search();
      expect(off.ok).toBe(true);
      const parsed = parseRenderedResults(off.text);
      expect(parsed.map((item) => item.title)).toEqual(["Plugin Low", "Plugin High"]);
      expect(parsed.map((item) => item.imageSrc)).toEqual([pluginLow.img_src, pluginHigh.img_src]);
      expect(off.text).toContain("· imgplug ·");
      expectImageRendered(off.text, pluginLow);
      expectImageRendered(off.text, pluginHigh);
      expect(offFixture.lastMetrics()?.resultSources).toEqual(["gateway.search:imgplug"]);
    } finally {
      offFixture.dispose();
    }

    const onFixture = await createSourceRerankFixture({
      sources: [{ name: "imgplug", via: "plugin", categories: ["images"], results: [pluginLow, pluginHigh] }],
      category: "images",
      query: "cat",
      numResults: 10,
      rerank: { enabled: true, engine_boost: {} },
    });
    try {
      const on = await onFixture.search();
      expect(on.ok).toBe(true);
      expect(parseRenderedResults(on.text).map((item) => item.title)).toEqual(["Plugin High", "Plugin Low"]);
    } finally {
      onFixture.dispose();
    }
  });

  it("多插件源：显式 order 固定关闭重排时的同分顺序，开启后按真实源短名 engine_boost 重排", async () => {
    const p1Low = imageCandidate({
      url: "https://p1.example/low",
      title: "P1 Low",
      engine: "p1eng",
      score: 0.2,
      img_src: "https://p1.example/low.jpg",
      resolution: "10 x 20",
      source: "P1Site",
    });
    const p1High = imageCandidate({
      url: "https://p1.example/high",
      title: "P1 High",
      engine: "p1eng",
      score: 0.8,
      img_src: "https://p1.example/high.jpg",
      resolution: "30 x 40",
      source: "P1Site",
    });
    const p2Mid = imageCandidate({
      url: "https://p2.example/mid",
      title: "P2 Mid",
      engine: "p2eng",
      score: 0.5,
      img_src: "https://p2.example/mid.jpg",
      resolution: "50 x 60",
      source: "P2Site",
    });
    const sources = [
      { name: "p1", via: "plugin" as const, categories: ["images"], results: [p1Low, p1High] },
      { name: "p2", via: "plugin" as const, categories: ["images"], results: [p2Mid] },
    ];
    const offFixture = await createSourceRerankFixture({
      sources,
      category: "images",
      query: "cat",
      numResults: 10,
      categoryPolicy: { order: ["gateway.search:p1", "gateway.search:p2"] },
      rerank: { enabled: false, engine_boost: {} },
    });
    try {
      expect(offFixture.pluginIds).toHaveLength(2);
      const off = await offFixture.search();
      expect(off.ok).toBe(true);
      // 显式 order 决定名次归一化后同分候选的稳定顺序（不依赖完成竞速）。
      expect(parseRenderedResults(off.text).map((item) => item.title)).toEqual([
        "P1 Low",
        "P2 Mid",
        "P1 High",
      ]);
      expectImageRendered(off.text, p1Low);
      expectImageRendered(off.text, p2Mid);
      expectImageRendered(off.text, p1High);
    } finally {
      offFixture.dispose();
    }

    const onFixture = await createSourceRerankFixture({
      sources,
      category: "images",
      query: "cat",
      numResults: 10,
      categoryPolicy: { order: ["gateway.search:p1", "gateway.search:p2"] },
      rerank: { enabled: true, engine_boost: { p2: 10 } },
    });
    try {
      const on = await onFixture.search();
      expect(on.ok).toBe(true);
      expect(parseRenderedResults(on.text).map((item) => item.title)).toEqual([
        "P2 Mid",
        "P1 Low",
        "P1 High",
      ]);
      expect(onFixture.lastMetrics()?.resultSources).toEqual([
        "gateway.search:p1",
        "gateway.search:p2",
      ]);
    } finally {
      onFixture.dispose();
    }
  });

  it("混合 SearXNG + 插件：重排开关、来源并集与图片元数据均保留", async () => {
    const builtin = imageCandidate({
      url: "https://searx.example/image",
      title: "Builtin Image",
      engine: "mock",
      score: 0.3,
      img_src: "https://searx.example/image.jpg",
      resolution: "320 x 240",
      source: "BuiltinSite",
    });
    const pluginFirst = imageCandidate({
      url: "https://plugin.example/first",
      title: "Plugin First",
      engine: "plugeng",
      score: 0.95,
      img_src: "https://plugin.example/first.jpg",
      resolution: "640 x 480",
      source: "PluginSite",
    });
    const pluginSecond = imageCandidate({
      url: "https://plugin.example/second",
      title: "Plugin Second",
      engine: "plugeng",
      score: 0.4,
      img_src: "https://plugin.example/second.jpg",
      resolution: "800 x 600",
      source: "PluginSite",
    });
    const sources = [
      { name: "searxng", via: "searxng" as const, categories: ["images"], results: [builtin] },
      {
        name: "imgplug",
        via: "plugin" as const,
        categories: ["images"],
        results: [pluginFirst, pluginSecond],
      },
    ];

    const offFixture = await createSourceRerankFixture({
      sources,
      category: "images",
      query: "cat",
      numResults: 10,
      categoryPolicy: { order: ["searxng", "gateway.search:imgplug"] },
      rerank: { enabled: false, engine_boost: {} },
    });
    try {
      const off = await offFixture.search();
      expect(off.ok).toBe(true);
      // 显式 order：SearXNG 与插件首条归一化同为 1 时，SearXNG 在前；插件次条 0.5 在后。
      expect(parseRenderedResults(off.text).map((item) => item.title)).toEqual([
        "Builtin Image",
        "Plugin First",
        "Plugin Second",
      ]);
      expectImageRendered(off.text, builtin);
      expectImageRendered(off.text, pluginFirst);
      expectImageRendered(off.text, pluginSecond);
      expect(off.text).toContain("mock");
      expect(off.text).toContain("plugeng");
      expect(offFixture.lastMetrics()?.resultSources).toEqual(["gateway.search:imgplug", "searxng"]);
    } finally {
      offFixture.dispose();
    }

    const onFixture = await createSourceRerankFixture({
      sources,
      category: "images",
      query: "cat",
      numResults: 10,
      categoryPolicy: { order: ["searxng", "gateway.search:imgplug"] },
      rerank: { enabled: true, engine_boost: { imgplug: 10 } },
    });
    try {
      const on = await onFixture.search();
      expect(on.ok).toBe(true);
      expect(parseRenderedResults(on.text).map((item) => item.title)).toEqual([
        "Plugin First",
        "Plugin Second",
        "Builtin Image",
      ]);
      expect(onFixture.lastMetrics()?.resultSources).toEqual(["gateway.search:imgplug", "searxng"]);
    } finally {
      onFixture.dispose();
    }
  });

  it("图片重复 URL 混合源应合并保留图片直链/缩略图/尺寸/格式/来源元数据", async () => {
    const fixture = await createSourceRerankFixture({
      sources: [
        {
          name: "base",
          via: "builtin",
          role: "resident",
          categories: ["images"],
          results: [
            {
              url: "https://dup.example/page?utm_source=searx",
              title: "Builtin Page",
              content: "",
              engine: "mock",
              score: 0.4,
              category: "images",
              img_src: "https://dup.example/photo.jpg",
            },
          ],
        },
        {
          name: "imgplug",
          via: "plugin",
          role: "rotating",
          categories: ["images"],
          results: [
            imageCandidate({
              url: "https://dup.example/page",
              title: "Plugin Page",
              content: "plugin content",
              engine: "plugeng",
              score: 0.9,
              category: "images",
              img_src: "https://dup.example/photo.jpg",
              thumbnail_src: "https://dup.example/photo-thumb.jpg",
              resolution: "640 x 480",
              img_format: "jpg",
              source: "PluginSite",
            }),
          ],
        },
      ],
      category: "images",
      query: "cat",
      numResults: 10,
      rerank: { enabled: false, engine_boost: {} },
    });
    try {
      const res = await fixture.search();
      expect(res.ok).toBe(true);
      // 同一图片身份跨源合并，保留任一来源提供的图片元数据与双方原始引用。
      expect(res.results).toHaveLength(1);
      const merged = res.results![0]!;
      expect(merged.key).toBe("web@image:https://dup.example/photo.jpg");
      expect(merged.ref).toBe("web@https://dup.example/page?utm_source=searx");
      expect(merged.origins).toHaveLength(2);
      expect(merged.origins.map((origin) => origin.ref)).toEqual(
        expect.arrayContaining([
          "web@https://dup.example/page?utm_source=searx",
          "web@https://dup.example/page",
        ]),
      );
      expect(res.text).toContain("https://dup.example/photo.jpg");
      expect(res.text).toContain("640 x 480");
      expect(res.text).toContain("jpg");
      expect(res.text).toContain("PluginSite");
      expect(res.text).toContain("mock");
      expect(res.text).toContain("plugeng");
    } finally {
      fixture.dispose();
    }
  });

  it("SearXNG 同页不同 img_src 在 raw=2 时保留为两个独立单元并记录来源", async () => {
    const first = imageCandidate({
      url: "https://gallery.example/page",
      title: "Gallery One",
      engine: "mock",
      score: 0.9,
      category: "images",
      img_src: "https://img.example/one.jpg",
      thumbnail_src: "https://img.example/one-thumb.jpg",
    });
    const second = imageCandidate({
      url: "https://gallery.example/page",
      title: "Gallery Two",
      engine: "mock",
      score: 0.4,
      category: "images",
      img_src: "https://img.example/two.jpg",
      thumbnail_src: "https://img.example/two-thumb.jpg",
    });
    const fixture = await createSourceRerankFixture({
      sources: [{ name: "searxng", via: "searxng", categories: ["images"], results: [first, second] }],
      category: "images",
      query: "cat",
      numResults: 10,
      rerank: { enabled: false, engine_boost: {} },
    });
    try {
      const res = await fixture.search();
      expect(res.ok, res.text).toBe(true);
      expect(parseRenderedResults(res.text).map((item) => item.title)).toEqual([
        "Gallery One",
        "Gallery Two",
      ]);
      expectImageRendered(res.text, first);
      expectImageRendered(res.text, second);
      const results = res.results!;
      expect(results).toHaveLength(2);
      expect(results.map((item) => item.ref)).toEqual([
        "web@https://gallery.example/page",
        "web@https://gallery.example/page",
      ]);
      expect(results.map((item) => item.key)).toEqual([
        "web@image:https://img.example/one.jpg",
        "web@image:https://img.example/two.jpg",
      ]);
      expect(results[0]!.origins).toMatchObject([
        { sourceId: "searxng", rank: 1, ref: "web@https://gallery.example/page", score: 0.9 },
      ]);
      expect(results[1]!.origins).toMatchObject([
        { sourceId: "searxng", rank: 2, ref: "web@https://gallery.example/page", score: 0.4 },
      ]);
      const metrics = fixture.lastMetrics();
      expect(metrics?.finalCount).toBe(2);
      expect(metrics?.resultSources).toEqual(["searxng"]);
      expectSourceMetric(metrics, "searxng", {
        rawCount: 2,
        cleanedCount: 2,
        independentContribution: 2,
        sharedCandidates: 0,
      });
    } finally {
      fixture.dispose();
    }
  });

  it("图片身份跨源一致：同一原图合并保留双方引用，同页不同图片与普通网页独立", async () => {
    const sharedImg = "https://shared.example/photo.jpg";
    const searxShared = imageCandidate({
      url: "https://searx-page.example/shared",
      title: "Shared Searx",
      engine: "mock",
      score: 0.9,
      category: "images",
      img_src: `${sharedImg}?utm_source=searx#top`,
      thumbnail_src: "https://searx-page.example/thumb1.jpg",
    });
    const searxGallery = imageCandidate({
      url: "https://gallery.example/album",
      title: "Gallery Searx",
      engine: "mock",
      score: 0.5,
      category: "images",
      img_src: "https://img.example/gallery-a.jpg",
    });
    const pluginShared = imageCandidate({
      url: "https://plugin-page.example/shared",
      title: "Shared Plugin",
      engine: "plugeng",
      score: 0.7,
      category: "images",
      img_src: undefined,
      thumbnail_src: `${sharedImg}#plugin`,
    });
    const pluginGallery = imageCandidate({
      url: "https://gallery.example/album",
      title: "Gallery Plugin",
      engine: "plugeng",
      score: 0.8,
      category: "images",
      img_src: "https://img.example/gallery-b.jpg",
    });
    const pluginWeb: SearxngResult = {
      url: "https://gallery.example/album",
      title: "Plain Web Page",
      content: "page",
      engine: "plugeng",
      score: 0.6,
      category: "images",
    };
    const fixture = await createSourceRerankFixture({
      sources: [
        {
          name: "searxng",
          via: "searxng",
          categories: ["images"],
          results: [searxShared, searxGallery],
        },
        {
          name: "imgplug",
          via: "plugin",
          categories: ["images"],
          results: [pluginShared, pluginGallery, pluginWeb],
        },
      ],
      category: "images",
      query: "cat",
      numResults: 10,
      rerank: { enabled: false, engine_boost: {} },
    });
    try {
      const res = await fixture.search();
      expect(res.ok, res.text).toBe(true);
      const results = res.results!;
      expect(results).toHaveLength(4);
      expect(parseRenderedResults(res.text)).toHaveLength(4);
      const merged = results.find((item) => item.key === `web@image:${sharedImg}`);
      expect(merged).toBeDefined();
      const origins = merged!.origins;
      expect(origins).toHaveLength(2);
      expect(origins.map((origin) => origin.sourceId)).toEqual(
        expect.arrayContaining(["searxng", "gateway.search:imgplug"]),
      );
      expectOriginOf(res, "web@https://searx-page.example/shared", {
        sourceId: "searxng",
        rank: 1,
        score: 0.9,
      });
      expectOriginOf(res, "web@https://plugin-page.example/shared", {
        sourceId: "gateway.search:imgplug",
        rank: 1,
        score: 0.7,
      });
      const samePage = results.filter((item) => item.ref === "web@https://gallery.example/album");
      expect(samePage).toHaveLength(3);
      expect(samePage.map((item) => item.key)).toEqual(
        expect.arrayContaining([
          "web@image:https://img.example/gallery-a.jpg",
          "web@image:https://img.example/gallery-b.jpg",
          undefined,
        ]),
      );
      expect(res.text).toContain("Plain Web Page");
      expectImageRendered(res.text, searxGallery);
      expectImageRendered(res.text, pluginGallery);
      const metrics = fixture.lastMetrics();
      expect(metrics?.finalCount).toBe(4);
      expect(metrics?.resultSources).toEqual(["gateway.search:imgplug", "searxng"]);
      expectSourceMetric(metrics, "searxng", {
        rawCount: 2,
        cleanedCount: 2,
        independentContribution: 1,
        sharedCandidates: 1,
      });
      expectSourceMetric(metrics, "gateway.search:imgplug", {
        rawCount: 3,
        cleanedCount: 3,
        independentContribution: 2,
        sharedCandidates: 1,
      });
    } finally {
      fixture.dispose();
    }
  });

  it("通用/新闻网页配图不改页面身份：与无配图同页去重并按网页链接渲染，两篇新闻共用配图不合并", async () => {
    const sharedImg = "https://news-img.example/shared.jpg";
    const newsOne = imageCandidate({
      url: "https://news.example/one",
      title: "News One",
      content: "first body",
      engine: "mock",
      score: 0.9,
      category: "news",
      img_src: sharedImg,
      thumbnail_src: "https://news-img.example/shared-thumb.jpg",
    });
    const duplicate = imageCandidate({
      url: "https://news.example/one",
      title: "News One No Image",
      content: "duplicate body",
      engine: "mock",
      score: 0.4,
      category: "news",
      img_src: undefined,
      thumbnail_src: undefined,
    });
    const newsTwo = imageCandidate({
      url: "https://news.example/two",
      title: "News Two",
      content: "second body",
      engine: "mock",
      score: 0.7,
      category: "news",
      img_src: sharedImg,
    });
    const fixture = await createSourceRerankFixture({
      sources: [
        {
          name: "searxng",
          via: "searxng",
          categories: ["news"],
          results: [newsOne, duplicate, newsTwo],
        },
      ],
      category: "news",
      query: "news",
      numResults: 10,
      rerank: { enabled: false, engine_boost: {} },
    });
    try {
      const res = await fixture.search();
      expect(res.ok, res.text).toBe(true);
      const results = res.results!;
      expect(results).toHaveLength(2);
      expect(results.map((item) => item.ref)).toEqual([
        "web@https://news.example/one",
        "web@https://news.example/two",
      ]);
      expect(results.map((item) => item.key)).toEqual([undefined, undefined]);
      expect(results[0]!.display).not.toHaveProperty("imgSrc");
      expect(results[0]!.display).not.toHaveProperty("thumbnailSrc");
      expect(results[0]!.origins).toMatchObject([
        { sourceId: "searxng", rank: 1, ref: "web@https://news.example/one" },
      ]);
      expect(results[1]!.origins).toMatchObject([
        { sourceId: "searxng", rank: 3, ref: "web@https://news.example/two" },
      ]);
      expect(parseRenderedResults(res.text).map((item) => [item.title, item.url])).toEqual([
        ["News One", "https://news.example/one"],
        ["News Two", "https://news.example/two"],
      ]);
      expect(res.text).toContain("[News One](https://news.example/one)");
      expect(res.text).toContain("[News Two](https://news.example/two)");
      expect(res.text).not.toContain("https://news-img.example/shared.jpg");
      expect(res.text).not.toContain("![");
      const metrics = fixture.lastMetrics();
      expect(metrics?.finalCount).toBe(2);
      expect(metrics?.resultSources).toEqual(["searxng"]);
      expectSourceMetric(metrics, "searxng", {
        rawCount: 3,
        cleanedCount: 2,
        independentContribution: 2,
        sharedCandidates: 0,
      });
    } finally {
      fixture.dispose();
    }
  });
});

describe("反向图搜：统一 EngineProvider 抽象（内置/插件、URL/字节输入）", () => {
  const tinEye = imageCandidate({
    url: "https://searx.example/image",
    title: "TinEye Hit",
    engine: "tineye",
    score: 0.3,
    category: "search_by_image",
    img_src: "https://searx.example/image.jpg",
    thumbnail_src: "https://searx.example/thumb.jpg",
    resolution: "1280 x 720",
    img_format: "jpeg",
    source: "TinEyeSite",
  });

  it("反图插件按声明召回，SearXNG 按页召回，最终数量不进入任一源", async () => {
    const stub = stubSearxng([tinEye, imageCandidate({ title: "Second", category: "search_by_image" })]);
    const seen: SourceSearchOptions[] = [];
    setExternalEngineProviders([fixedReverseProvider("probe", (_query, options) => {
      seen.push(options);
      return webResult([]);
    }, {
      capabilities: () => [{ category: "search_by_image", recall: { mode: "count", defaultLimit: 7 } }],
    })]);
    const metrics: SearchMetrics[] = [];
    const svc = makeSvc({ search: reverseImageSearchConfig(["probe"]), metricsSink: (m) => metrics.push(m) });
    for (const [numResults, recallLimit] of [[1, undefined], [8, 1]] as const) {
      const result = await svc.search({ query: IMG, categories: "search_by_image", numResults, recallLimit });
      expect(result.ok, result.text).toBe(true);
      expect(parseRenderedResults(result.text)).toHaveLength(1);
    }
    expect(seen.map((o) => o.recallLimit)).toEqual([7, 1]);
    expect(seen[0]?.categories).toEqual(["search_by_image"]);
    expect(seen[0]).not.toHaveProperty("limit");
    expect(seen[0]).not.toHaveProperty("hot");
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
    const pages = metrics.map((m) => m.sourceMetrics?.find((s) => s.sourceId === "searxng"));
    expect(pages.map((s) => s?.rawCount)).toEqual([2, 1]);
    expect(pages.map((s) => s?.recallLimit)).toEqual([undefined, 1]);
    expect(stub.calls.filter((c) => new URL(c.url).pathname === "/search")).toHaveLength(2);
  });

  it("内置 tracemoe 与 SearXNG 混合：固定候选、rerank 开关、图片来源与输入 URL 保留", async () => {
    const stub = stubSearxng([tinEye], {
      traceMoe: (url) => {
        expect(url.searchParams.get("url")).toBe(IMG);
        expect(url.searchParams.get("anilistInfo")).toBe("1");
        return jsonResponse({
          quota: 100,
          quotaUsed: 2,
          result: [
            {
              anilist: { id: 21034, siteUrl: "https://anilist.co/anime/21034", title: { chinese: "点兔" } },
              episode: 2,
              similarity: 0.9,
              at: 61,
              image: "https://api.trace.moe/image/a",
            },
          ],
        });
      },
    });
    const off = await makeSvc({
      search: reverseImageSearchConfig(["tracemoe"]),
      rerank: { enabled: false, engine_boost: {} },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(off.ok).toBe(true);
    expect(parseRenderedResults(off.text).map((item) => item.title)).toEqual([
      "TinEye Hit",
      "点兔 · 第 2 集",
    ]);
    expectImageRendered(off.text, tinEye);
    expect(off.text).toContain("![点兔 · 第 2 集](https://api.trace.moe/image/a)");
    expect(off.text).toContain("tineye");
    expect(off.text).toContain("tracemoe");
    const searxSearch = stub.calls.find((call) => call.url.startsWith("http://searxng.test/search"));
    expect(searxSearch).toBeDefined();
    const searxSearchUrl = new URL(searxSearch!.url);
    expect(searxSearchUrl.searchParams.get("categories")).toBe("search_by_image");
    expect(searxSearchUrl.searchParams.get("engines")).toBeNull();

    const on = await makeSvc({
      search: reverseImageSearchConfig(["tracemoe"]),
      rerank: { enabled: true, engine_boost: {} },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(on.ok).toBe(true);
    // 两源首条名次同为第 1，融合分同为 1；不比较量纲不同的原始分，同分按计划顺序。
    expect(parseRenderedResults(on.text).map((item) => item.title)).toEqual([
      "TinEye Hit",
      "点兔 · 第 2 集",
    ]);
  });

  it("换为同 id 插件覆盖内置 tracemoe：无需改配置即可替换并收到统一 query 字符串", async () => {
    const seen: string[] = [];
    const pluginHit = imageCandidate({
      url: "https://plugin-rev.example/page",
      title: "Plugin Trace",
      engine: "plugin-tracemoe",
      score: 0.95,
      category: "search_by_image",
      img_src: "https://plugin-rev.example/pic.jpg",
      thumbnail_src: "https://plugin-rev.example/thumb.jpg",
      resolution: "500 x 500",
      img_format: "png",
      source: "PluginRevSite",
    });
    setExternalEngineProviders([
      fixedReverseProvider("tracemoe", (query) => {
        seen.push(query);
        return webResult([pluginHit]);
      }),
    ]);
    const stub = stubSearxng([], {
      traceMoe: () => {
        throw new Error("built-in trace.moe should have been replaced");
      },
    });

    const res = await makeSvc({
      search: reverseImageSearchConfig(["tracemoe"]),
      rerank: { enabled: false, engine_boost: {} },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Plugin Trace");
    expect(res.text).not.toContain("点兔");
    expectImageRendered(res.text, pluginHit);
    expect(seen).toEqual([IMG]);
    expect(stub.calls.some((call) => call.url.startsWith("http://tracemoe.test"))).toBe(false);
  });

  it("反向图搜新插件（运行时）单源：URL 输入、rerank 开关与元数据保留", async () => {
    const low = imageCandidate({
      url: "https://rev.example/low",
      title: "Rev Low",
      engine: "rev-engine",
      score: 0.2,
      category: "search_by_image",
      img_src: "https://rev.example/low.jpg",
      resolution: "20 x 10",
      img_format: "jpg",
      source: "RevLowSite",
    });
    const high = imageCandidate({
      url: "https://rev.example/high",
      title: "Rev High",
      engine: "rev-engine",
      score: 0.9,
      category: "search_by_image",
      img_src: "https://rev.example/high.jpg",
      resolution: "90 x 80",
      img_format: "png",
      source: "RevHighSite",
    });
    const seen: string[] = [];
    setExternalEngineProviders([
      fixedReverseProvider("pixivrev", (query) => {
        seen.push(query);
        return webResult([low, high]);
      }),
    ]);
    stubSearxng([]);

    const off = await makeSvc({
      search: reverseImageSearchConfig(["pixivrev"]),
      rerank: { enabled: false, engine_boost: {} },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(off.ok).toBe(true);
    expect(parseRenderedResults(off.text).map((item) => item.title)).toEqual([
      "Rev Low",
      "Rev High",
    ]);
    expectImageRendered(off.text, low);
    expectImageRendered(off.text, high);
    expect(seen).toEqual([IMG]);

    const on = await makeSvc({
      search: reverseImageSearchConfig(["pixivrev"]),
      rerank: { enabled: true, engine_boost: {} },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(on.ok).toBe(true);
    expect(parseRenderedResults(on.text).map((item) => item.title)).toEqual([
      "Rev High",
      "Rev Low",
    ]);
  });

  it("反向图搜多/混合源：保持 searxng → sources 顺序，rerank 开启后按融合分×真实源短名 boost 重排", async () => {
    const searxHit = imageCandidate({
      url: "https://s.example/s",
      title: "Searx Reverse",
      engine: "tineye",
      score: 0.3,
      category: "search_by_image",
      img_src: "https://s.example/s.jpg",
      resolution: "30 x 30",
      source: "SearxSite",
    });
    const pluginHit = imageCandidate({
      url: "https://p.example/p",
      title: "Pixiv Reverse",
      engine: "pixiv-engine",
      score: 0.8,
      category: "search_by_image",
      img_src: "https://p.example/p.jpg",
      resolution: "80 x 80",
      source: "PixivSite",
    });
    const otherHit = imageCandidate({
      url: "https://o.example/o",
      title: "Other Reverse",
      engine: "other-engine",
      score: 0.5,
      category: "search_by_image",
      img_src: "https://o.example/o.jpg",
      resolution: "50 x 50",
      source: "OtherSite",
    });
    setExternalEngineProviders([
      fixedReverseProvider("pixivrev", () => webResult([pluginHit])),
      fixedReverseProvider("otherrev", () => webResult([otherHit])),
    ]);
    stubSearxng([searxHit]);

    const offMetrics: SearchMetrics[] = [];
    const off = await makeSvc({
      search: reverseImageSearchConfig(["pixivrev", "otherrev"]),
      rerank: { enabled: false, engine_boost: { otherrev: 10 } },
      metricsSink: (metric) => offMetrics.push(metric),
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(off.ok).toBe(true);
    expect(parseRenderedResults(off.text).map((item) => item.title)).toEqual([
      "Searx Reverse",
      "Pixiv Reverse",
      "Other Reverse",
    ]);
    expectImageRendered(off.text, searxHit);
    expectImageRendered(off.text, pluginHit);
    expectImageRendered(off.text, otherHit);
    expect(offMetrics.at(-1)?.resultSources).toEqual([
      "gateway.reverse_image:otherrev",
      "gateway.reverse_image:pixivrev",
      "searxng",
    ]);

    const on = await makeSvc({
      search: reverseImageSearchConfig(["pixivrev", "otherrev"]),
      rerank: { enabled: true, engine_boost: { otherrev: 10 } },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(on.ok).toBe(true);
    expect(parseRenderedResults(on.text).map((item) => item.title)).toEqual([
      "Other Reverse",
      "Searx Reverse",
      "Pixiv Reverse",
    ]);
  });

  it("反向图搜多源不同量纲按名次归一化融合：保留原始分/名次与融合分，同分遵循计划顺序且关闭重排不应用 boost", async () => {
    const aTop = reversePluginCandidate("a-scale", "A Top", 1, 0.05);
    const aSecond = reversePluginCandidate("a-scale", "A Second", 2, 0.04);
    const bTop = reversePluginCandidate("b-scale", "B Top", 1, 99);
    const bSecond = reversePluginCandidate("b-scale", "B Second", 2, 98);
    setExternalEngineProviders([
      fixedReverseProvider("scalea", () => webResult([aTop, aSecond])),
      fixedReverseProvider("scaleb", () => webResult([bTop, bSecond])),
    ]);
    stubSearxng([]);
    const searchConfig = reverseImageSearchConfig(["scalea", "scaleb"]);
    const offMetrics: SearchMetrics[] = [];
    const off = await makeSvc({
      search: searchConfig,
      rerank: { enabled: false, engine_boost: { scaleb: 10 } },
      metricsSink: (metric) => offMetrics.push(metric),
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(off.ok, off.text).toBe(true);
    expect(
      off.results?.map((item) => [
        item.display?.title,
        item.score,
        item.fusionScore,
        item.origins.map((origin) => [origin.sourceId, origin.rank, origin.score]),
        item.rerankScore,
      ]),
    ).toEqual([
      ["A Top", 0.05, 1, [["gateway.reverse_image:scalea", 1, 0.05]], 1],
      ["B Top", 99, 1, [["gateway.reverse_image:scaleb", 1, 99]], 1],
      ["A Second", 0.04, 0.5, [["gateway.reverse_image:scalea", 2, 0.04]], 0.5],
      ["B Second", 98, 0.5, [["gateway.reverse_image:scaleb", 2, 98]], 0.5],
    ]);
    expect(parseRenderedResults(off.text).map((item) => item.title)).toEqual([
      "A Top",
      "B Top",
      "A Second",
      "B Second",
    ]);
    expect(offMetrics.at(-1)?.resultSources).toEqual([
      "gateway.reverse_image:scalea",
      "gateway.reverse_image:scaleb",
    ]);

    const on = await makeSvc({
      search: searchConfig,
      rerank: { enabled: true, engine_boost: { scaleb: 10 } },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(on.ok, on.text).toBe(true);
    expect(parseRenderedResults(on.text).map((item) => item.title)).toEqual([
      "B Top",
      "B Second",
      "A Top",
      "A Second",
    ]);
  });

  it("反向图搜只有一个有效源不归一化：保留原始分与顺序，缺分位置不动", async () => {
    const low = reversePluginCandidate("only", "Only Low", 1, 0.2);
    const unscored = reversePluginCandidate("only", "Only Unscored", 2);
    const high = reversePluginCandidate("only", "Only High", 3, 0.8);
    setExternalEngineProviders([
      fixedReverseProvider("onlyrev", () => webResult([low, unscored, high])),
      fixedReverseProvider("emptyrev", () => webResult([])),
    ]);
    stubSearxng([]);

    const res = await makeSvc({
      search: reverseImageSearchConfig(["onlyrev", "emptyrev"]),
      rerank: { enabled: true, engine_boost: { onlyrev: 5 } },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(res.ok, res.text).toBe(true);
    expect(
      res.results?.map((item) => [
        item.display?.title,
        item.score,
        item.fusionScore,
        item.origins.map((origin) => [origin.rank, origin.score]),
      ]),
    ).toEqual([
      ["Only High", 0.8, undefined, [[3, 0.8]]],
      ["Only Unscored", undefined, undefined, [[2, undefined]]],
      ["Only Low", 0.2, undefined, [[1, 0.2]]],
    ]);
    expect(
      parseRenderedResults(res.text).map((item) => [item.title, item.score]),
    ).toEqual([
      ["Only High", 0.8],
      ["Only Unscored", undefined],
      ["Only Low", 0.2],
    ]);
  });

  it("反向图搜重复 URL 混合源应保留并补齐图片直链/缩略图/尺寸/格式/来源元数据", async () => {
    stubSearxng([
      {
        url: "https://dup-rev.example/page?utm_source=searx",
        title: "TinEye Base",
        content: "",
        engine: "tineye",
        score: 0.4,
        category: "search_by_image",
        img_src: "https://dup-rev.example/pic.jpg",
      },
    ]);
    setExternalEngineProviders([
      fixedReverseProvider("pixivrev", () =>
        webResult([
          imageCandidate({
            url: "https://dup-rev.example/page",
            title: "Plugin Reverse",
            content: "plugin reverse",
            engine: "pixiv-engine",
            score: 0.9,
            category: "search_by_image",
            img_src: "https://dup-rev.example/pic.jpg",
            thumbnail_src: "https://dup-rev.example/pic-thumb.jpg",
            resolution: "1024 x 768",
            img_format: "png",
            source: "PluginReverseSite",
          }),
        ])),
    ]);

    const res = await makeSvc({
      search: reverseImageSearchConfig(["pixivrev"]),
      rerank: { enabled: false, engine_boost: {} },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(res.ok).toBe(true);
    // 同一图片身份跨源合并，保留并补齐后续来源提供的图片元数据与双方原始引用。
    expect(res.results).toHaveLength(1);
    expect(res.results?.[0]?.key).toBe("web@image:https://dup-rev.example/pic.jpg");
    expect(res.results?.[0]?.origins).toHaveLength(2);
    expect(res.results?.[0]?.origins.map((origin) => origin.ref)).toEqual(
      expect.arrayContaining([
        "web@https://dup-rev.example/page?utm_source=searx",
        "web@https://dup-rev.example/page",
      ]),
    );
    expect(res.text).toContain("https://dup-rev.example/pic.jpg");
    expect(res.text).toContain("1024 x 768");
    expect(res.text).toContain("png");
    expect(res.text).toContain("PluginReverseSite");
    expect(res.text).toContain("tineye");
    expect(res.text).toContain("pixiv-engine");
  });

  it("反向图搜本地图片字节输入：以 file@ 引用传给插件并保留文件名/MIME/原始字节", async () => {
    const dir = tempRoot();
    const imagePath = path.join(dir, "shot.jpg");
    fs.writeFileSync(imagePath, LOCAL_JPEG);
    const seen: Array<{ query: string; meta: unknown; bytes: Uint8Array | undefined }> = [];
    let retainedFiles: EngineProviderContext["files"];
    const hit = imageCandidate({
      url: "https://bytes-rev.example/page",
      title: "Bytes Hit",
      engine: "bytes-engine",
      score: 0.7,
      category: "search_by_image",
      img_src: "https://bytes-rev.example/pic.jpg",
      resolution: "400 x 300",
      img_format: "jpg",
      source: "BytesSite",
    });
    setExternalEngineProviders([
      fixedReverseProvider("bytesrev", async (query, _options, ctx) => {
        retainedFiles = ctx.files;
        const meta = ctx.files?.get(query);
        const stream = ctx.files?.openReadStream(query);
        const bytes = stream ? await buffer(stream) : undefined;
        seen.push({ query, meta, bytes });
        return webResult([hit]);
      }),
    ]);
    const stub = stubSearxng([]);

    const res = await makeSvc({
      search: reverseImageSearchConfig(["bytesrev"]),
      rerank: { enabled: false, engine_boost: {} },
    }).search({ query: "", imagePath, categories: "search_by_image", numResults: 10 });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("# Search: 本地图片 shot.jpg");
    expectImageRendered(res.text, hit);
    expect(seen).toHaveLength(1);
    const call = seen[0]!;
    expect(call.query).toMatch(/^file@/);
    expect(call.meta).toMatchObject({
      name: "shot.jpg",
      contentType: "image/jpeg",
      size: LOCAL_JPEG.length,
    });
    expect(call.meta).toHaveProperty("ref", expect.stringMatching(/^file@/));
    expect(call.bytes).toBeDefined();
    expect(Buffer.from(call.bytes!)).toEqual(LOCAL_JPEG);
    expect(retainedFiles).toBeDefined();
    expect(retainedFiles!.get(call.query)).toBeUndefined();
    expect(retainedFiles!.openReadStream(call.query)).toBeUndefined();
    expect(stub.calls.some((call) => call.url.startsWith("http://searxng.test/search"))).toBe(false);
  });

  it("本地图片读取期间取消返回请求取消，不误报为图片不存在", async () => {
    const dir = tempRoot();
    const imagePath = path.join(dir, "shot.jpg");
    fs.writeFileSync(imagePath, LOCAL_JPEG);
    const stub = stubSearxng([]);
    let sourceCalls = 0;
    setExternalEngineProviders([
      fixedReverseProvider("bytesrev", () => {
        sourceCalls += 1;
        return webResult([]);
      }),
    ]);
    const controller = new AbortController();
    const pending = makeSvc({
      search: reverseImageSearchConfig(["bytesrev"]),
    }).search({
      query: "",
      imagePath,
      categories: "search_by_image",
      signal: controller.signal,
    });
    controller.abort();
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(res.code).toBe("SEARCH_TIMEOUT");
    expect(res.text).toContain("请求已取消");
    expect(res.text).not.toContain("not_found");
    expect(res.text).not.toContain("SEARCH_INVALID");
    expect(sourceCalls).toBe(0);
    expect(stub.calls).toHaveLength(0);
  });

  it("反图源同名裸名/完整 id 不转投 SearXNG 且不探测 /config，显式 searxng: 前缀仍可调用", async () => {
    const stub = makeFetchStub(async (rawUrl) => {
      const url = new URL(rawUrl);
      if (url.origin !== "http://searxng.test") throw new Error(`unexpected fetch: ${rawUrl}`);
      if (url.pathname === "/config") {
        return jsonResponse({
          engines: [{ name: "baidu", enabled: true }],
          categories: ["general", "images"],
        });
      }
      if (url.pathname === "/search") {
        return jsonResponse({
          results: [
            {
              url: "https://baidu.example/web",
              title: "Baidu Web Hit",
              content: "web",
              engine: "baidu",
              score: 0.8,
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${rawUrl}`);
    });
    vi.stubGlobal("fetch", stub.fetch);
    const svc = () => makeSvc({ search: reverseImageSearchConfig(["baidu"]) });
    const outgoingCount = (pathname: string) =>
      stub.calls.filter((call) => new URL(call.url).pathname === pathname).length;

    for (const engines of ["baidu", "gateway.reverse_image:baidu"]) {
      const invalid = await svc().search({
        query: "explicit reverse on general",
        categories: "general",
        engines,
      });
      expect(invalid.ok, `${engines}: ${invalid.text}`).toBe(false);
      expect(invalid.code).toBe("SEARCH_INVALID");
    }
    expect(stub.calls).toHaveLength(0);

    const res = await svc().search({
      query: "baidu web",
      categories: "general",
      engines: "searxng:baidu",
    });
    expect(res.ok, res.text).toBe(true);
    expect(res.text).toContain("Baidu Web Hit");
    expect(outgoingCount("/config")).toBe(1);
    expect(outgoingCount("/search")).toBe(1);
    const searchCall = stub.calls.find((call) => new URL(call.url).pathname === "/search");
    expect(searchCall).toBeDefined();
    expect(new URL(searchCall!.url).searchParams.get("engines")).toBe("baidu");
    expect(stub.calls.some((call) => call.url.startsWith("http://tracemoe.test"))).toBe(false);
  });

  it("本地图片图床发布缓慢/超时不阻断直传反图源结果", async () => {
    const dir = tempRoot();
    const imagePath = path.join(dir, "shot.jpg");
    fs.writeFileSync(imagePath, LOCAL_JPEG);
    const seen: string[] = [];
    const hit = imageCandidate({
      url: "https://bytes-rev.example/concurrent",
      title: "Bytes Concurrent Hit",
      engine: "bytes-engine",
      score: 0.8,
      category: "search_by_image",
      img_src: "https://bytes-rev.example/concurrent.jpg",
      resolution: "640 x 480",
      img_format: "jpg",
      source: "BytesSite",
    });
    setExternalEngineProviders([
      fixedReverseProvider("bytesrev", (query) => {
        seen.push(query);
        return webResult([hit]);
      }),
    ]);
    const stub = makeFetchStub(async (rawUrl, init) => {
      const url = new URL(rawUrl);
      if (url.origin === "http://publish.test") return hangUntilAbort(init.signal);
      if (url.origin === "http://searxng.test" && url.pathname === "/config") {
        return jsonResponse({
          engines: [{ name: "tineye", enabled: true, categories: ["search_by_image"] }],
          categories: ["search_by_image"],
        });
      }
      if (url.origin === "http://searxng.test") return jsonResponse({ results: [] });
      throw new Error(`unexpected fetch: ${rawUrl}`);
    });
    vi.stubGlobal("fetch", stub.fetch);

    const res = await makeSvc({
      search: reverseImageSearchConfig(["bytesrev"], {
        request_timeout_ms: 100,
        reverse_image: {
          publish: { enabled: true, endpoint: "http://publish.test/upload", timeout_ms: 5000 },
        },
      }),
      rerank: { enabled: false, engine_boost: {} },
    }).search({ query: "", imagePath, categories: "search_by_image", numResults: 10 });
    expect(res.ok, res.text).toBe(true);
    expect(res.text).toContain("Bytes Concurrent Hit");
    expectImageRendered(res.text, hit);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^file@/);
    expect(stub.calls.some((call) => call.url.startsWith("http://publish.test/upload"))).toBe(true);
  });

  it("新反向图搜插件名应被 search.reverse_image.sources 配置 schema 接受", () => {
    const parsed = settingsSchema.safeParse({
      search: { reverse_image: { sources: ["pixivrev"] } },
    });
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
  });

  it("已加载的反向图搜插件可经 CLI engines enable 写入配置", async () => {
    const root = tempRoot();
    fs.writeFileSync(
      path.join(root, "gateway.yaml"),
      ["search:", "  reverse_image:", "    sources: [tracemoe]", ""].join("\n"),
      "utf8",
    );
    const entry = [
      "export const engine = {",
      '  id: "gateway.reverse_image:pixivrev",',
      '  group: "gateway.reverse_image",',
      '  name: "pixivrev",',
      '  kind: "gateway",',
      '  displayName: "Pixiv Reverse",',
      '  capabilities: () => [{ category: "search_by_image", requiresQuery: false }],',
      "  available: () => true,",
      "  runtime: {",
      '    kind: "reverse_image",',
      "    search: async (_query, _options, _ctx) => ({ ok: true, latencyMs: 0, results: [] }),",
      "  },",
      "};",
      "",
    ].join("\n");
    writeSearchExtension(root, "pixivrev", "gateway.reverse_image:pixivrev", entry);
    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    setExternalEngineProviders(loaded.engines);

    expect(setEngines(root, ["gateway.reverse_image:pixivrev"], true)).toEqual({
      changed: ["gateway.reverse_image:pixivrev"],
    });
  });

  it.each(["限定类别", "显式引擎", "类别策略"])("%s 仅选择一个反图插件，不探测 SearXNG 或调用其他源", async (mode) => {
    const calls: string[] = [];
    const id = "gateway.reverse_image:pixivrev";
    const stub = stubSearxng([]);
    const names = ["otherrev", "pixivrev"];
    setExternalEngineProviders(names.map((name) => fixedReverseProvider(name, (query) => {
      calls.push(name);
      expect(query).toBe(IMG);
      return webResult([imageCandidate({ title: name })]);
    })));
    const svc = makeSvc({ search: reverseImageSearchConfig(names, mode === "类别策略" ? {
      routing: { categories: { search_by_image: { mode: "explicit", rotating: [id], fallback: ["searxng"] } } },
    } : {}) });
    const result = await svc.search({
      query: IMG,
      categories: mode === "限定类别" ? `${id}:search_by_image` : "search_by_image",
      engines: mode === "显式引擎" ? id : undefined,
    });
    expect(result.ok, result.text).toBe(true);
    expect(result.text).toContain("pixivrev");
    expect(calls).toEqual(["pixivrev"]);
    expect(stub.calls).toHaveLength(0);
  });

  it("反向图搜 provider 的 enabled()=false 应阻止调用", async () => {
    const calls: string[] = [];
    setExternalEngineProviders([
      fixedReverseProvider("disabledrev", () => {
        calls.push("disabledrev");
        return webResult([
          imageCandidate({
            url: "https://disabled.example/page",
            title: "Disabled Hit",
            engine: "disabled-engine",
            category: "search_by_image",
            img_src: "https://disabled.example/pic.jpg",
          }),
        ]);
      }, { enabled: () => false }),
    ]);
    stubSearxng([]);

    const res = await makeSvc({
      search: reverseImageSearchConfig(["disabledrev"]),
      rerank: { enabled: false, engine_boost: {} },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(res.ok).toBe(true);
    expect(calls).toEqual([]);
    expect(res.text).not.toContain("Disabled Hit");
  });

  it("单个反向图搜插件抛错应隔离为源失败，不得吞掉其它源结果", async () => {
    setExternalEngineProviders([
      fixedReverseProvider("goodrev", () =>
        webResult([
          imageCandidate({
            url: "https://good.example/page",
            title: "Good Reverse Hit",
            engine: "good-engine",
            category: "search_by_image",
            img_src: "https://good.example/pic.jpg",
          }),
        ])),
      fixedReverseProvider("badrev", () => {
        throw new Error("plugin boom");
      }),
    ]);
    stubSearxng([]);

    const res = await makeSvc({
      search: reverseImageSearchConfig(["goodrev", "badrev"]),
      rerank: { enabled: false, engine_boost: {} },
    }).search({ query: IMG, categories: "search_by_image", numResults: 10 });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Good Reverse Hit");
    expect(res.text).toContain("badrev 不可用");
  });
});
