import { describe, expect, it } from "vitest";
import { searxngTimeoutForCategory } from "../src/search/executor.js";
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

function timeout(params: { query: string; categories?: string }, cfg: Settings): number {
  return searxngTimeoutForCategory(cfg.search, cfg.searxng, params.categories?.split(",") ?? []);
}

describe("单源执行器的类别感知超时", () => {
  it("命中类别 → 用类别超时", () => {
    const cfg = makeConfig({ searxng: { timeout_ms: 10000 }, search: { category_timeout_ms: { science: 25000 } } });
    expect(timeout({ query: "q", categories: "science" }, cfg)).toBe(25000);
  });

  it("未命中 / 未指定类别 → 回落 searxngTimeoutMs", () => {
    const cfg = makeConfig({ searxng: { timeout_ms: 10000 }, search: { category_timeout_ms: { science: 25000 } } });
    expect(timeout({ query: "q" }, cfg)).toBe(10000);
    expect(timeout({ query: "q", categories: "news" }, cfg)).toBe(10000);
  });

  it("多类别按顺序取第一个命中", () => {
    const cfg = makeConfig({
      searxng: { timeout_ms: 10000 },
      search: { category_timeout_ms: { science: 25000, news: 15000 } },
    });
    expect(timeout({ query: "q", categories: "news,science" }, cfg)).toBe(15000);
    expect(timeout({ query: "q", categories: "science,news" }, cfg)).toBe(25000);
  });

  it("未配置 category_timeout_ms 时使用 SearXNG 默认超时", () => {
    const cfg = makeConfig({ searxng: { timeout_ms: 10000 }, search: { category_timeout_ms: {} } });
    expect(timeout({ query: "q", categories: "science" }, cfg)).toBe(10000);
  });
});
