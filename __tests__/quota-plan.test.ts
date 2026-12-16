import { describe, expect, it } from "vitest";
import { parseQuotaLedger, resolveSearxngTimeout } from "../src/search/service.js";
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

function timeout(params: Parameters<typeof resolveSearxngTimeout>[0], cfg: Settings): number {
  return resolveSearxngTimeout(params, { search: cfg.search, searxng: cfg.searxng });
}

describe("parseQuotaLedger", () => {
  it("解析合法台账", () => {
    const l = parseQuotaLedger({
      engines: { exaapi: { type: "monthly", window: "2026-10", limit: 2250, used: 5 } },
    });
    expect(l?.exaapi).toEqual({ type: "monthly", window: "2026-10", limit: 2250, used: 5 });
  });

  it("结构非法 → undefined（优雅降级）", () => {
    expect(parseQuotaLedger(null)).toBeUndefined();
    expect(parseQuotaLedger({})).toBeUndefined();
    expect(parseQuotaLedger({ engines: {} })).toEqual({});
    // 类型/数值非法条目被跳过
    expect(parseQuotaLedger({ engines: { x: { type: "bogus", limit: 1, used: 0 } } })).toEqual({});
    expect(parseQuotaLedger({ engines: { y: { type: "daily", limit: "NaN", used: 0 } } })).toEqual({});
  });
});

describe("resolveSearxngTimeout（类别感知超时，D18）", () => {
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

  it("未配置 category_timeout_ms → 等同旧行为", () => {
    const cfg = makeConfig({ searxng: { timeout_ms: 10000 }, search: { category_timeout_ms: {} } });
    expect(timeout({ query: "q", categories: "science" }, cfg)).toBe(10000);
  });
});
