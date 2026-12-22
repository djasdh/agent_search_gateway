import { cwd } from "node:process";
import { describe, expect, it, vi } from "vitest";
import { CapabilityPageError, type CapabilitySearchResult } from "../src/capabilities/catalog.js";
import type { FetchResolveOutcome, FetchService } from "../src/fetch/service.js";
import { createPythonBridge } from "../src/python/bridge.js";
import { runPython } from "../src/python/runner.js";
import type { SearchOutcome, SearchService } from "../src/search/service-types.js";

const PYTHON = process.env.PYTHON ?? "python3";

interface DiscoverParams {
  query?: string;
  tool?: "search" | "fetch" | "object";
  match?: "fuzzy" | "exact" | "regex";
  limit?: number;
  page?: number;
  repository?: boolean | string;
  [key: string]: unknown;
}

const RECORDS: CapabilitySearchResult["results"] = Array.from({ length: 54 }, (_, index) => {
  const suffix = String(index + 1).padStart(2, "0");
  return {
    tool: "search",
    sourceId: `src_${suffix}`,
    displayName: `源 ${suffix}`,
    description: "shared-page 本地测试能力",
    available: true,
    capability: {
      category: `cat_${suffix}`,
      requiresQuery: true,
      description: "shared-page 能力说明",
    },
    repository: "team",
    adapterId: `adapter_${suffix}`,
    version: "1.0.0",
    packageSha256: `${String(index % 10).repeat(64)}`,
    verification: "passed",
    requires: { commands: [], credentials: [] },
    installed: false,
    loaded: false,
  };
});

function paged(params: DiscoverParams): CapabilitySearchResult {
  const limit = typeof params.limit === "number" ? params.limit : 10;
  const page = typeof params.page === "number" ? params.page : 1;
  const matched = params.query === "empty" ? [] : RECORDS;
  const total = matched.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  if (page > totalPages) throw new CapabilityPageError(page, totalPages, total);
  const offset = (page - 1) * limit;
  return {
    page,
    page_size: limit,
    total,
    total_pages: totalPages,
    results: matched.slice(offset, offset + limit),
  };
}

function createHarness() {
  const search = vi.fn<SearchService["search"]>(
    async (): Promise<SearchOutcome> => ({ ok: true, text: "", results: [] }),
  );
  const fetch = vi.fn<FetchService["fetch"]>(async () => ({ ok: true, text: "" }));
  const resolve = vi.fn<FetchService["resolve"]>(
    async (ref): Promise<FetchResolveOutcome> => ({ ok: true, ref, text: "" }),
  );
  const discover = vi.fn(async (params: DiscoverParams): Promise<CapabilitySearchResult> =>
    paged(params),
  );
  const install = vi.fn(async (_target: unknown) => ({
    id: "adapter_01",
    repository: "team",
    version: "1.0.0",
    packageSha256: "0".repeat(64),
    installed: true as const,
    loaded: true as const,
    availability: "full" as const,
    changed: true,
  }));
  const publish = vi.fn(async () => ({ ref: "file@test" }));
  const bridge = createPythonBridge({ search, fetch, resolve, discover, install, publish });
  return { search, fetch, resolve, discover, install, publish, bridge };
}

type Harness = ReturnType<typeof createHarness>;

async function runScript(harness: Harness, code: string) {
  const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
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

describe("Python discover 分页结果与懒加载", () => {
  it("结果对象支持当前页元数据、下标、len/bool、切片与 JSON 序列化", async () => {
    const harness = createHarness();
    const { result } = await runScript(
      harness,
      [
        "import io, contextlib, json",
        "from asg import discover",
        "rows = discover('item', limit=20)",
        "assert rows['page'] == 1 and rows['page_size'] == 20, rows",
        "assert rows['total'] == 54 and rows['total_pages'] == 3, rows",
        "assert len(rows) == 20 and bool(rows) is True, rows",
        "assert len(rows['results']) == 20, rows",
        "assert rows[0]['sourceId'] == 'src_01', rows[0]",
        "assert rows[-1]['sourceId'] == 'src_20', rows[-1]",
        "assert [r['sourceId'] for r in rows[1:3]] == ['src_02', 'src_03'], rows[1:3]",
        "encoded = json.loads(json.dumps(rows, ensure_ascii=False))",
        "assert encoded['page'] == 1 and encoded['total_pages'] == 3, encoded",
        "assert len(encoded['results']) == 20 and encoded['results'][0]['sourceId'] == 'src_01', encoded",
        "buf = io.StringIO()",
        "with contextlib.redirect_stdout(buf):",
        "    help(discover)",
        "text = buf.getvalue()",
        "for word in ('page', 'page_size', 'total_pages', 'CAPABILITY_PAGE_OUT_OF_RANGE', 'repository'):",
        "    assert word in text, word",
        "print('shape-ok')",
      ].join("\n"),
    );
    expectStdout(result, "shape-ok\n");
    expect(harness.discover.mock.calls.map(([params]) => params)).toEqual([
      { query: "item", limit: 20 },
    ]);
  });

  it("自动迭代按 limit 跨页遍历全部记录且不重查首页、末页不多请求", async () => {
    const harness = createHarness();
    const { result } = await runScript(
      harness,
      [
        "from asg import discover",
        "rows = discover('item', limit=50)",
        "items = [row['sourceId'] for row in rows]",
        "assert len(items) == 54 and len(set(items)) == 54, len(items)",
        "assert items[:3] == ['src_01', 'src_02', 'src_03'], items[:3]",
        "assert items[-1] == 'src_54', items[-1]",
        "assert rows['page'] == 1 and len(rows) == 50, rows",
        "print('iterate-ok')",
      ].join("\n"),
    );
    expectStdout(result, "iterate-ok\n");
    expect(harness.discover.mock.calls.map(([params]) => params)).toEqual([
      { query: "item", limit: 50 },
      { query: "item", limit: 50, page: 2 },
    ]);
  });

  it("break 不预读下一页，显式 page 只迭代指定页", async () => {
    for (const [code, expected] of [
      [
        [
          "from asg import discover",
          "for row in discover('item', limit=50):",
          "    print(row['sourceId'])",
          "    break",
        ].join("\n"),
        "src_01\n",
      ],
      [
        [
          "from asg import discover",
          "seen = 0",
          "for row in discover('item', limit=50):",
          "    seen += 1",
          "    if seen == 50:",
          "        break",
          "print(seen)",
        ].join("\n"),
        "50\n",
      ],
    ] as const) {
      const harness = createHarness();
      const { result } = await runScript(harness, code);
      expectStdout(result, expected);
      expect(harness.discover.mock.calls.map(([params]) => params)).toEqual([
        { query: "item", limit: 50 },
      ]);
    }

    const explicit = createHarness();
    const { result } = await runScript(
      explicit,
      [
        "from asg import discover",
        "rows = discover('item', limit=20, page=2)",
        "assert rows['page'] == 2 and rows['page_size'] == 20, rows",
        "assert rows['total_pages'] == 3 and len(rows) == 20, rows",
        "assert rows[0]['sourceId'] == 'src_21', rows[0]",
        "items = [row['sourceId'] for row in rows]",
        "assert len(items) == 20 and items[-1] == 'src_40', items[-1]",
        "last = list(discover('item', limit=20, page=3))",
        "assert len(last) == 14 and last[-1]['sourceId'] == 'src_54', len(last)",
        "print('explicit-ok')",
      ].join("\n"),
    );
    expectStdout(result, "explicit-ok\n");
    expect(explicit.discover.mock.calls.map(([params]) => params)).toEqual([
      { query: "item", limit: 20, page: 2 },
      { query: "item", limit: 20, page: 3 },
    ]);
  });

  it("自动迭代保留过滤参数，空目录第1页可读，越界与非法参数明确失败", async () => {
    const harness = createHarness();
    const filtered = await runScript(
      harness,
      [
        "from asg import discover",
        "items = list(discover('item', tool='search', match='regex', limit=25, repository='team'))",
        "assert len(items) == 54, len(items)",
        "print('filtered-ok')",
      ].join("\n"),
    );
    expectStdout(filtered.result, "filtered-ok\n");
    expect(harness.discover.mock.calls.map(([params]) => params)).toEqual([
      {
        query: "item",
        tool: "search",
        match: "regex",
        limit: 25,
        repository: "team",
      },
      {
        query: "item",
        tool: "search",
        match: "regex",
        limit: 25,
        repository: "team",
        page: 2,
      },
      {
        query: "item",
        tool: "search",
        match: "regex",
        limit: 25,
        repository: "team",
        page: 3,
      },
    ]);

    const emptyHarness = createHarness();
    const empty = await runScript(
      emptyHarness,
      [
        "from asg import discover",
        "rows = discover('empty', limit=10)",
        "assert rows == {'page': 1, 'page_size': 10, 'total': 0, 'total_pages': 1, 'results': []}, rows",
        "assert len(rows) == 0 and bool(rows) is False and list(rows) == [], rows",
        "print('empty-ok')",
      ].join("\n"),
    );
    expectStdout(empty.result, "empty-ok\n");
    expect(emptyHarness.discover).toHaveBeenCalledTimes(1);

    const errorHarness = createHarness();
    const errors = await runScript(
      errorHarness,
      [
        "from asg import discover",
        "try:",
        "    discover('item', limit=10, page=7)",
        "except RuntimeError as exc:",
        "    assert exc.code == 'CAPABILITY_PAGE_OUT_OF_RANGE', getattr(exc, 'code', None)",
        "    assert '页码 7 超出' in str(exc), str(exc)",
        "else:",
        "    raise AssertionError('越界页未报错')",
        "for call in (lambda: discover(limit=0), lambda: discover(limit=51),",
        "             lambda: discover(page=0), lambda: discover(page=-1),",
        "             lambda: discover(page=1.5), lambda: discover(page=True),",
        "             lambda: discover(tool='bad'), lambda: discover(unknown=1)):",
        "    try:",
        "        call()",
        "    except RuntimeError as exc:",
        "        assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', getattr(exc, 'code', None)",
        "    else:",
        "        raise AssertionError('非法参数未拒绝')",
        "print('errors-ok')",
      ].join("\n"),
    );
    expectStdout(errors.result, "errors-ok\n");
    expect(errorHarness.discover).toHaveBeenCalledTimes(1);
  });

  it("分页结果当前页可直接传给 search，单条记录可直接 install，不扩大来源", async () => {
    const harness = createHarness();
    const { result } = await runScript(
      harness,
      [
        "from asg import discover, fetch, install, search",
        "rows = discover('item', limit=5)",
        "search('q', engines=rows, categories=rows)",
        "record = rows[0]",
        "ack = install(record)",
        "assert ack['id'] == 'adapter_01', ack",
        "for action in (lambda: install(rows), lambda: fetch('https://example.com', source=rows)):",
        "    try:",
        "        action()",
        "    except TypeError:",
        "        continue",
        "    raise AssertionError('分页结果不应扩大为来源')",
        "print('compat-ok')",
      ].join("\n"),
    );
    expectStdout(result, "compat-ok\n");
    expect(harness.discover.mock.calls.map(([params]) => params)).toEqual([
      { query: "item", limit: 5 },
    ]);
    expect(harness.search).toHaveBeenCalledWith({
      query: "q",
      engines: "src_01,src_02,src_03,src_04,src_05",
      categories: "cat_01,cat_02,cat_03,cat_04,cat_05",
      signal: expect.any(AbortSignal),
    });
    expect(harness.install).toHaveBeenCalledWith(
      {
        repository: "team",
        adapterId: "adapter_01",
        packageSha256: "0".repeat(64),
      },
      expect.any(AbortSignal),
    );
  });
});
