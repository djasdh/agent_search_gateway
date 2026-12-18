import { describe, expect, it } from "vitest";
import { searxngTimeoutForCategory } from "../src/engines/providers/searxng.js";
import type { Settings } from "../src/settings/index.js";
import { deepMerge, makeSettings, type DeepPartial } from "./helpers/settings.js";

function makeConfig(overrides: DeepPartial<Settings> = {}): Settings {
  return makeSettings(
    deepMerge(
      {
        search: { category_timeout_ms: {} },
      },
      overrides,
    ),
  );
}

function searxngSource(cfg: Settings) {
  const source = cfg.search.sources.searxng;
  if (!source || source.type !== "searxng") {
    throw new Error("测试需要显式配置 search.sources.searxng");
  }
  return source;
}

function timeout(params: { query: string; categories?: string }, cfg: Settings): number {
  return searxngTimeoutForCategory(cfg.search, searxngSource(cfg), params.categories?.split(",") ?? []);
}

describe("SearXNG 适配器的类别感知超时规则", () => {
  it("命中类别 → 用类别超时", () => {
    const cfg = makeConfig({
      search: {
        sources: { searxng: { type: "searxng", url: "http://searxng.test", timeout_ms: 12345 } },
        category_timeout_ms: { science: 25000 },
      },
    });
    expect(timeout({ query: "q", categories: "science" }, cfg)).toBe(25000);
  });

  it("未命中 / 未指定类别 → 回落 searxngTimeoutMs", () => {
    const cfg = makeConfig({
      search: {
        sources: { searxng: { type: "searxng", url: "http://searxng.test", timeout_ms: 12345 } },
        category_timeout_ms: { science: 25000 },
      },
    });
    expect(timeout({ query: "q" }, cfg)).toBe(12345);
    expect(timeout({ query: "q", categories: "news" }, cfg)).toBe(12345);
  });

  it("多类别按顺序取第一个命中", () => {
    const cfg = makeConfig({
      search: {
        sources: { searxng: { type: "searxng", url: "http://searxng.test", timeout_ms: 12345 } },
        category_timeout_ms: { science: 25000, news: 15000 },
      },
    });
    expect(timeout({ query: "q", categories: "news,science" }, cfg)).toBe(15000);
    expect(timeout({ query: "q", categories: "science,news" }, cfg)).toBe(25000);
  });

  it("未配置 category_timeout_ms 时使用 SearXNG 实例默认超时", () => {
    const cfg = makeConfig({
      search: {
        sources: { searxng: { type: "searxng", url: "http://searxng.test", timeout_ms: 12345 } },
        category_timeout_ms: {},
      },
    });
    expect(timeout({ query: "q", categories: "science" }, cfg)).toBe(12345);
  });
});
