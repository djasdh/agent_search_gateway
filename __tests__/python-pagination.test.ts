import { readFileSync } from "node:fs";
import { cwd } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { CapabilitySearchResult } from "../src/capabilities/catalog.js";
import type { FetchResolveOutcome, FetchService } from "../src/fetch/service.js";
import { createPythonBridge } from "../src/python/bridge.js";
import { runPython } from "../src/python/runner.js";
import type { CleanedResult } from "../src/search/clean.js";
import type { SearchOutcome, SearchParams, SearchServiceCall } from "../src/search/service-types.js";

const PYTHON = process.env.PYTHON ?? "python3";

type SeenCall = { method: string; params: Record<string, unknown> };
type InternalCandidate = CleanedResult & { internalOnly: string };

function candidate(page: number, index: number, text: string, version?: string): InternalCandidate {
  const ref = `web@https://example.com/${page}-${index}`;
  return {
    ref,
    text,
    key: `p${page}:${index}`,
    ...(version !== undefined ? { version } : {}),
    score: 0.9,
    range: [0, 0],
    url: `https://example.com/${page}-${index}`,
    display: { title: `标题${text}`, content: text, publishedDate: "2024-01-02" },
    origins: [{ sourceId: "local_sx", rank: index, ref, engines: ["local_sx"] }],
    internalOnly: "不得透传",
  };
}

const PAGE_ONE = [
  candidate(1, 0, "第一页一", "v1"),
  candidate(1, 1, "第一页二"),
  candidate(1, 2, "第一页三"),
  candidate(1, 3, "第一页四"),
  candidate(1, 4, "第一页五"),
];
const PAGE_TWO = [candidate(2, 0, "第二页一"), candidate(2, 1, "第二页二")];
const JUMP_PAGE = [candidate(3, 0, "跳页结果")];
const OLD_RESULTS = [candidate(0, 0, "旧结果一"), candidate(0, 1, "旧结果二")];

function paginated(
  search_id: string,
  page: number,
  page_size: number,
  total: number,
  total_pages: number,
  results: CleanedResult[],
): SearchOutcome {
  return {
    ok: true,
    text: "",
    pagination: { search_id, page, page_size, total, total_pages },
    results,
  };
}

const SEARCH_OUTCOMES: Record<string, SearchOutcome> = {
  "关键词": paginated("srch_main", 1, 5, 7, 2, PAGE_ONE),
  "srch_main:2": paginated("srch_main", 2, 5, 7, 2, PAGE_TWO),
  "srch_jump:3": paginated("srch_jump", 3, 2, 8, 4, JUMP_PAGE),
  "空查询": paginated("srch_empty", 1, 5, 0, 1, []),
  "过期查询": paginated("srch_expired", 1, 2, 3, 2, [candidate(1, 0, "过期第一页")]),
  "srch_expired:2": {
    ok: false,
    code: "SEARCH_PAGE_NOT_FOUND",
    text: "[SEARCH_PAGE_NOT_FOUND] 搜索 ID 不存在或已过期（有效期 7 天），请重新搜索。",
  } as unknown as SearchOutcome,
  "旧查询": { ok: true, text: "", results: OLD_RESULTS },
};

function mockSearchOutcome(params: SearchParams): SearchOutcome {
  const key = params.page === undefined ? params.query : `${params.query}:${params.page}`;
  return SEARCH_OUTCOMES[key] ?? {
    ok: false,
    code: "SEARCH_UPSTREAM",
    text: `未模拟的查询：${JSON.stringify(params)}`,
  };
}

function createHarness() {
  const search = vi.fn<SearchServiceCall>(async (params): Promise<SearchOutcome> =>
    mockSearchOutcome(params),
  );
  const fetch = vi.fn<FetchService["fetch"]>(async () => ({ ok: true, text: "" }));
  const resolve = vi.fn<FetchService["resolve"]>(async (ref, params) => ({
    ok: true,
    ref,
    type: "web.page",
    ...(params?.version !== undefined ? { version: params.version } : {}),
    text: "",
  }) as FetchResolveOutcome);
  const discover = vi.fn(async (): Promise<CapabilitySearchResult> => ({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] }));
  const publish = vi.fn(async () => ({ ref: "file@test" }));
  const bridge = createPythonBridge({ search, fetch, resolve, discover, publish });
  return { search, fetch, resolve, discover, publish, bridge };
}

type Harness = ReturnType<typeof createHarness>;

async function runScript(harness: Harness, code: string) {
  const seen: SeenCall[] = [];
  const result = await runPython({
    executable: PYTHON,
    cwd: cwd(),
    code,
    timeoutMs: 10_000,
    call: async (method, params, signal) => {
      seen.push({ method, params });
      return harness.bridge(method, params, signal);
    },
  });
  return { result, seen };
}

function expectStdout(result: Awaited<ReturnType<typeof runPython>>, stdout: string): void {
  expect(result, result.stderr).toEqual({ exitCode: 0, stdout, stderr: "" });
}

describe("Python 真实桥接：search 分页结果与懒加载", () => {
  it("结果对象支持当前页元数据、索引、len/bool、切片与 json.dumps", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(
      harness,
      [
        "import json",
        "from asg import search",
        "rows = search('关键词', limit=5)",
        "assert rows['search_id'] == 'srch_main', rows",
        "assert rows['page'] == 1 and rows['page_size'] == 5, rows",
        "assert rows['total'] == 7 and rows['total_pages'] == 2, rows",
        "assert len(rows) == 5 and bool(rows) is True, rows",
        "assert len(rows['results']) == 5, rows",
        "assert rows[0]['ref'] == 'web@https://example.com/1-0', rows[0]",
        "assert rows[-1]['ref'] == 'web@https://example.com/1-4', rows[-1]",
        "assert [row['ref'] for row in rows[1:3]] == [",
        "    'web@https://example.com/1-1',",
        "    'web@https://example.com/1-2',",
        "], rows[1:3]",
        "assert all('internalOnly' not in row for row in rows['results'])",
        "encoded = json.loads(json.dumps(rows, ensure_ascii=False))",
        "assert encoded['search_id'] == 'srch_main' and encoded['page'] == 1, encoded",
        "assert encoded['total_pages'] == 2 and len(encoded['results']) == 5, encoded",
        "assert encoded['results'][0]['ref'] == 'web@https://example.com/1-0', encoded",
        "print('shape_ok')",
      ].join("\n"),
    );

    expectStdout(result, "shape_ok\n");
    expect(seen).toEqual([{ method: "search", params: { query: "关键词", limit: 5 } }]);
    expect(harness.search).toHaveBeenCalledTimes(1);
    expect(harness.search).toHaveBeenCalledWith({
      query: "关键词",
      numResults: 5,
      signal: expect.any(AbortSignal),
    });
  });

  it("直接迭代按需跨页且只按 search_id 翻页，末页不多请求", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(
      harness,
      [
        "from asg import search",
        "rows = search('关键词', limit=5)",
        "refs = [row['ref'] for row in rows]",
        "assert len(refs) == 7, refs",
        "assert refs[:5] == [f'web@https://example.com/1-{i}' for i in range(5)], refs",
        "assert refs[5:] == ['web@https://example.com/2-0', 'web@https://example.com/2-1'], refs",
        "assert len(rows) == 5 and rows['page'] == 1",
        "print('lazy_ok')",
      ].join("\n"),
    );

    expectStdout(result, "lazy_ok\n");
    expect(seen).toEqual([
      { method: "search", params: { query: "关键词", limit: 5 } },
      { method: "search", params: { query: "srch_main", page: 2 } },
    ]);
    expect(harness.search).toHaveBeenNthCalledWith(1, {
      query: "关键词",
      numResults: 5,
      signal: expect.any(AbortSignal),
    });
    expect(harness.search).toHaveBeenNthCalledWith(2, {
      query: "srch_main",
      page: 2,
      signal: expect.any(AbortSignal),
    });
  });

  it("break 不预读下一页，包含在第一页末条后 break 也不发起翻页请求", async () => {
    for (const [code, expected] of [
      [
        [
          "from asg import search",
          "for row in search('关键词', limit=5):",
          "    print(row['ref'])",
          "    break",
        ].join("\n"),
        "web@https://example.com/1-0\n",
      ],
      [
        [
          "from asg import search",
          "seen = 0",
          "for row in search('关键词', limit=5):",
          "    seen += 1",
          "    if seen == 5:",
          "        break",
          "print(seen)",
        ].join("\n"),
        "5\n",
      ],
    ] as const) {
      const harness = createHarness();
      const { result, seen } = await runScript(harness, code);
      expectStdout(result, expected);
      expect(seen).toEqual([{ method: "search", params: { query: "关键词", limit: 5 } }]);
      expect(harness.search).toHaveBeenCalledTimes(1);
    }
  });

  it("显式 page 跳页只读取并只迭代该指定页，不带 page 仍执行新搜索", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(
      harness,
      [
        "from asg import search",
        "rows = search('srch_jump', page=3)",
        "assert rows['search_id'] == 'srch_jump' and rows['page'] == 3, rows",
        "assert rows['total_pages'] == 4 and rows['page_size'] == 2, rows",
        "assert len(rows) == 1 and rows[0]['ref'] == 'web@https://example.com/3-0', rows",
        "refs = [row['ref'] for row in rows]",
        "assert refs == ['web@https://example.com/3-0'], refs",
        "explicit = search('srch_main', page=2)",
        "assert explicit['page'] == 2 and len(explicit) == 2, explicit",
        "assert [row['ref'] for row in explicit] == [",
        "    'web@https://example.com/2-0',",
        "    'web@https://example.com/2-1',",
        "], explicit",
        "fresh = search('关键词', limit=5)",
        "assert fresh['page'] == 1 and len(fresh) == 5, fresh",
        "print('explicit_ok')",
      ].join("\n"),
    );

    expectStdout(result, "explicit_ok\n");
    expect(seen.slice(0, 2)).toEqual([
      { method: "search", params: { query: "srch_jump", page: 3 } },
      { method: "search", params: { query: "srch_main", page: 2 } },
    ]);
    expect(seen.at(-1)).toEqual({ method: "search", params: { query: "关键词", limit: 5 } });
    // 显式页不继续请求第 4 页，且新搜索没有复用旧 search_id。
    expect(harness.search).toHaveBeenCalledTimes(3);
    expect(harness.search).not.toHaveBeenCalledWith(
      expect.objectContaining({ query: "srch_jump", page: 4 }),
    );
  });

  it("显式 page 携带其它搜索参数或非法页码时由桥接拒绝且不触碰后端", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(
      harness,
      [
        "from asg import search, AsgError",
        "bad = [",
        "    lambda: search('srch_main', page=2, limit=5),",
        "    lambda: search('srch_main', page=2, engines=['local_sx']),",
        "    lambda: search('srch_main', page=0),",
        "    lambda: search('srch_main', page='2'),",
        "]",
        "for call in bad:",
        "    try:",
        "        call()",
        "    except AsgError as exc:",
        "        assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', exc.code",
        "    else:",
        "        raise AssertionError('显式 page 非法参数未拒绝')",
        "print('invalid_page_ok')",
      ].join("\n"),
    );

    expectStdout(result, "invalid_page_ok\n");
    expect(seen).toHaveLength(4);
    expect(harness.search).not.toHaveBeenCalled();
  });

  it("原始空结果不重查，过期翻页异常原样抛出且不静默新搜索", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(
      harness,
      [
        "from asg import search, AsgError",
        "empty = search('空查询', limit=5)",
        "assert empty['search_id'] == 'srch_empty' and empty['total'] == 0, empty",
        "assert empty['total_pages'] == 1 and len(empty) == 0 and bool(empty) is False, empty",
        "assert list(empty) == [] and empty['results'] == [], empty",
        "rows = search('过期查询', limit=2)",
        "it = iter(rows)",
        "assert next(it)['ref'] == 'web@https://example.com/1-0'",
        "try:",
        "    next(it)",
        "except AsgError as exc:",
        "    assert exc.code == 'SEARCH_PAGE_NOT_FOUND', exc.code",
        "else:",
        "    raise AssertionError('过期异常未抛出')",
        "print('edge_ok')",
      ].join("\n"),
    );

    expectStdout(result, "edge_ok\n");
    expect(seen).toEqual([
      { method: "search", params: { query: "空查询", limit: 5 } },
      { method: "search", params: { query: "过期查询", limit: 2 } },
      { method: "search", params: { query: "srch_expired", page: 2 } },
    ]);
    expect(harness.search).toHaveBeenCalledTimes(3);
  });

  it("旧版无分页响应仍返回列表；结果对象可作为 fuzzy_search/fuzzy_match/resolve 的当前页候选", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(
      harness,
      [
        "import json",
        "from asg import search, fuzzy_search, fuzzy_match, resolve",
        "legacy = search('旧查询')",
        "assert isinstance(legacy, list) and len(legacy) == 2, legacy",
        "assert [row['ref'] for row in legacy] == [",
        "    'web@https://example.com/0-0',",
        "    'web@https://example.com/0-1',",
        "], legacy",
        "assert json.loads(json.dumps(legacy))[0]['ref'] == 'web@https://example.com/0-0'",
        "rows = search('关键词', limit=5)",
        "assert fuzzy_search('search_id', rows, threshold=100) == []",
        "hits = fuzzy_search('第一页一', rows, threshold=100)",
        "assert len(hits) == 1 and hits[0] is rows[0], hits",
        "assert fuzzy_match('web@https://example.com/1-0', rows, threshold=100) is rows[0]",
        "selected = resolve('第一页一', match='fuzzy', candidates=rows)",
        "assert selected['ref'] == 'web@https://example.com/1-0', selected",
        "assert selected['version'] == 'v1', selected",
        "print('compat_ok')",
      ].join("\n"),
    );

    expectStdout(result, "compat_ok\n");
    expect(seen).toEqual([
      { method: "search", params: { query: "旧查询" } },
      { method: "search", params: { query: "关键词", limit: 5 } },
      { method: "resolve", params: { ref: "web@https://example.com/1-0", version: "v1" } },
    ]);
    // fuzzy_search/fuzzy_match 只看当前页，不触发后续页读取。
    expect(harness.search).toHaveBeenCalledTimes(2);
    expect(harness.resolve).toHaveBeenCalledTimes(1);
  });

  it("fields 按请求顺序投影且不传桥接，按需翻页与显式 page 保持同一投影", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(
      harness,
      [
        "from asg import search",
        "rows = search('关键词', limit=5, fields=['url', 'title'])",
        "assert list(rows[0]) == ['url', 'title'], rows[0]",
        "assert rows[0] == {'url': 'https://example.com/1-0', 'title': '标题第一页一'}, rows[0]",
        "assert rows['search_id'] == 'srch_main' and rows['page'] == 1 and rows['total'] == 7",
        "all_rows = list(search('关键词', limit=5, fields=['title', 'url']))",
        "assert len(all_rows) == 7, all_rows",
        "assert all(list(row) == ['title', 'url'] for row in all_rows), all_rows",
        "assert all_rows[5] == {",
        "    'title': '标题第二页一',",
        "    'url': 'https://example.com/2-0',",
        "}, all_rows[5]",
        "explicit = search('srch_main', page=2, fields=['published_at', 'url', 'title'])",
        "assert explicit['page'] == 2 and explicit['total_pages'] == 2, explicit",
        "assert [list(row) for row in explicit] == [['published_at', 'url', 'title']] * 2, explicit",
        "assert explicit[0]['published_at'] == '2024-01-02', explicit[0]",
        "print('fields_ok')",
      ].join("\n"),
    );

    expectStdout(result, "fields_ok\n");
    expect(seen.every((call) => !("fields" in call.params))).toBe(true);
    expect(seen.map((call) => call.params)).toEqual([
      { query: "关键词", limit: 5 },
      { query: "关键词", limit: 5 },
      { query: "srch_main", page: 2 },
      { query: "srch_main", page: 2 },
    ]);
  });

  it("fields 为非空字符串列表：空、未知、非法值本地报错且不调用宿主", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(
      harness,
      [
        "from asg import search",
        "bad = [",
        "    lambda: search('关键词', fields=[]),",
        "    lambda: search('关键词', fields=None),",
        "    lambda: search('关键词', fields='title'),",
        "    lambda: search('关键词', fields=['title', 'unknown']),",
        "    lambda: search('关键词', fields=['']),",
        "    lambda: search('关键词', fields=['title', 1]),",
        "]",
        "for call in bad:",
        "    try:",
        "        call()",
        "    except (TypeError, ValueError) as exc:",
        "        assert 'fields' in str(exc), str(exc)",
        "    else:",
        "        raise AssertionError('非法 fields 未拒绝')",
        "print('fields_invalid_ok')",
      ].join("\n"),
    );

    expectStdout(result, "fields_invalid_ok\n");
    expect(seen).toEqual([]);
    expect(harness.search).not.toHaveBeenCalled();
  });

  it("help(search) 展示可运行懒加载示例且 docs 保留同一示例", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(
      harness,
      [
        "import contextlib, io, json",
        "from asg import search",
        "out = io.StringIO()",
        "with contextlib.redirect_stdout(out):",
        "    help(search)",
        "text = out.getvalue()",
        "for word in ('engines', 'variants', 'match', 'page', 'search_id', 'limit', 'break', '7 天'):",
        "    assert word in text, (word, text)",
        "assert 'for row in search(\"关键词\", limit=5):' in text, text",
        "assert '    print(row[\"ref\"])' in text, text",
        "print('help_ok')",
      ].join("\n"),
    );

    expectStdout(result, "help_ok\n");
    expect(seen).toEqual([]);
    expect(harness.search).not.toHaveBeenCalled();
    const docs = readFileSync(fileURLToPath(new URL("../docs/python.md", import.meta.url)), "utf8");
    expect(docs).toContain('for row in search("关键词", limit=5):\n    print(row["ref"])');
    for (const word of ["7 天内有效", "每页数量", "break"]) {
      expect(docs).toContain(word);
    }
  });
});
