/**
 * 源召回能力黑盒测试：
 * 候选经可替换的内置 EngineProvider / 真实 V2 搜索插件进入正式搜索服务，
 * 通过夹具观察源实际收到的 options（limit 与 recallLimit 都是召回量，不是最终输出量），
 * 并从最终渲染文本与正式指标验证召回与输出独立。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecallCapability } from "../src/engines/provider.js";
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

const SOURCE_VIAS = ["builtin", "plugin"] as const;
type SourceVia = (typeof SOURCE_VIAS)[number];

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

function imageItem(prefix: string, index: number, overrides: Partial<SearxngResult> = {}): SearxngResult {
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
  return { name, via, displayName: `Recall ${via} ${name}`, ...overrides };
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
  return fixture.lastMetrics()?.sourceMetrics?.find((item) => item.sourceId === sourceId)?.rawCount;
}

afterEach(() => {
  for (const fixture of fixtures.splice(0).reverse()) fixture.dispose();
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
});

describe("源召回：numResults 与召回量独立", () => {
  for (const via of SOURCE_VIAS) {
    it(`${via}：options.limit 与 recallLimit 同为召回量，numResults 只决定输出`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "count" },
              pool: textPool("alpha", 20),
            }),
          ],
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const first = await fixture.search({ numResults: 5, recallLimit: 12 });
          expect(first.ok, first.text).toBe(true);
          expect(parseRenderedResults(first.text)).toHaveLength(5);
          expect(renderedResultHeader(first.text)).toMatchObject({ count: 5 });
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 12, recallLimit: 12 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(12);

          const second = await fixture.search({ numResults: 3, recallLimit: 12 });
          expect(second.ok, second.text).toBe(true);
          expect(parseRenderedResults(second.text)).toHaveLength(3);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 12, recallLimit: 12 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(12);
          expect(fixture.sourceCalls.alpha).toHaveLength(2);
        },
      );
    });

    it(`${via}：只返回 5 条时，召回的第 15 条仍可重排至首位`, async () => {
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
            options: { limit: 15, recallLimit: 15 },
          });
          expect(rawCountOf(fixture, "rank")).toBe(15);
        },
      );
    });
  }
});

describe("源召回：count 默认、优先级、覆盖与上限", () => {
  const cases: ReadonlyArray<{
    label: string;
    recall?: RecallCapability;
    settings?: SourceRerankFixtureOptions["settings"];
    requested?: number;
    expected: number;
  }> = [
    { label: "未声明 defaultLimit 使用网关默认 10", recall: { mode: "count" }, expected: 10 },
    { label: "未声明 recall 能力按 count 可调默认 10", expected: 10 },
    {
      label: "源 defaultLimit 优先于网关配置",
      recall: { mode: "count", defaultLimit: 12, maxLimit: 20 },
      settings: { search: { recall_limit: 8 } },
      expected: 12,
    },
    {
      label: "显式 recallLimit 覆盖源默认",
      recall: { mode: "count", defaultLimit: 6, maxLimit: 8 },
      requested: 7,
      expected: 7,
    },
    {
      label: "显式 recallLimit 受 maxLimit 限制",
      recall: { mode: "count", defaultLimit: 6, maxLimit: 8 },
      requested: 50,
      expected: 8,
    },
    {
      label: "adjustable=false 保留源默认",
      recall: { mode: "count", defaultLimit: 6, maxLimit: 10, adjustable: false },
      requested: 9,
      expected: 6,
    },
    {
      label: "读取网关 search.recall_limit 配置值",
      recall: { mode: "count" },
      settings: { search: { recall_limit: 6 } },
      expected: 6,
    },
  ];

  for (const via of SOURCE_VIAS) {
    for (const item of cases) {
      it(`${via}：${item.label}`, async () => {
        await withFixture(
          {
            sources: [
              sourceSpec("alpha", via, {
                recall: item.recall,
                pool: textPool("alpha", 20),
              }),
            ],
            ...(item.settings ? { settings: item.settings } : {}),
            rerank: { enabled: true, engine_boost: {} },
          },
          async (fixture) => {
            const outcome = await fixture.search({
              numResults: 3,
              ...(item.requested !== undefined ? { recallLimit: item.requested } : {}),
            });
            expect(outcome.ok, outcome.text).toBe(true);
            expect(parseRenderedResults(outcome.text)).toHaveLength(3);
            expect(fixture.lastCall("alpha")).toMatchObject({
              hasRecallLimit: true,
              options: { limit: item.expected, recallLimit: item.expected },
            });
            expect(rawCountOf(fixture, "alpha")).toBe(item.expected);
          },
        );
      });
    }
  }
});

describe("源召回：page / source 自主模式", () => {
  for (const via of SOURCE_VIAS) {
    it(`${via}：page 无目标不传 recallLimit 且自主返回整池，显式目标按召回量返回`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "page" },
              pool: textPool("alpha", 20),
            }),
          ],
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const autonomous = await fixture.search({ numResults: 3 });
          expect(autonomous.ok, autonomous.text).toBe(true);
          expect(parseRenderedResults(autonomous.text)).toHaveLength(3);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: false,
            options: { limit: 10 },
          });
          expect(fixture.lastCall("alpha")?.options.recallLimit).toBeUndefined();
          expect(rawCountOf(fixture, "alpha")).toBe(20);

          const explicit = await fixture.search({ numResults: 3, recallLimit: 7 });
          expect(explicit.ok, explicit.text).toBe(true);
          expect(parseRenderedResults(explicit.text)).toHaveLength(3);
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 7, recallLimit: 7 },
          });
          expect(rawCountOf(fixture, "alpha")).toBe(7);
        },
      );
    });

    it(`${via}：source 不传 recallLimit，完全自主返回池且不把输出上限传给源`, async () => {
      await withFixture(
        {
          sources: [
            sourceSpec("alpha", via, {
              recall: { mode: "source" },
              pool: textPool("alpha", 20),
            }),
          ],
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
          expect(call?.options.limit).toBe(10);
          expect(rawCountOf(fixture, "alpha")).toBe(20);
        },
      );
    });
  }
});

describe("源召回：多源不同量、内置/插件组合与 images", () => {
  const variants: ReadonlyArray<{ label: string; viaA: SourceVia; viaB: SourceVia }> = [
    { label: "内置 + 内置", viaA: "builtin", viaB: "builtin" },
    { label: "插件 + 插件", viaA: "plugin", viaB: "plugin" },
    { label: "内置 + 插件", viaA: "builtin", viaB: "plugin" },
    { label: "插件 + 内置", viaA: "plugin", viaB: "builtin" },
  ];

  for (const variant of variants) {
    it(`${variant.label}：多源按各自召回量返回，最终按 numResults 输出`, async () => {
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
          numResults: 5,
          rerank: { enabled: true, engine_boost: {} },
        },
        async (fixture) => {
          const outcome = await fixture.search();
          expect(outcome.ok, outcome.text).toBe(true);
          expect(parseRenderedResults(outcome.text)).toHaveLength(5);
          expect(renderedResultHeader(outcome.text)).toMatchObject({ count: 5 });
          expect(fixture.pluginIds).toHaveLength(
            Number(variant.viaA === "plugin") + Number(variant.viaB === "plugin"),
          );
          expect(fixture.lastCall("alpha")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 3, recallLimit: 3 },
          });
          expect(fixture.lastCall("bravo")).toMatchObject({
            hasRecallLimit: true,
            options: { limit: 7, recallLimit: 7 },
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

  for (const via of SOURCE_VIAS) {
    it(`${via}：images 按召回量返回图片候选，重排后按 numResults 截断`, async () => {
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
            options: { limit: 10, recallLimit: 10 },
          });
          expect(rawCountOf(fixture, "images")).toBe(10);
        },
      );
    });
  }
});
