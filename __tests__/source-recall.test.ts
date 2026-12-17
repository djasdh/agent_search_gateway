/**
 * 源召回能力黑盒测试：
 * 候选经可替换的内置 EngineProvider / 真实 V2 搜索插件进入正式搜索服务，
 * 通过夹具观察源实际收到的 query/options，并从最终渲染文本与正式指标验证：
 * numResults 只决定最终输出，SearchParams.recallLimit 与源能力声明独立决定源召回量。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { resetExternalEngineProvidersForTests } from "../src/engines/registry.js";
import type { SearxngResult } from "../src/search/searxng.js";
import {
  createSourceRerankFixture,
  parseRenderedResults,
  renderedResultHeader,
  type RerankSourceSpec,
  type SourceRerankFixture,
  type SourceRerankFixtureOptions,
} from "./helpers/source-rerank.js";

type SourceVia = "builtin" | "plugin";

const SOURCE_VIAS: readonly SourceVia[] = ["builtin", "plugin"];

function textItem(
  prefix: string,
  index: number,
  overrides: Partial<SearxngResult> = {},
): SearxngResult {
  return {
    url: `https://${prefix}.recall.example/item-${index}`,
    title: `${prefix} ${index}`,
    content: `${prefix} recall candidate ${index}`,
    engine: `engine-${prefix}`,
    score: 0.1,
    ...overrides,
  };
}

function textPool(
  prefix: string,
  count: number,
  overrides: (index: number) => Partial<SearxngResult> = () => ({}),
): SearxngResult[] {
  return Array.from({ length: count }, (_, offset) =>
    textItem(prefix, offset + 1, overrides(offset + 1)),
  );
}

function imageItem(
  prefix: string,
  index: number,
  overrides: Partial<SearxngResult> = {},
): SearxngResult {
  return {
    url: `https://${prefix}-page.recall.example/item-${index}`,
    title: `${prefix} image ${index}`,
    content: "",
    engine: `engine-${prefix}`,
    score: 0.1,
    category: "images",
    img_src: `https://${prefix}-img.recall.example/item-${index}.jpg`,
    thumbnail_src: `https://${prefix}-img.recall.example/item-${index}-thumb.jpg`,
    resolution: "640 x 480",
    img_format: "jpg",
    source: "RecallSite",
    ...overrides,
  };
}

function sourceSpec(
  name: string,
  via: SourceVia,
  overrides: Partial<RerankSourceSpec> = {},
): RerankSourceSpec {
  return {
    name,
    via,
    displayName: `Recall ${via} ${name}`,
    ...overrides,
  };
}

const fixtures: SourceRerankFixture[] = [];

async function withFixture<T>(
  options: SourceRerankFixtureOptions,
  run: (fixture: SourceRerankFixture) => Promise<T>,
): Promise<T> {
  const fixture = await createSourceRerankFixture(options);
  fixtures.push(fixture);
  try {
    return await run(fixture);
  } finally {
    fixture.dispose();
    const index = fixtures.indexOf(fixture);
    if (index >= 0) fixtures.splice(index, 1);
  }
}

function rawCountOf(fixture: SourceRerankFixture, sourceName: string): number | undefined {
  const sourceId = fixture.sourceIds[sourceName] ?? sourceName;
  return fixture.lastMetrics()?.sourceMetrics?.find((item) => item.sourceId === sourceId)
    ?.rawCount;
}

afterEach(() => {
  for (const fixture of fixtures.splice(0).reverse()) fixture.dispose();
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
});

describe("源召回：numResults 与 recallLimit 独立", () => {
  for (const via of SOURCE_VIAS) {
    it(`${via}：numResults 只决定最终输出，显式 recallLimit 独立决定源召回量`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "count" },
              pool: textPool("alpha", 20),
            }),
          ],
          query: `recall independence ${via}`,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const first = await fixture.search({ numResults: 5, recallLimit: 12 });
          expect(first.ok, first.text).toBe(true);
          expect(parseRenderedResults(first.text)).toHaveLength(5);
          expect(renderedResultHeader(first.text)).toMatchObject({ count: 5 });
          const firstCall = fixture.lastCall("alpha");
          expect(firstCall, "源 alpha 未收到搜索调用").toBeDefined();
          expect(firstCall).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 5, recallLimit: 12 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(12);

          const second = await fixture.search({ numResults: 3, recallLimit: 12 });
          expect(second.ok, second.text).toBe(true);
          expect(parseRenderedResults(second.text)).toHaveLength(3);
          expect(renderedResultHeader(second.text)).toMatchObject({ count: 3 });
          const secondCall = fixture.lastCall("alpha");
          expect(secondCall, "源 alpha 第二次调用缺失").toBeDefined();
          expect(secondCall).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 3, recallLimit: 12 },
          });
          // 两次请求的 recallLimit 相同、numResults 不同，均实际回源且召回量保持一致。
          expect(rawCountOf(fixture, "alpha")).toBe(12);
          expect(fixture.sourceCalls.alpha).toHaveLength(2);
        },
      );
    });

    it(`${via}：只返回 5 条时，召回的第 15 条仍可被重排到首位`, async () => {
      const pool = textPool("rank", 20, (index) =>
        index === 15 ? { title: "Recall 15", score: 0.99 } : { title: `Recall ${index}`, score: 0.1 },
      );
      await withFixture(
        {
          sources: [
            sourceSpec("rank", via, {
              recall: { mode: "count", defaultLimit: 15, maxLimit: 20 },
              pool,
            }),
          ],
          query: `recall reorder fifteenth ${via}`,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const outcome = await fixture.search({ numResults: 5, recallLimit: 15 });
          expect(outcome.ok, outcome.text).toBe(true);
          const rendered = parseRenderedResults(outcome.text);
          expect(rendered).toHaveLength(5);
          expect(rendered[0]?.title).toBe("Recall 15");
          expect(fixture.lastCall("rank")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 5, recallLimit: 15 },
          });
          expect(rawCountOf(fixture, "rank")).toBe(15);
        },
      );
    });
  }
});

describe("源召回：count 默认、源默认优先、显式覆盖与上限", () => {
  for (const via of SOURCE_VIAS) {
    it(`${via}：count 未声明 defaultLimit 时使用网关 search.recall_limit 默认值 10`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "count" },
              pool: textPool("alpha", 20),
            }),
          ],
          query: `recall count default ${via}`,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const outcome = await fixture.search({ numResults: 3 });
          expect(outcome.ok, outcome.text).toBe(true);
          expect(parseRenderedResults(outcome.text)).toHaveLength(3);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 3, recallLimit: 10 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(10);
        },
      );
    });

    it(`${via}：未声明 recall 能力也按 count 可调处理，默认召回量为 10`, async () => {
      await withFixture(
        {
          sources: [sourceSpec("alpha", via, { pool: textPool("alpha", 20) })],
          query: `recall undeclared capability ${via}`,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const outcome = await fixture.search({ numResults: 4 });
          expect(outcome.ok, outcome.text).toBe(true);
          expect(parseRenderedResults(outcome.text)).toHaveLength(4);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 4, recallLimit: 10 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(10);
        },
      );
    });

    it(`${via}：源声明 defaultLimit 优先于网关 search.recall_limit`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "count", defaultLimit: 12, maxLimit: 20 },
              pool: textPool("alpha", 20),
            }),
          ],
          query: `recall source default ${via}`,
          settings: { search: { recall_limit: 8 } },
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const outcome = await fixture.search({ numResults: 4 });
          expect(outcome.ok, outcome.text).toBe(true);
          expect(parseRenderedResults(outcome.text)).toHaveLength(4);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 4, recallLimit: 12 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(12);
        },
      );
    });

    it(`${via}：显式 recallLimit 覆盖源默认并受 maxLimit 限制`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "count", defaultLimit: 6, maxLimit: 8 },
              pool: textPool("alpha", 20),
            }),
          ],
          query: `recall explicit override ${via}`,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const explicit = await fixture.search({ numResults: 4, recallLimit: 7 });
          expect(explicit.ok, explicit.text).toBe(true);
          expect(parseRenderedResults(explicit.text)).toHaveLength(4);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 4, recallLimit: 7 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(7);

          const clamped = await fixture.search({ numResults: 4, recallLimit: 50 });
          expect(clamped.ok, clamped.text).toBe(true);
          expect(parseRenderedResults(clamped.text)).toHaveLength(4);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 4, recallLimit: 8 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(8);
          expect(fixture.sourceCalls.alpha).toHaveLength(2);
        },
      );
    });

    it(`${via}：adjustable=false 时忽略显式召回量，保留源默认`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "count", defaultLimit: 6, maxLimit: 10, adjustable: false },
              pool: textPool("alpha", 20),
            }),
          ],
          query: `recall not adjustable ${via}`,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const outcome = await fixture.search({ numResults: 3, recallLimit: 9 });
          expect(outcome.ok, outcome.text).toBe(true);
          expect(parseRenderedResults(outcome.text)).toHaveLength(3);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 3, recallLimit: 6 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(6);
        },
      );
    });

    it(`${via}：page 仅透传显式召回目标，不补网关默认值`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "page" },
              pool: textPool("alpha", 20),
            }),
          ],
          query: `recall page mode ${via}`,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const defaulted = await fixture.search({ numResults: 3 });
          expect(defaulted.ok, defaulted.text).toBe(true);
          expect(parseRenderedResults(defaulted.text)).toHaveLength(3);
          const defaultedCall = fixture.lastCall("alpha");
          expect(defaultedCall).toMatchObject({
            hasRecallLimit: false,
            options: { limit: 3 },
          });
          expect(defaultedCall?.options.recallLimit).toBeUndefined();

          const explicit = await fixture.search({ numResults: 3, recallLimit: 7 });
          expect(explicit.ok, explicit.text).toBe(true);
          expect(parseRenderedResults(explicit.text)).toHaveLength(3);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 3, recallLimit: 7 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(7);
        },
      );
    });

    it(`${via}：source 模式不传 recallLimit，旧必填 options.limit 仍为独立数字`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "source" },
              pool: textPool("alpha", 20),
            }),
          ],
          query: `recall source mode ${via}`,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const outcome = await fixture.search({ numResults: 4, recallLimit: 9 });
          expect(outcome.ok, outcome.text).toBe(true);
          expect(parseRenderedResults(outcome.text)).toHaveLength(4);
          const call = fixture.lastCall("alpha");
          expect(call, "源 alpha 未收到搜索调用").toBeDefined();
          expect(call?.hasRecallLimit).toBe(false);
          expect(call && "recallLimit" in call.options).toBe(false);
          expect(call?.options.recallLimit).toBeUndefined();
          expect(typeof call?.options.limit).toBe("number");
          expect(call?.options.limit).toBe(4);
          expect(rawCountOf(fixture, "alpha")).toBe(4);
        },
      );
    });
  }
});

describe("源召回：网关 search.recall_limit 可配置", () => {
  it("未声明 defaultLimit 的 count 源读取 search.recall_limit 配置值", async () => {
    await withFixture(
      {
        sources: [
          sourceSpec("alpha", "builtin", {
            recall: { mode: "count" },
            pool: textPool("alpha", 20),
          }),
        ],
        query: "recall gateway setting",
        settings: { search: { recall_limit: 6 } },
        rerank: { enabled: true, engine_boost: {} },
      },
      async (fixture) => {
        const outcome = await fixture.search({ numResults: 2 });
        expect(outcome.ok, outcome.text).toBe(true);
        expect(parseRenderedResults(outcome.text)).toHaveLength(2);
        expect(fixture.lastCall("alpha")).toMatchObject({
          hasRecallLimit: true,
          options: { limit: 2, recallLimit: 6 },
        });
        expect(rawCountOf(fixture, "alpha")).toBe(6);
      },
    );
  });
});

describe("源召回：多源不同召回量、内置/插件组合", () => {
  const variants: ReadonlyArray<{
    label: string;
    viaA: SourceVia;
    viaB: SourceVia;
  }> = [
    { label: "内置 + 内置", viaA: "builtin", viaB: "builtin" },
    { label: "插件 + 插件", viaA: "plugin", viaB: "plugin" },
    { label: "内置 + 插件", viaA: "builtin", viaB: "plugin" },
    { label: "插件 + 内置", viaA: "plugin", viaB: "builtin" },
  ];

  for (const variant of variants) {
    it(`${variant.label}：各源分别按自身声明召回，最终统一按 numResults 输出`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", variant.viaA, {
              recall: { mode: "count", defaultLimit: 3 },
              pool: textPool("alpha", 9),
            }),
            sourceSpec("bravo", variant.viaB, {
              recall: { mode: "count", defaultLimit: 7 },
              pool: textPool("bravo", 9),
            }),
          ],
          query: `multi source recall ${variant.label}`,
          numResults: 5,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const outcome = await fixture.search();
          expect(outcome.ok, outcome.text).toBe(true);
          const rendered = parseRenderedResults(outcome.text);
          expect(rendered).toHaveLength(5);
          expect(renderedResultHeader(outcome.text)).toMatchObject({ count: 5 });
          expect(
            fixture.pluginIds,
            "插件夹具必须经真实 loadExtensions 加载",
          ).toHaveLength(
            Number(variant.viaA === "plugin") + Number(variant.viaB === "plugin"),
          );
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 5, recallLimit: 3 },
          });
          expect(fixture.lastCall("bravo")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 5, recallLimit: 7 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(3);
          expect(rawCountOf(fixture, "bravo")).toBe(7);
          expect(fixture.lastMetrics()?.finalCount).toBe(5);
          expect(fixture.lastMetrics()?.resultSources).toEqual(
            expect.arrayContaining(["gateway.search:alpha", "gateway.search:bravo"]),
          );
        },
      );
    });
  }
});

describe("源召回：images 类别", () => {
  for (const via of SOURCE_VIAS) {
    it(`${via}：图片源按召回量返回图片候选，重排后按 numResults 截断并保留图片元数据`, async () => {
      const pool = Array.from({ length: 12 }, (_, offset) => {
        const index = offset + 1;
        return imageItem(
          "img",
          index,
          index === 10
            ? { title: "Image Recall 10", score: 0.99 }
            : { title: `Image Recall ${index}`, score: 0.1 },
        );
      });
      await withFixture(
        {
          sources: [
            sourceSpec("images", via, {
              categories: ["images"],
              recall: { mode: "count" },
              pool,
            }),
          ],
          category: "images",
          query: `recall images ${via}`,
          numResults: 3,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const outcome = await fixture.search();
          expect(outcome.ok, outcome.text).toBe(true);
          const rendered = parseRenderedResults(outcome.text);
          expect(rendered).toHaveLength(3);
          expect(rendered[0]?.title).toBe("Image Recall 10");
          expect(rendered[0]?.imageSrc).toBe("https://img-img.recall.example/item-10.jpg");
          expect(rendered.every((item) => typeof item.imageSrc === "string")).toBe(true);
          expect(outcome.text).toContain("640 x 480");
          expect(fixture.lastCall("images")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 3, recallLimit: 10 },
          });
          expect(rawCountOf(fixture, "images")).toBe(10);
        },
      );
    });
  }
});
