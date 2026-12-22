import { afterEach, describe, expect, it } from "vitest";
import { resetExternalEngineProvidersForTests } from "../src/engines/registry.js";
import { createPythonBridge } from "../src/python/bridge.js";
import { closeGatewayRuntime } from "../src/server.js";
import { parseRenderedResults, renderedResultHeader } from "./helpers/source-rerank.js";
import {
  buildGatewayConfig,
  callGatewaySearch,
  createTempRoot,
  getFreeLoopbackPort,
  loadGatewayConfig,
  mcpSourceConfig,
  removeTempRoot,
  searxngSourceConfig,
  startGateway,
  type GatewayHandle,
} from "./helpers/stateless-gateway.js";
import {
  jsonSearxngReply,
  makeVendorItem,
  startMcpHttpFixture,
  startSearxngLoopback,
  type HttpRequestRecord,
  type McpHttpFixture,
  type McpToolOutcome,
} from "./helpers/stateless-loopback.js";

interface VendorSpec {
  id: string;
  categories: string[];
  displayName?: string;
  aliases?: string[];
  description?: string;
}

interface VendorGateway {
  gateway: GatewayHandle;
  fixtures: Record<string, McpHttpFixture>;
}

const cleanups: Array<() => Promise<void> | void> = [];

function defer(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

function tempRoot(prefix: string): string {
  const root = createTempRoot(prefix);
  defer(() => removeTempRoot(root));
  return root;
}

function vendorOutcome(id: string): McpToolOutcome {
  return {
    kind: "ok",
    hits: [makeVendorItem(`https://vendor.example/${id}`, `HIT_FROM_${id}`, 0.9)],
  };
}

function vendorSourceConfig(spec: VendorSpec, url: string): Record<string, unknown> {
  const config: Record<string, unknown> = {
    ...mcpSourceConfig({ type: "http", url }),
    categories: spec.categories,
  };
  if (spec.displayName !== undefined) config.display_name = spec.displayName;
  if (spec.aliases !== undefined) config.aliases = spec.aliases;
  if (spec.description !== undefined) config.description = spec.description;
  return config;
}

async function bootVendorGateway(specs: readonly VendorSpec[]): Promise<VendorGateway> {
  const root = tempRoot("asg-fuzzy-match-");
  const fixtures: Record<string, McpHttpFixture> = {};
  const sources: Record<string, unknown> = {};
  for (const spec of specs) {
    const fixture = await startMcpHttpFixture({ respond: () => vendorOutcome(spec.id) });
    defer(() => fixture.close());
    fixtures[spec.id] = fixture;
    sources[spec.id] = vendorSourceConfig(spec, fixture.url);
  }
  const port = await getFreeLoopbackPort();
  const loaded = loadGatewayConfig(root, buildGatewayConfig(root, port, sources));
  const gateway = await startGateway(loaded);
  defer(() => gateway.close());
  return { gateway, fixtures };
}

function fixedSearxngReply(
  idsByQuery: Record<string, readonly string[]>,
): (record: HttpRequestRecord) => ReturnType<typeof jsonSearxngReply> {
  return (record) =>
    jsonSearxngReply({
      results: (idsByQuery[record.query] ?? []).map((id, index) => ({
        url: `https://fuzzy.example/${id}`,
        title: `Hit ${id}`,
        content: `content ${id}`,
        engine: "mock",
        score: 0.9 - index * 0.01,
      })),
    });
}

async function bootSearxngReplyGateway(
  respond: (record: HttpRequestRecord) => ReturnType<typeof jsonSearxngReply>,
): Promise<{ gateway: GatewayHandle; searx: Awaited<ReturnType<typeof startSearxngLoopback>> }> {
  const root = tempRoot("asg-fuzzy-variants-");
  const searx = await startSearxngLoopback({ respond });
  defer(() => searx.close());
  const port = await getFreeLoopbackPort();
  const loaded = loadGatewayConfig(
    root,
    buildGatewayConfig(root, port, { web: searxngSourceConfig(searx.url) }),
  );
  const gateway = await startGateway(loaded);
  defer(() => gateway.close());
  return { gateway, searx };
}

async function bootSearxngGateway(
  idsByQuery: Record<string, readonly string[]>,
): Promise<{ gateway: GatewayHandle; searx: Awaited<ReturnType<typeof startSearxngLoopback>> }> {
  return bootSearxngReplyGateway(fixedSearxngReply(idsByQuery));
}

function renderedUrls(text: string): string[] {
  return parseRenderedResults(text)
    .map((item) => item.url)
    .filter((url): url is string => url !== undefined)
    .sort();
}

function totalFixtureCalls(fixtures: Record<string, McpHttpFixture>): number {
  return Object.values(fixtures).reduce((sum, fixture) => sum + fixture.calls.length, 0);
}

function clearFixtures(fixtures: Record<string, McpHttpFixture>): void {
  for (const fixture of Object.values(fixtures)) fixture.clear();
}

function invalidSearchText(reply: { isError: boolean; text: string }): void {
  expect(reply.isError).toBe(true);
  expect(reply.text.trim().length).toBeGreaterThan(0);
  expect(reply.text.startsWith("[SEARCH_INVALID]")).toBe(true);
}

type SearchCallOutcome =
  | { called: true; reply: Awaited<ReturnType<typeof callGatewaySearch>> }
  | { called: false; message: string };

async function callSearchForRejection(
  gateway: GatewayHandle,
  args: Record<string, unknown>,
): Promise<SearchCallOutcome> {
  try {
    return { called: true, reply: await callGatewaySearch(gateway.client, args) };
  } catch (error) {
    return { called: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function rejectedSearchText(
  gateway: GatewayHandle,
  args: Record<string, unknown>,
): Promise<string> {
  const outcome = await callSearchForRejection(gateway, args);
  if (!outcome.called) {
    expect(outcome.message.trim().length).toBeGreaterThan(0);
    return outcome.message;
  }
  expect(outcome.reply.isError).toBe(true);
  expect(outcome.reply.text.trim().length).toBeGreaterThan(0);
  return outcome.reply.text;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  resetExternalEngineProvidersForTests();
  await closeGatewayRuntime();
});

describe("搜索入口 match=fuzzy 能力目录近似匹配", () => {
  it("默认精确拒绝近似源标识，match=fuzzy 才按源标识近似选中唯一源", async () => {
    const { gateway, fixtures } = await bootVendorGateway([
      {
        id: "local_searx",
        categories: ["general", "periodic_news"],
        displayName: "Local Search",
        aliases: ["local_sx"],
        description: "本地网页检索",
      },
      {
        id: "atlas_notes",
        categories: ["general", "annual_reports"],
        displayName: "Atlas Notes",
        aliases: ["atlas_docs"],
        description: "年度报告检索",
      },
    ]);

    const exactDefault = await callGatewaySearch(gateway.client, {
      query: "fuzzy source",
      engines: ["local_serax"],
      categories: ["general"],
    });
    invalidSearchText(exactDefault);
    expect(totalFixtureCalls(fixtures)).toBe(0);

    const fuzzy = await callGatewaySearch(gateway.client, {
      query: "fuzzy source",
      engines: ["local_serax"],
      categories: ["general"],
      match: "fuzzy",
    });
    expect(fuzzy.isError, fuzzy.text).toBe(false);
    expect(fuzzy.text).toContain("HIT_FROM_local_searx");
    expect(fixtures.local_searx!.calls).toHaveLength(1);
    expect(fixtures.local_searx!.calls[0]?.arguments.q).toBe("fuzzy source");
    expect(fixtures.atlas_notes!.calls).toHaveLength(0);
  });

  it("match=fuzzy 近似匹配类别，歧义与无匹配在出站前拒绝且不扩大默认源", async () => {
    const { gateway, fixtures } = await bootVendorGateway([
      {
        id: "local_searx",
        categories: ["general", "periodic_news", "analytics_news"],
        displayName: "Local Search",
        aliases: ["local_sx"],
        description: "本地网页检索",
      },
      {
        id: "atlas_notes",
        categories: ["general", "annual_reports", "analytics_newz"],
        displayName: "Atlas Notes",
        aliases: ["atlas_docs"],
        description: "年度报告检索",
      },
    ]);

    const fuzzyCategory = await callGatewaySearch(gateway.client, {
      query: "periodic category",
      categories: ["periodic_newz"],
      match: "fuzzy",
    });
    expect(fuzzyCategory.isError, fuzzyCategory.text).toBe(false);
    expect(fuzzyCategory.text).toContain("HIT_FROM_local_searx");
    expect(fixtures.local_searx!.calls).toHaveLength(1);
    expect(fixtures.atlas_notes!.calls).toHaveLength(0);

    clearFixtures(fixtures);
    const ambiguousCategory = await callGatewaySearch(gateway.client, {
      query: "ambiguous category",
      categories: ["analytics_new"],
      match: "fuzzy",
    });
    invalidSearchText(ambiguousCategory);
    expect(ambiguousCategory.text).toMatch(/歧义|多个|ambiguous/i);
    expect(totalFixtureCalls(fixtures)).toBe(0);

    const exactCategory = await callGatewaySearch(gateway.client, {
      query: "exact category",
      categories: ["analytics_news"],
      match: "fuzzy",
    });
    expect(exactCategory.isError, exactCategory.text).toBe(false);
    expect(exactCategory.text).toContain("HIT_FROM_local_searx");
    expect(fixtures.local_searx!.calls).toHaveLength(1);
    expect(fixtures.atlas_notes!.calls).toHaveLength(0);

    clearFixtures(fixtures);
    const noCategory = await callGatewaySearch(gateway.client, {
      query: "missing category",
      categories: ["zz_unmatched_category"],
      match: "fuzzy",
    });
    invalidSearchText(noCategory);
    expect(totalFixtureCalls(fixtures)).toBe(0);

    const noEngine = await callGatewaySearch(gateway.client, {
      query: "missing engine",
      engines: ["zz_unmatched_source"],
      categories: ["general"],
      match: "fuzzy",
    });
    invalidSearchText(noEngine);
    expect(totalFixtureCalls(fixtures)).toBe(0);
  });

  it("match=fuzzy 的 engines 不用仅在描述中出现的关键词命中源", async () => {
    const { gateway, fixtures } = await bootVendorGateway([
      {
        id: "local_searx",
        categories: ["general"],
        displayName: "Local Search",
        aliases: ["local_sx"],
        description: "可检索 abyssal_coral 观测数据",
      },
      {
        id: "atlas_notes",
        categories: ["general"],
        displayName: "Atlas Notes",
        aliases: ["atlas_docs"],
        description: "年度报告检索",
      },
    ]);

    const byDescription = await callGatewaySearch(gateway.client, {
      query: "description keyword",
      engines: ["abyssal_coral"],
      categories: ["general"],
      match: "fuzzy",
    });
    invalidSearchText(byDescription);
    expect(totalFixtureCalls(fixtures)).toBe(0);
  });

  it("match=fuzzy 的 engines 空白、空数组、逗号与字符串在参数校验阶段拒绝", async () => {
    const { gateway, fixtures } = await bootVendorGateway([
      {
        id: "local_searx",
        categories: ["general"],
        displayName: "Local Search",
        aliases: ["local_sx"],
      },
      {
        id: "atlas_notes",
        categories: ["general"],
        displayName: "Atlas Notes",
        aliases: ["atlas_docs"],
      },
    ]);

    for (const engines of [["   "], [], ["local_serax,atlas_notes"], "local_serax"] as unknown[]) {
      const text = await rejectedSearchText(gateway, {
        query: "blank engines",
        engines,
        categories: ["general"],
        match: "fuzzy",
      });
      expect(text).toContain("Input validation error");
      expect(text).toContain("engines");
      expect(totalFixtureCalls(fixtures)).toBe(0);
    }
  });

  it("match=fuzzy 下源标识歧义拒绝，精确 sourceId 优先于近似命中", async () => {
    const { gateway, fixtures } = await bootVendorGateway([
      { id: "search_alpha", categories: ["general"], displayName: "Search Alpha" },
      { id: "search_alpah", categories: ["general"], displayName: "Search Alpah" },
    ]);

    const ambiguous = await callGatewaySearch(gateway.client, {
      query: "ambiguous engine",
      engines: ["search_alpa"],
      categories: ["general"],
      match: "fuzzy",
    });
    invalidSearchText(ambiguous);
    expect(ambiguous.text).toMatch(/歧义|多个|ambiguous/i);
    expect(totalFixtureCalls(fixtures)).toBe(0);

    const exact = await callGatewaySearch(gateway.client, {
      query: "exact engine",
      engines: ["search_alpha"],
      categories: ["general"],
      match: "fuzzy",
    });
    expect(exact.isError, exact.text).toBe(false);
    expect(exact.text).toContain("HIT_FROM_search_alpha");
    expect(fixtures.search_alpha!.calls).toHaveLength(1);
    expect(fixtures.search_alpah!.calls).toHaveLength(0);
  });
});

describe("搜索入口 variants 与 match=fuzzy 自动查询变体", () => {
  it("variants 与原 query 去重后真实多次上游检索，融合去重并统一应用 limit", async () => {
    const { gateway, searx } = await bootSearxngGateway({
      alpha: ["a", "shared"],
      beta: ["shared", "b"],
      gamma: ["b", "c"],
    });

    const combined = await callGatewaySearch(gateway.client, {
      query: "alpha",
      variants: ["beta", "alpha", "gamma"],
      categories: ["general"],
      engines: ["web"],
      limit: 10,
    });
    expect(combined.isError, combined.text).toBe(false);
    const queries = searx.searchRequests.map((request) => request.query);
    expect(queries).toHaveLength(3);
    expect(queries.slice().sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(renderedUrls(combined.text)).toEqual([
      "https://fuzzy.example/a",
      "https://fuzzy.example/b",
      "https://fuzzy.example/c",
      "https://fuzzy.example/shared",
    ]);
    expect(renderedResultHeader(combined.text)?.count).toBe(4);

    searx.clear();
    const limited = await callGatewaySearch(gateway.client, {
      query: "alpha",
      variants: ["beta", "alpha", "gamma"],
      categories: ["general"],
      engines: ["web"],
      limit: 2,
    });
    expect(limited.isError, limited.text).toBe(false);
    const limitedQueries = searx.searchRequests.map((request) => request.query);
    expect(limitedQueries.slice().sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(parseRenderedResults(limited.text)).toHaveLength(2);
    expect(renderedResultHeader(limited.text)?.count).toBe(2);
  });

  it("单个变体上游失败时仍交付其余成功结果，并实际请求所有去重变体", async () => {
    const successReply = fixedSearxngReply({ alpha: ["a"], beta: ["b"], gamma: ["c"] });
    const { gateway, searx } = await bootSearxngReplyGateway((record) => {
      if (record.query === "beta") return jsonSearxngReply({ error: "variant failed" }, 500);
      return successReply(record);
    });

    const reply = await callGatewaySearch(gateway.client, {
      query: "alpha",
      variants: ["beta", "gamma"],
      categories: ["general"],
      engines: ["web"],
      limit: 10,
    });
    expect(reply.isError, reply.text).toBe(false);
    const queries = searx.searchRequests.map((request) => request.query);
    expect(queries).toHaveLength(3);
    expect(queries.slice().sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(renderedUrls(reply.text)).toEqual([
      "https://fuzzy.example/a",
      "https://fuzzy.example/c",
    ]);
    expect(reply.text).not.toContain("https://fuzzy.example/b");
    expect(renderedResultHeader(reply.text)?.count).toBe(2);
  });

  it("variants 超过 3 项、空白或类型非法时在出站前拒绝", async () => {
    const { gateway, searx } = await bootSearxngGateway({ alpha: ["a"] });
    const invalidCases: unknown[] = [
      ["a", "b", "c", "d"],
      ["ok", "   "],
      ["ok", ""],
      ["ok", 42],
    ];
    for (const variants of invalidCases) {
      const text = await rejectedSearchText(gateway, {
        query: "alpha",
        variants,
        categories: ["general"],
        engines: ["web"],
      });
      expect(text.length).toBeGreaterThan(0);
      expect(searx.searchRequests).toHaveLength(0);
    }
  });

  it("match=fuzzy 自动生成全角归一化查询变体并额外召回，默认精确不生成", async () => {
    const { gateway, searx } = await bootSearxngGateway({
      "ＡＢＣ": ["fullwidth"],
      ABC: ["ascii"],
    });

    const exact = await callGatewaySearch(gateway.client, {
      query: "ＡＢＣ",
      categories: ["general"],
      engines: ["web"],
    });
    expect(exact.isError, exact.text).toBe(false);
    expect(searx.searchRequests.map((request) => request.query)).toEqual(["ＡＢＣ"]);
    expect(renderedUrls(exact.text)).toEqual(["https://fuzzy.example/fullwidth"]);

    searx.clear();
    const fuzzy = await callGatewaySearch(gateway.client, {
      query: "ＡＢＣ",
      categories: ["general"],
      engines: ["web"],
      match: "fuzzy",
    });
    expect(fuzzy.isError, fuzzy.text).toBe(false);
    const queries = searx.searchRequests.map((request) => request.query);
    expect(new Set(queries)).toEqual(new Set(["ＡＢＣ", "ABC"]));
    expect(queries.length).toBeGreaterThanOrEqual(2);
    expect(renderedUrls(fuzzy.text)).toEqual([
      "https://fuzzy.example/ascii",
      "https://fuzzy.example/fullwidth",
    ]);
  });

  it("包含 @ 的对象引用不自动生成查询变体", async () => {
    const { gateway, searx } = await bootSearxngGateway({
      "example@item=one-two": ["object"],
    });
    const reply = await callGatewaySearch(gateway.client, {
      query: "example@item=one-two",
      categories: ["general"],
      engines: ["web"],
      match: "fuzzy",
    });
    expect(reply.isError, reply.text).toBe(false);
    expect(searx.searchRequests.map((request) => request.query)).toEqual([
      "example@item=one-two",
    ]);
    expect(renderedUrls(reply.text)).toEqual(["https://fuzzy.example/object"]);
  });

  it("Python 桥接将 search 的 match 与 variants 传入正式搜索参数", async () => {
    const seen: unknown[] = [];
    const bridge = createPythonBridge({
      search: async (params) => {
        seen.push(params);
        return { ok: true, text: "", results: [] };
      },
      fetch: async () => ({ ok: true, text: "" }),
      resolve: async (ref) => ({ ok: true, ref, text: "" }),
      discover: async () => ({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] }),
      publish: async () => ({}),
    });
    const signal = new AbortController().signal;

    await bridge(
      "search",
      {
        query: "alpha",
        engines: ["web"],
        categories: ["general"],
        match: "fuzzy",
        variants: ["beta", "gamma"],
      },
      signal,
    );

    expect(seen).toEqual([
      {
        query: "alpha",
        engines: "web",
        categories: "general",
        match: "fuzzy",
        variants: ["beta", "gamma"],
        signal,
      },
    ]);
  });
});
