import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cwd } from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CapabilitySearchResult } from "../src/capabilities/catalog.js";
import type { WebHit } from "../src/engines/web.js";
import { webSearchResult } from "../src/engines/web.js";
import type { EngineProvider } from "../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../src/engines/registry.js";
import type { FetchResolveOutcome, FetchService } from "../src/fetch/service.js";
import { createPythonBridge } from "../src/python/bridge.js";
import { runPython } from "../src/python/runner.js";
import {
  publicCandidate,
  type CleanedResult,
  type PublicSearchCandidate,
} from "../src/search/clean.js";
import { readSearchPage, saveSearchPages } from "../src/search/pagination.js";
import { createSearchPageStore, type SearchPageStore } from "../src/search/page-store.js";
import { createSearchService } from "../src/search/service.js";
import type {
  SearchOutcome,
  SearchParams,
  SearchServiceCall,
} from "../src/search/service-types.js";
import { createSilentLogger } from "./helpers/logger.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const PYTHON = process.env.PYTHON ?? "python3";
const ALLOWED_FIELDS = [
  "ref", "title", "url", "text", "sources", "engines", "score", "published_at",
  "range", "version", "key", "image_url", "thumbnail_url", "resolution",
  "image_format", "image_source",
];
const BASE_FIELDS = [
  "ref", "title", "url", "text", "sources", "engines", "score", "published_at",
  "version", "key",
];

afterEach(() => {
  resetExternalEngineProvidersForTests();
});

type SeenCall = { method: string; params: Record<string, unknown> };

async function runBridgeScript(bridge: ReturnType<typeof createPythonBridge>, code: string) {
  const seen: SeenCall[] = [];
  const result = await runPython({
    executable: PYTHON,
    cwd: cwd(),
    code,
    timeoutMs: 10_000,
    call: async (method, params, signal) => {
      seen.push({ method, params });
      return bridge(method, params, signal);
    },
  });
  return { result, seen };
}

function expectPyOk(result: Awaited<ReturnType<typeof runPython>>, stdout = "ok\n"): void {
  expect(result, result.stderr).toEqual({ exitCode: 0, stdout, stderr: "" });
}

function createBridgeWithSearch(search: SearchServiceCall) {
  const fetch = vi.fn<FetchService["fetch"]>(async () => ({ ok: true, text: "" }));
  const resolve = vi.fn<FetchService["resolve"]>(async (ref, params) => ({
    ok: true,
    ref,
    type: "test.item",
    ...(params?.version !== undefined ? { version: params.version } : {}),
    text: "",
  }) as FetchResolveOutcome);
  const discover = vi.fn(async (): Promise<CapabilitySearchResult> => ({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] }));
  const publish = vi.fn(async () => ({ ref: "file@test" }));
  const bridge = createPythonBridge({ search, fetch, resolve, discover, publish });
  return { bridge, fetch, resolve, discover, publish };
}

function webProvider(name: string, hits: WebHit[]): EngineProvider {
  return {
    id: `gateway.search:${name}`,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName: name,
    capabilities: () => [{ category: "general", requiresQuery: true }],
    available: () => true,
    enabled: () => true,
    runtime: { kind: "search", async search() { return webSearchResult(hits, 1); } },
  };
}

function serviceWithProviders(providers: EngineProvider[]) {
  const ids = providers.map((provider) => provider.id);
  setExternalEngineProviders(providers);
  const settings = makeSettings({
    ad_filter: { enabled: false },
    search: {
      routing: {
        categories: { general: { mode: "auto", rotating: ids, order: ids, fanout: ids.length } },
      },
    },
    rerank: { enabled: false, engine_boost: {} },
    embedding: { enabled: false },
    source_state: { persistent: false },
  });
  return createSearchService(
    searchServiceDeps(settings, makeSecrets()),
    { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 },
    createSilentLogger(),
  );
}

function rawCandidate(overrides: Partial<CleanedResult> = {}): CleanedResult {
  return {
    ref: "web@https://example.com/a",
    text: "标题 摘要",
    key: "article:1",
    version: "v1",
    score: 0.4,
    range: [0, 0],
    url: "https://example.com/a",
    display: { title: "标题", content: "摘要", publishedDate: "2024-01-02" },
    origins: [
      { sourceId: "gateway.search:alpha", rank: 1, ref: "web@https://example.com/a", score: 0.4, engines: ["exa", "brave"] },
      { sourceId: "gateway.search:beta", rank: 2, ref: "web@https://example.com/a", score: 0.6, engines: ["brave", "bing"] },
      { sourceId: "gateway.search:alpha", rank: 3, ref: "web@https://example.com/a", score: 0.2, engines: ["exa"] },
    ],
    fusionScore: 0.8,
    ...overrides,
  };
}

type StoreState = { next: number; pages: Map<string, string[]> };

function memoryStore(state: StoreState): SearchPageStore {
  return {
    save(pages) {
      const id = `mem-${state.next}`;
      state.next += 1;
      state.pages.set(id, [...pages]);
      return id;
    },
    read(id, page) {
      const pages = state.pages.get(id);
      if (!pages) return undefined;
      if (!Number.isSafeInteger(page) || page < 1 || page > pages.length) {
        throw new RangeError("page out of range");
      }
      return pages[page - 1];
    },
    close() {},
  };
}

describe("公开候选投影：单一来源、多源归并与空值", () => {
  it("多源稳定去重 sources/engines，网页标题摘要取 display，分数与有效范围一致", () => {
    const projected = publicCandidate(rawCandidate());
    expect(projected).toEqual({
      ref: "web@https://example.com/a",
      title: "标题",
      url: "https://example.com/a",
      text: "摘要",
      sources: ["gateway.search:alpha", "gateway.search:beta"],
      engines: ["exa", "brave", "bing"],
      score: 0.8,
      published_at: "2024-01-02",
      version: "v1",
      key: "article:1",
    });
    expect(projected).not.toHaveProperty("range");
    expect(Object.keys(projected).sort()).toEqual([...BASE_FIELDS].sort());
    expect(publicCandidate(projected)).toEqual(projected);
  });

  it("图片字段、非零有效范围与单来源数组保留，普通网页可省略图像字段", () => {
    const image = publicCandidate(rawCandidate({
      ref: "web@https://img.example/2.png",
      url: "https://source.example/page",
      text: "画面 说明",
      range: [1, 3],
      display: {
        title: "图片标题",
        content: "图片说明",
        publishedDate: "2024-03-04",
        imgSrc: "https://img.example/2.png",
        thumbnailSrc: "https://img.example/2-thumb.png",
        resolution: "800x600",
        imgFormat: "png",
        imgSource: "bing",
      },
      origins: [{ sourceId: "gateway.search:solo", rank: 1, ref: "web@https://img.example/2.png", engines: ["bing"] }],
    }));
    expect(image).toMatchObject({
      title: "图片标题",
      text: "图片说明",
      sources: ["gateway.search:solo"],
      engines: ["bing"],
      range: [1, 3],
      image_url: "https://img.example/2.png",
      thumbnail_url: "https://img.example/2-thumb.png",
      resolution: "800x600",
      image_format: "png",
      image_source: "bing",
    });
    const plain = publicCandidate(rawCandidate({ range: [0, 0] }));
    expect(plain).not.toHaveProperty("range");
    expect(plain).not.toHaveProperty("image_url");
    expect(publicCandidate(image)).toEqual(image);
  });

  it("对象候选保留原 text，缺失字段为 None、数组为空，旧已投影候选幂等", () => {
    const objectRow = publicCandidate({
      ref: "obj@item=1",
      text: "对象原正文",
      range: [0, 0],
      origins: [],
    });
    expect(objectRow).toEqual({
      ref: "obj@item=1",
      title: null,
      url: null,
      text: "对象原正文",
      sources: [],
      engines: [],
      score: null,
      published_at: null,
      version: null,
      key: null,
    });
    const legacy = publicCandidate({
      ref: "legacy@item=2",
      text: "旧分页正文",
      score: 0.5,
      range: [0, 0],
    } as PublicSearchCandidate);
    expect(legacy).toMatchObject({ text: "旧分页正文", score: 0.5, sources: [], engines: [] });
    expect(legacy).not.toHaveProperty("range");
  });
});

describe("真实搜索服务到 Python 桥接的公开候选", () => {
  it("多源归并保留真实来源 ID、底层 engines、标题摘要、日期与公开评分", async () => {
    const alpha = webProvider("alpha", [{
      url: "https://shared.example/a",
      title: "Alpha 标题",
      content: "Alpha 摘要",
      engine: "alpha",
      publishedDate: "2024-01-02",
    }]);
    const beta = webProvider("beta", [{
      url: "https://shared.example/a",
      title: "Beta 标题",
      content: "Beta 摘要",
      engine: "beta",
      publishedDate: "2024-02-03",
    }]);
    const service = serviceWithProviders([alpha, beta]);
    const internal = await service.search({ query: "多源", categories: "general", numResults: 10 });
    expect(internal.ok, internal.text).toBe(true);
    const merged = internal.results ?? [];
    expect(merged).toHaveLength(1);
    expect(merged[0]!.origins.map((origin) => origin.sourceId)).toEqual([
      "gateway.search:alpha",
      "gateway.search:beta",
    ]);
    const expectedScore = merged[0]!.fusionScore ?? merged[0]!.score;
    const { bridge } = createBridgeWithSearch((params) => service.search(params));
    const { result } = await runBridgeScript(bridge, [
      "from asg import search",
      "rows = search('多源', categories=['general'], limit=10)",
      "assert len(rows) == 1, rows",
      "row = rows[0]",
      "assert row['title'] == 'Alpha 标题', row",
      "assert row['text'] == 'Alpha 摘要', row",
      "assert row['url'] == 'https://shared.example/a', row",
      "assert row['sources'] == ['gateway.search:alpha', 'gateway.search:beta'], row",
      "assert row['engines'] == ['alpha', 'beta'], row",
      `assert abs(row['score'] - ${String(expectedScore)}) < 1e-9, row`,
      "assert row['published_at'] == '2024-01-02', row",
      "assert 'range' not in row, row",
      "assert all(key not in row for key in ('origins', 'display', 'fusionScore', 'rerankScore')), row",
      "print('multi_ok')",
    ].join("\n"));
    expectPyOk(result, "multi_ok\n");
  });

  it("单来源同样输出 sources/engines 数组且评分与展示 fusionScore 一致", async () => {
    const solo = webProvider("solo", [{
      url: "https://solo.example/x",
      title: "Solo 标题",
      content: "Solo 摘要",
      engine: "solo",
      score: 0.7,
      publishedDate: "2024-05-06",
    }]);
    const service = serviceWithProviders([solo]);
    const internal = await service.search({ query: "单源", categories: "general", numResults: 10 });
    expect(internal.ok, internal.text).toBe(true);
    const expectedScore = internal.results![0]!.fusionScore ?? internal.results![0]!.score;
    const { bridge } = createBridgeWithSearch((params) => service.search(params));
    const { result } = await runBridgeScript(bridge, [
      "from asg import search",
      "rows = search('单源', categories=['general'], limit=10)",
      "assert len(rows) == 1, rows",
      "row = rows[0]",
      "assert row['sources'] == ['gateway.search:solo'], row",
      "assert row['engines'] == ['solo'], row",
      `assert abs(row['score'] - ${String(expectedScore)}) < 1e-9, row`,
      "assert row['title'] == 'Solo 标题' and row['text'] == 'Solo 摘要', row",
      "assert row['published_at'] == '2024-05-06', row",
      "assert 'range' not in row, row",
      "print('solo_ok')",
    ].join("\n"));
    expectPyOk(result, "solo_ok\n");
  });
});

describe("Python 空值、fields 投影与直接读取", () => {
  it("默认固定键缺值为 None，显式 fields 按请求顺序填 None 且不输出不存在的键", async () => {
    const webRow = rawCandidate({
      display: { title: "仅标题" },
      text: "仅标题",
      range: [0, 0],
      key: undefined,
      version: undefined,
      score: undefined,
      fusionScore: undefined,
    });
    const objectRow: CleanedResult = {
      ref: "obj@item=1",
      text: "对象正文",
      range: [0, 0],
      origins: [],
    };
    const search = vi.fn<SearchServiceCall>(async () => ({
      ok: true,
      text: "",
      results: [webRow, objectRow],
    }));
    const { bridge } = createBridgeWithSearch(search);
    const fields = JSON.stringify(ALLOWED_FIELDS.filter((field) => field !== "ref").slice(0, 11));
    const { result } = await runBridgeScript(bridge, [
      "from asg import search",
      "rows = search('空值检查')",
      "web, obj = rows[0], rows[1]",
      `base = ${JSON.stringify(BASE_FIELDS)}`,
      "assert all(key in web for key in base), web",
      "assert web['title'] == '仅标题' and web['text'] is None, web",
      "assert web['published_at'] is None and web['score'] is None, web",
      "assert web['sources'] == ['gateway.search:alpha', 'gateway.search:beta'], web",
      "assert web['engines'] == ['exa', 'brave', 'bing'], web",
      "assert 'range' not in web and 'image_url' not in web, web",
      "assert obj['title'] is None and obj['url'] is None and obj['text'] == '对象正文', obj",
      "assert obj['sources'] == [] and obj['engines'] == [] and obj['version'] is None, obj",
      `selected = search('空值检查', fields=${fields})`,
      "assert all(list(row) == " + fields + " for row in selected), selected",
      "assert selected[1]['range'] is None and selected[1]['image_url'] is None, selected[1]",
      "assert selected[1]['sources'] == [] and selected[1]['engines'] == [], selected[1]",
      "assert selected[0]['score'] is None and selected[0]['key'] is None, selected[0]",
      "print('empty_ok')",
    ].join("\n"));
    expectPyOk(result, "empty_ok\n");
  });

  it("完整候选 version=None 可直接 fetch/resolve/scope，显式 version=None 仍拒绝", async () => {
    const candidate: CleanedResult = {
      ref: "obj@item=1",
      text: "对象正文",
      range: [0, 0],
      origins: [{ sourceId: "local_sx", rank: 1, ref: "obj@item=1", engines: ["local_sx"] }],
    };
    const search = vi.fn<SearchServiceCall>(async (params) => {
      if (params.query === "对象") return { ok: true, text: "", results: [candidate] };
      return { ok: true, text: "", results: [] };
    });
    const { bridge, fetch, resolve } = createBridgeWithSearch(search);
    const { result, seen } = await runBridgeScript(bridge, [
      "from asg import fetch, resolve, search",
      "row = search('对象')[0]",
      "assert row['version'] is None, row",
      "a = resolve(row)",
      "b = fetch(row)",
      "c = search('范围内', scope=row)",
      "assert a['ref'] == row['ref'] and b['ref'] == row['ref'], (a, b)",
      "assert len(c) == 0, c",
      "bad = [",
      "    lambda: resolve({'ref': 'obj@item=1', 'version': None}),",
      "    lambda: fetch({'ref': 'obj@item=1', 'version': None}),",
      "    lambda: search('非法', scope={'ref': 'obj@item=1', 'version': None}),",
      "    lambda: resolve(row, version=None),",
      "]",
      "for call in bad:",
      "    try:",
      "        call()",
      "    except (TypeError, ValueError):",
      "        pass",
      "    else:",
      "        raise AssertionError('非法 version=None 未拒绝')",
      "print('direct_ok')",
    ].join("\n"));
    expectPyOk(result, "direct_ok\n");
    expect(fetch).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenNthCalledWith(1, "obj@item=1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(resolve).toHaveBeenNthCalledWith(2, "obj@item=1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    for (const call of [resolve.mock.calls[0]![1], resolve.mock.calls[1]![1], search.mock.calls[1]![0]]) {
      expect(call).not.toHaveProperty("version");
    }
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1]![0]).toMatchObject({
      query: "范围内",
      scope: { ref: "obj@item=1" },
    });
    expect(seen.map((call) => call.method)).toEqual(["search", "resolve", "resolve", "search"]);
  });

  it("help(search) 列出全部允许字段、数组语义与投影说明", async () => {
    const search = vi.fn<SearchServiceCall>(async () => ({ ok: true, text: "", results: [] }));
    const { bridge } = createBridgeWithSearch(search);
    const { result } = await runBridgeScript(bridge, [
      "from asg import search",
      "text = search.__doc__",
      `for name in ${JSON.stringify(ALLOWED_FIELDS)}:`,
      "    assert name in text, name",
      "for word in ('fields', 'sources', 'engines', '0–0', '按请求顺序', 'page'):",
      "    assert word in text, word",
      "print('help_fields_ok')",
    ].join("\n"));
    expectPyOk(result, "help_fields_ok\n");
    expect(search).not.toHaveBeenCalled();
  });
});

describe("分页持久化公开候选全字段", () => {
  const sqliteAvailable = typeof process.getBuiltinModule?.("node:sqlite")?.DatabaseSync === "function";

  it.skipIf(!sqliteAvailable)("首个响应与 SQLite 重启后续页公开投影一致，保留 partial 与附加信息", async () => {
    const root = mkdtempSync(join(tmpdir(), "asg-python-fields-"));
    try {
      const first = rawCandidate({
        ref: "web@https://example.com/sqlite-1",
        text: "标题一 摘要一",
        key: "sq1",
        version: "v1",
        score: 0.4,
        fusionScore: 0.8,
        range: [0, 0],
        url: "https://example.com/sqlite-1",
        display: { title: "标题一", content: "摘要一", publishedDate: "2024-01-02" },
      });
      const second = rawCandidate({
        ref: "web@https://example.com/sqlite-2",
        text: "标题二 摘要二",
        key: "sq2",
        version: undefined,
        score: 0.5,
        fusionScore: 0.7,
        range: [2, 4],
        url: "https://example.com/sqlite-2",
        display: {
          title: "标题二",
          content: "摘要二",
          publishedDate: "2024-03-04",
          imgSrc: "https://img.example/sqlite-2.png",
          imgFormat: "png",
        },
      });
      const extras = {
        answers: ["直接回答"],
        corrections: ["纠错"],
        suggestions: ["建议"],
        infoboxes: [{ infobox: "信息框", content: "正文", urls: [{ title: "链接", url: "https://info.example/" }] }],
      };
      const store = createSearchPageStore(root);
      const firstOutcome = saveSearchPages(store, [first, second], 1, () => "rendered", true, extras);
      expect(firstOutcome.ok, firstOutcome.text).toBe(true);
      const id = firstOutcome.pagination!.search_id;
      expect(firstOutcome.partial).toBe(true);
      expect(firstOutcome.results).toEqual([publicCandidate(first)]);
      expect(firstOutcome.pagination).toMatchObject({ ...extras, partial: true });
      store.close();

      const reopened = createSearchPageStore(root);
      try {
        const page1 = readSearchPage(reopened, { query: id, page: 1 });
        const page2 = readSearchPage(reopened, { query: id, page: 2 });
        expect(page1.ok, page1.text).toBe(true);
        expect(page2.ok, page2.text).toBe(true);
        expect(page1.results).toEqual(firstOutcome.results);
        expect(page1.partial).toBe(true);
        expect(page1.pagination).toMatchObject({ ...extras, partial: true });
        expect(page2.results).toEqual([publicCandidate(second)]);
        expect(page2.partial).toBe(true);
        expect(page2.pagination).toMatchObject({ answers: [], corrections: [], suggestions: [], infoboxes: [], partial: true });
        expect(page2.results![0]).not.toHaveProperty("origins");
        expect(page2.results![0]).not.toHaveProperty("display");
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("存储前完成投影，重启/跨页读取保留标题、来源、engines、URL、评分与图片字段", async () => {
    const first = rawCandidate({
      ref: "web@https://example.com/1",
      text: "标题一 摘要一",
      key: "k1",
      version: "v1",
      score: 0.4,
      fusionScore: 0.8,
      range: [0, 0],
      url: "https://example.com/1",
      display: { title: "标题一", content: "摘要一", publishedDate: "2024-01-02" },
    });
    const second = rawCandidate({
      ref: "web@https://example.com/2",
      text: "标题二 摘要二",
      key: "k2",
      version: undefined,
      score: 0.5,
      fusionScore: 0.7,
      range: [1, 3],
      url: "https://source.example/page-2",
      display: {
        title: "标题二",
        content: "摘要二",
        publishedDate: "2024-03-04",
        imgSrc: "https://img.example/2.png",
        thumbnailSrc: "https://img.example/2-thumb.png",
        resolution: "640x480",
        imgFormat: "png",
        imgSource: "bing",
      },
      origins: [{ sourceId: "gateway.search:beta", rank: 1, ref: "web@https://example.com/2", engines: ["bing"] }],
    });
    const state: StoreState = { next: 1, pages: new Map() };
    const saved = saveSearchPages(memoryStore(state), [first, second], 1, () => "rendered");
    expect(saved.ok, saved.text).toBe(true);
    const id = saved.pagination!.search_id;
    const storedPageStrings = state.pages.get(id)!;
    expect(storedPageStrings).toHaveLength(2);
    expect(JSON.parse(storedPageStrings[0]!).results).toEqual([publicCandidate(first)]);
    expect(JSON.parse(storedPageStrings[1]!).results).toEqual([publicCandidate(second)]);
    for (const rawPage of storedPageStrings) {
      const stored = JSON.parse(rawPage) as { results: Record<string, unknown>[] };
      expect(stored.results[0]).not.toHaveProperty("origins");
      expect(stored.results[0]).not.toHaveProperty("display");
      expect(stored.results[0]).not.toHaveProperty("fusionScore");
    }

    const reopened = memoryStore(state);
    const readPage2 = readSearchPage(reopened, { query: id, page: 2 });
    expect(readPage2.ok).toBe(true);
    expect(readPage2.results).toEqual([publicCandidate(second)]);
    const search = vi.fn<SearchServiceCall>(async (params: SearchParams) => (
      params.page === undefined
        ? { ok: true, text: "", results: [] }
        : readSearchPage(reopened, params)
    ));
    const { bridge } = createBridgeWithSearch(search);
    const { result } = await runBridgeScript(bridge, [
      "from asg import search",
      `id = ${JSON.stringify(id)}`,
      "rows1 = search(id, page=1)",
      "rows2 = search(id, page=2)",
      "r1, r2 = rows1[0], rows2[0]",
      "assert rows1['search_id'] == id and rows2['page'] == 2, (rows1, rows2)",
      "assert r1['title'] == '标题一' and r1['text'] == '摘要一', r1",
      "assert r1['sources'] == ['gateway.search:alpha', 'gateway.search:beta'], r1",
      "assert r1['engines'] == ['exa', 'brave', 'bing'], r1",
      "assert r1['url'] == 'https://example.com/1' and r1['published_at'] == '2024-01-02', r1",
      "assert abs(r1['score'] - 0.8) < 1e-9 and r1['key'] == 'k1' and r1['version'] == 'v1', r1",
      "assert 'range' not in r1 and 'image_url' not in r1, r1",
      "assert r2['title'] == '标题二' and r2['text'] == '摘要二', r2",
      "assert r2['sources'] == ['gateway.search:beta'] and r2['engines'] == ['bing'], r2",
      "assert r2['url'] == 'https://source.example/page-2', r2",
      "assert r2['range'] == [1, 3] and r2['version'] is None, r2",
      "assert abs(r2['score'] - 0.7) < 1e-9 and r2['key'] == 'k2', r2",
      "assert r2['image_url'] == 'https://img.example/2.png', r2",
      "assert r2['thumbnail_url'] == 'https://img.example/2-thumb.png', r2",
      "assert r2['resolution'] == '640x480' and r2['image_format'] == 'png' and r2['image_source'] == 'bing', r2",
      "proj1 = search(id, page=1, fields=['image_url', 'range', 'title', 'sources'])",
      "assert list(proj1[0]) == ['image_url', 'range', 'title', 'sources'], proj1[0]",
      "assert proj1[0] == {'image_url': None, 'range': None, 'title': '标题一', 'sources': ['gateway.search:alpha', 'gateway.search:beta']}, proj1[0]",
      "proj2 = search(id, page=2, fields=['range', 'image_url', 'title', 'engines'])",
      "assert proj2[0] == {'range': [1, 3], 'image_url': 'https://img.example/2.png', 'title': '标题二', 'engines': ['bing']}, proj2[0]",
      "print('persist_ok')",
    ].join("\n"));
    expectPyOk(result, "persist_ok\n");
  });
});
