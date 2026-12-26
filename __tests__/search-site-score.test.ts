import { afterEach, describe, expect, it } from "vitest";
import type {
  EngineProvider,
  EngineRuntime,
  GatewaySearchResult,
  SearchCandidate,
} from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import {
  createSearchService,
  type SearchMetrics,
  type SearchOutcome,
} from "../src/search/service.js";
import { parseSiteConstraint, urlMatchesDomain } from "../src/search/site-constraint.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const openFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };

afterEach(() => {
  resetExternalEngineProvidersForTests();
});

interface SourceSpec {
  name: string;
  results: SearchCandidate[];
}

function provider(spec: SourceSpec): EngineProvider {
  const id = `gateway.search:${spec.name}`;
  return {
    id,
    group: "gateway.search",
    name: spec.name,
    kind: "gateway",
    displayName: spec.name,
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    enabled: () => true,
    runtime: {
      kind: "search",
      async search(): Promise<GatewaySearchResult> {
        return { ok: true, latencyMs: 1, results: spec.results.map((item) => ({ ...item })) };
      },
    },
  };
}

function makeService(specs: SourceSpec[], metrics?: SearchMetrics[]) {
  setExternalEngineProviders(specs.map(provider));
  const ids = specs.map((spec) => `gateway.search:${spec.name}`);
  const settings = makeSettings({
    search: {
      routing: {
        categories: {
          general: { mode: "auto", resident: ids },
        },
      },
    },
    rerank: { enabled: false, engine_boost: {} },
    embedding: { enabled: false },
  });
  return createSearchService(
    searchServiceDeps(settings, makeSecrets()),
    openFilter,
    silentLogger,
    metrics ? { metricsSink: (item) => metrics.push(item) } : {},
  );
}

function web(ref: string, text: string, score?: number): SearchCandidate {
  return { ref: `web@${ref}`, text, ...(score === undefined ? {} : { score }) };
}

function urlsOf(outcome: SearchOutcome): Array<string | undefined> {
  return (outcome.results ?? []).map((item) => item.url);
}

function displayedScore(outcome: SearchOutcome, index: number): number | undefined {
  const item = outcome.results?.[index];
  return item?.fusionScore ?? item?.score;
}

describe("site: 域名约束（#11）", () => {
  it("多源混合候选在截断前按主机名过滤，支持子域名且排除形似域名", async () => {
    const metrics: SearchMetrics[] = [];
    const service = makeService([
      {
        name: "alpha",
        results: [
          web("https://www.bilibili.com/video/1", "Bilibili Video"),
          web("https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout", "MDN Timeout"),
          web("https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal", "MDN Signal"),
        ],
      },
      {
        name: "beta",
        results: [
          web("https://zhuanlan.zhihu.com/p/1", "Zhihu Post"),
          web("https://developer.mozilla.org.evil.example/fake", "Lookalike Evil"),
          web("https://docs.developer.mozilla.org/en-US/docs/Web/API", "MDN Subdomain"),
        ],
      },
    ], metrics);

    const outcome = await service.search({
      query: "site:developer.mozilla.org AbortSignal.timeout examples",
      numResults: 3,
    });

    expect(outcome.ok, outcome.text).toBe(true);
    expect(urlsOf(outcome)).toEqual([
      "https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout",
      "https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal",
      "https://docs.developer.mozilla.org/en-US/docs/Web/API",
    ]);
    expect(outcome.text).toContain("MDN Timeout");
    expect(outcome.text).toContain("MDN Signal");
    expect(outcome.text).toContain("MDN Subdomain");
    expect(outcome.text).not.toContain("Bilibili Video");
    expect(outcome.text).not.toContain("Zhihu Post");
    expect(outcome.text).not.toContain("Lookalike Evil");
    expect(outcome.text).toContain("已执行 site: 主机名约束");
    expect(metrics.at(-1)).toMatchObject({ finalCount: 3 });
  });

  it("合规候选排名靠后时也不会被站外结果挤掉 num_results 名额", async () => {
    const service = makeService([
      {
        name: "alpha",
        results: [
          web("https://www.bilibili.com/video/top", "Off Site Top"),
          web("https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout", "Compliant Lower"),
        ],
      },
    ]);

    const outcome = await service.search({
      query: "site:developer.mozilla.org AbortSignal.timeout",
      numResults: 1,
    });

    expect(outcome.ok, outcome.text).toBe(true);
    expect(urlsOf(outcome)).toEqual([
      "https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout",
    ]);
    expect(outcome.text).toContain("Compliant Lower");
    expect(outcome.text).not.toContain("Off Site Top");
  });

  it("过滤后没有合规结果时返回空结果并明确提示无匹配", async () => {
    const metrics: SearchMetrics[] = [];
    const service = makeService([
      {
        name: "alpha",
        results: [
          web("https://www.bilibili.com/video/1", "Off Site One"),
          web("https://zhuanlan.zhihu.com/p/1", "Off Site Two"),
        ],
      },
    ], metrics);

    const outcome = await service.search({
      query: "site:developer.mozilla.org AbortSignal.timeout examples",
      numResults: 5,
    });

    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.results).toEqual([]);
    expect(outcome.text).not.toContain("Off Site One");
    expect(outcome.text).not.toContain("Off Site Two");
    expect(outcome.text).toContain("没有符合 site:");
    expect(outcome.text).toContain("无匹配");
    expect(metrics.at(-1)).toMatchObject({ finalCount: 0, outcome: "filtered_empty" });
  });

  it("无法识别的 site: 语法显式提示且不静默按普通搜索处理", async () => {
    const service = makeService([
      {
        name: "alpha",
        results: [
          web("https://developer.mozilla.org/a", "MDN Hit"),
          web("https://other.example/b", "Other Hit"),
        ],
      },
    ]);

    const outcome = await service.search({
      query: "site:https://developer.mozilla.org AbortSignal.timeout",
      numResults: 5,
    });

    expect(outcome.ok, outcome.text).toBe(true);
    // 语法无法识别时不臆测主机，保留候选，但明确告知未执行约束。
    expect(urlsOf(outcome)).toEqual([
      "https://developer.mozilla.org/a",
      "https://other.example/b",
    ]);
    expect(outcome.text).toContain("无法识别 site:");
    expect(outcome.text).toContain("未执行");
  });

  it("site: 与 min_score 共同在聚合后截断前生效", async () => {
    const service = makeService([
      {
        name: "alpha",
        results: [
          web("https://offsite.example/top", "Off Site Top", 0.95),
          web("https://developer.mozilla.org/ok", "MDN Kept", 0.9),
          web("https://developer.mozilla.org/low", "MDN Low Score", 0.7),
        ],
      },
    ]);

    const outcome = await service.search({
      query: "site:developer.mozilla.org AbortSignal",
      minScore: 0.8,
      numResults: 2,
    });

    expect(outcome.ok, outcome.text).toBe(true);
    expect(urlsOf(outcome)).toEqual(["https://developer.mozilla.org/ok"]);
    expect(outcome.text).toContain("MDN Kept");
    expect(outcome.text).not.toContain("Off Site Top");
    expect(outcome.text).not.toContain("MDN Low Score");
    expect(outcome.text).toContain("已过滤 1 条不匹配结果");
  });

  it("空 site: 与通配写法均视为无法识别，不能悄悄过滤或放行", async () => {
    const service = makeService([
      {
        name: "alpha",
        results: [web("https://a.example/1", "A"), web("https://b.example/2", "B")],
      },
    ]);

    for (const query of ["site: foo", "site:*.example.com foo", "site:example.com:80 foo", "site:example.com: foo"]) {
      const outcome = await service.search({ query, numResults: 5 });
      expect(outcome.ok, outcome.text).toBe(true);
      expect(urlsOf(outcome)).toEqual(["https://a.example/1", "https://b.example/2"]);
      expect(outcome.text).toContain("无法识别 site:");
      expect(outcome.text).toContain("未执行");
    }
  });

  it("带端口或尾部空端口的 site: 不会因 URL 规范化被当成裸域名", () => {
    for (const token of ["site:example.com:80", "site:example.com:", "site:example.com:443"]) {
      expect(parseSiteConstraint(`${token} query`)).toEqual({
        domains: [],
        invalidTokens: [token],
      });
    }
  });

  it("保留合法 IPv6 的 site: 约束", () => {
    expect(parseSiteConstraint("site:[2001:DB8::1] query")).toEqual({
      domains: ["[2001:db8::1]"],
      invalidTokens: [],
    });
    expect(parseSiteConstraint("site:[2001:db8::1]:80 query")).toEqual({
      domains: [],
      invalidTokens: ["site:[2001:db8::1]:80"],
    });
    expect(urlMatchesDomain("http://[2001:db8::1]/a", "[2001:db8::1]")).toBe(true);
    expect(urlMatchesDomain("https://[2001:db8::2]/a", "[2001:db8::1]")).toBe(false);
  });

  it("urlMatchesDomain 仅匹配 HTTP(S) URL，排除 ftp 等协议", () => {
    expect(urlMatchesDomain("ftp://example.com/file", "example.com")).toBe(false);
    expect(urlMatchesDomain("ftp://docs.example.com/file", "example.com")).toBe(false);
    expect(urlMatchesDomain("http://example.com/a", "example.com")).toBe(true);
    expect(urlMatchesDomain("https://docs.example.com/a", "example.com")).toBe(true);
  });
});

describe("min_score 按最终展示分数过滤（#13）", () => {
  it("多源融合后按展示分过滤，不按源内原始分过早过滤或放行", async () => {
    const metrics: SearchMetrics[] = [];
    const service = makeService([
      {
        name: "alpha",
        results: [
          web("https://alpha.example/top", "Alpha Top", 0.1),
          web("https://alpha.example/mid", "Alpha Mid", 0.2),
          web("https://alpha.example/low", "Alpha Low", 0.3),
        ],
      },
      {
        name: "beta",
        results: [
          web("https://beta.example/top", "Beta Top"),
          web("https://beta.example/mid", "Beta Mid"),
          web("https://beta.example/low", "Beta Low"),
        ],
      },
    ], metrics);

    const outcome = await service.search({
      query: "min_score final display score",
      minScore: 0.99,
      numResults: 8,
    });

    expect(outcome.ok, outcome.text).toBe(true);
    const items = outcome.results ?? [];
    expect(items.map((item) => item.text)).toEqual(["Alpha Top", "Beta Top"]);
    expect(items.map((_, index) => displayedScore(outcome, index))).toEqual([1, 1]);
    expect(outcome.text).toContain("Alpha Top");
    expect(outcome.text).toContain("Beta Top");
    expect(outcome.text).not.toContain("Alpha Mid");
    expect(outcome.text).not.toContain("Beta Mid");
    expect(outcome.text).not.toContain("score 0.67");
    expect(outcome.text).not.toContain("score 0.33");
    expect(metrics.at(-1)).toMatchObject({ finalCount: 2 });
  });

  it("单源按展示原始分过滤，阈值边界包含等号，缺失分保留且不伪造", async () => {
    const service = makeService([
      {
        name: "alpha",
        results: [
          web("https://alpha.example/low", "Low Below", 0.59),
          web("https://alpha.example/edge", "Edge Equal", 0.6),
          web("https://alpha.example/high", "High Above", 0.9),
          web("https://alpha.example/missing", "Missing Score"),
        ],
      },
    ]);

    const outcome = await service.search({
      query: "single source boundary score",
      minScore: 0.6,
      numResults: 10,
    });

    expect(outcome.ok, outcome.text).toBe(true);
    expect((outcome.results ?? []).map((item) => item.text)).toEqual([
      "Edge Equal",
      "High Above",
      "Missing Score",
    ]);
    const missing = outcome.results?.[2];
    expect(missing?.score).toBeUndefined();
    expect(missing?.fusionScore).toBeUndefined();
    expect(outcome.text).not.toContain("Low Below");
    expect(outcome.text).toContain("Edge Equal");
    const missingLine = outcome.text.split("\n").find((line) => line.includes("Missing Score"));
    expect(missingLine).toBeDefined();
    expect(missingLine).not.toContain("score ");
  });

  it("min_score 过滤后仍按 num_results 截断", async () => {
    const service = makeService([
      {
        name: "alpha",
        results: [
          web("https://alpha.example/a", "Alpha A", 0.9),
          web("https://alpha.example/b", "Alpha B", 0.8),
          web("https://alpha.example/c", "Alpha C", 0.2),
        ],
      },
    ]);

    const outcome = await service.search({
      query: "filter then truncate",
      minScore: 0.5,
      numResults: 1,
    });

    expect(outcome.ok, outcome.text).toBe(true);
    expect(urlsOf(outcome)).toEqual(["https://alpha.example/a"]);
    expect(outcome.text).toContain("Alpha A");
    expect(outcome.text).not.toContain("Alpha B");
    expect(outcome.text).not.toContain("Alpha C");
  });

  it("min_score 过滤掉全部结果时返回空结果并记为 filtered_empty", async () => {
    const metrics: SearchMetrics[] = [];
    const service = makeService([
      {
        name: "alpha",
        results: [web("https://alpha.example/low", "Alpha Low", 0.2)],
      },
    ], metrics);

    const outcome = await service.search({
      query: "all below score",
      minScore: 0.9,
      numResults: 5,
    });

    expect(outcome.ok, outcome.text).toBe(true);
    expect(outcome.results).toEqual([]);
    expect(outcome.text).not.toContain("Alpha Low");
    expect(outcome.text).toContain("没有找到结果");
    expect(metrics.at(-1)).toMatchObject({ finalCount: 0, outcome: "filtered_empty" });
  });
});
