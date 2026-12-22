import { readFileSync } from "node:fs";
import { cwd } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { CapabilitySearchResult } from "../src/capabilities/catalog.js";
import type { FetchResolveOutcome, FetchService } from "../src/fetch/service.js";
import { createPythonBridge } from "../src/python/bridge.js";
import { runPython } from "../src/python/runner.js";
import type { CleanedResult } from "../src/search/clean.js";
import type { SearchOutcome, SearchServiceCall } from "../src/search/service-types.js";

const PYTHON = process.env.PYTHON ?? "python3";

type SeenCall = { method: string; params: Record<string, unknown> };

function candidate(): CleanedResult {
  const ref = "web@https://example.com/param";
  return {
    ref,
    text: "标题 摘要",
    key: "param:1",
    version: "v1",
    score: 0.5,
    range: [0, 0],
    url: "https://example.com/param",
    display: { title: "标题", content: "摘要", publishedDate: "2024-01-02" },
    origins: [{ sourceId: "local_sx", rank: 1, ref, engines: ["local_sx"] }],
  };
}

function createHarness() {
  const search = vi.fn<SearchServiceCall>(async (params): Promise<SearchOutcome> => {
    if (params.page !== undefined) {
      return {
        ok: true,
        text: "",
        pagination: { search_id: params.query, page: params.page, page_size: 5, total: 0, total_pages: 1 },
        results: [],
      };
    }
    return { ok: true, text: "", results: [candidate()] };
  });
  const fetch = vi.fn<FetchService["fetch"]>(async () => ({ ok: true, text: "" }));
  const resolve = vi.fn<FetchService["resolve"]>(async (ref): Promise<FetchResolveOutcome> => ({
    ok: true,
    ref,
    type: "test.item",
    text: "",
  }));
  const discover = vi.fn(async (): Promise<CapabilitySearchResult> => ({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] }));
  const publish = vi.fn(async () => ({ ref: "file@test" }));
  const bridge = createPythonBridge({ search, fetch, resolve, discover, publish });
  return { bridge, search, fetch, resolve, discover, publish };
}

async function runScript(harness: ReturnType<typeof createHarness>, code: string) {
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

describe("Python 真实桥接：search 常用参数与误用提示", () => {
  it("透传新参数并映射到 SearchParams，保留列表投影、fields 与 timeout_ms", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(harness, [
      "from asg import search",
      "record = {'tool': 'search', 'sourceId': 'local_sx', 'capability': {'category': 'general'}}",
      "rows = search('参数', engines=['exa', record], categories=['general', record], limit=3,",
      "    language='zh-CN', safesearch='2', min_score=0.25, recall_limit=50, fanout=2,",
      "    match='fuzzy', variants=['Python'], scope={'ref': 'obj@item=1', 'version': 'v1', 'extra': 'ignore'},",
      "    timeout_ms=1200, fields=['title', 'url'])",
      "assert len(rows) == 1 and list(rows[0]) == ['title', 'url'], rows",
      "assert rows[0] == {'title': '标题', 'url': 'https://example.com/param'}, rows[0]",
      "print('params_ok')",
    ].join("\n"));

    expectStdout(result, "params_ok\n");
    expect(seen).toEqual([{
      method: "search",
      params: {
        query: "参数",
        engines: ["exa", "local_sx"],
        categories: ["general", "general"],
        limit: 3,
        language: "zh-CN",
        safesearch: "2",
        min_score: 0.25,
        recall_limit: 50,
        fanout: 2,
        match: "fuzzy",
        variants: ["Python"],
        scope: { ref: "obj@item=1", version: "v1" },
        timeout_ms: 1200,
      },
    }]);
    expect(harness.search).toHaveBeenCalledTimes(1);
    expect(harness.search).toHaveBeenCalledWith({
      query: "参数",
      engines: "exa,local_sx",
      categories: "general,general",
      numResults: 3,
      language: "zh-CN",
      safeSearch: "2",
      minScore: 0.25,
      recallLimit: 50,
      fanout: 2,
      match: "fuzzy",
      variants: ["Python"],
      scope: { ref: "obj@item=1", version: "v1" },
      timeoutMs: 1200,
      signal: expect.any(AbortSignal),
    });
  });

  it("接受与 MCP schema 相同的边界值，未提供的参数不注入", async () => {
    const harness = createHarness();
    const { result } = await runScript(harness, [
      "from asg import search",
      "search('a', language='', safesearch='0', min_score=0, recall_limit=1, fanout=1)",
      "search('b', language='en', safesearch='1', min_score=1, recall_limit=1000, fanout=4)",
      "search('c', safesearch='2')",
      "print('bounds_ok')",
    ].join("\n"));

    expectStdout(result, "bounds_ok\n");
    expect(harness.search.mock.calls.map(([params]) => params)).toEqual([
      {
        query: "a",
        language: "",
        safeSearch: "0",
        minScore: 0,
        recallLimit: 1,
        fanout: 1,
        signal: expect.any(AbortSignal),
      },
      {
        query: "b",
        language: "en",
        safeSearch: "1",
        minScore: 1,
        recallLimit: 1000,
        fanout: 4,
        signal: expect.any(AbortSignal),
      },
      {
        query: "c",
        safeSearch: "2",
        signal: expect.any(AbortSignal),
      },
    ]);
  });

  it("拒绝新参数的非法类型与越界值且不调用搜索后端", async () => {
    const harness = createHarness();
    const { result } = await runScript(harness, [
      "from asg import search, AsgError",
      "bad = [",
      "    lambda: search('q', language=1),",
      "    lambda: search('q', language=None),",
      "    lambda: search('q', safesearch='3'),",
      "    lambda: search('q', safesearch=1),",
      "    lambda: search('q', min_score=-0.01),",
      "    lambda: search('q', min_score=1.01),",
      "    lambda: search('q', min_score='0.5'),",
      "    lambda: search('q', min_score=True),",
      "    lambda: search('q', recall_limit=0),",
      "    lambda: search('q', recall_limit=1001),",
      "    lambda: search('q', recall_limit=1.5),",
      "    lambda: search('q', fanout=0),",
      "    lambda: search('q', fanout=5),",
      "    lambda: search('q', fanout=1.5),",
      "]",
      "for call in bad:",
      "    try:",
      "        call()",
      "    except AsgError as exc:",
      "        assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', exc.code",
      "    else:",
      "        raise AssertionError('非法搜索参数未拒绝')",
      "print('invalid_ok')",
    ].join("\n"));

    expectStdout(result, "invalid_ok\n");
    expect(harness.search).not.toHaveBeenCalled();
  });

  it("显式 page 不允许额外搜索参数，仅允许本地 fields", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(harness, [
      "from asg import search, AsgError",
      "bad = [",
      "    lambda: search('srch', page=2, language='zh-CN'),",
      "    lambda: search('srch', page=2, safesearch='1'),",
      "    lambda: search('srch', page=2, min_score=0.5),",
      "    lambda: search('srch', page=2, recall_limit=10),",
      "    lambda: search('srch', page=2, fanout=2),",
      "]",
      "for call in bad:",
      "    try:",
      "        call()",
      "    except AsgError as exc:",
      "        assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', exc.code",
      "    else:",
      "        raise AssertionError('显式 page 额外参数未拒绝')",
      "ok = search('srch', page=2, fields=['ref'])",
      "assert ok['page'] == 2 and len(ok) == 0, ok",
      "print('page_ok')",
    ].join("\n"));

    expectStdout(result, "page_ok\n");
    expect(harness.search).toHaveBeenCalledTimes(1);
    expect(harness.search).toHaveBeenCalledWith({
      query: "srch",
      page: 2,
      signal: expect.any(AbortSignal),
    });
    expect(seen.at(-1)).toEqual({ method: "search", params: { query: "srch", page: 2 } });
  });

  it("旧 num_results 指向 limit，字符串来源给出数组示例且无兼容别名", async () => {
    const harness = createHarness();
    const { result } = await runScript(harness, [
      "from asg import search, AsgError",
      "cases = [",
      "    (lambda: search('q', num_results=3), ['num_results', 'limit', 'limit=3']),",
      "    (lambda: search('q', engines='exa'), ['engines', '字符串数组', 'engines=[\"exa\"]']),",
      "    (lambda: search('q', categories='general'), ['categories', '字符串数组', 'categories=[\"general\"]']),",
      "]",
      "for call, words in cases:",
      "    try:",
      "        call()",
      "    except AsgError as exc:",
      "        assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', exc.code",
      "        message = str(exc)",
      "        for word in words:",
      "            assert word in message, (word, message)",
      "    else:",
      "        raise AssertionError('误用参数未拒绝')",
      "print('hint_ok')",
    ].join("\n"));

    expectStdout(result, "hint_ok\n");
    expect(harness.search).not.toHaveBeenCalled();
  });

  it("help(search) 与 docs/python.md 同步说明新增参数与误用提示", async () => {
    const harness = createHarness();
    const { result } = await runScript(harness, [
      "import contextlib, io",
      "from asg import search",
      "out = io.StringIO()",
      "with contextlib.redirect_stdout(out):",
      "    help(search)",
      "text = out.getvalue()",
      "for word in ('language', 'safesearch', 'min_score', 'recall_limit', 'fanout',",
      "             '1-1000', '1-4', 'num_results', 'engines=[\"exa\"]', 'limit=3'):",
      "    assert word in text, (word, text)",
      "print('help_ok')",
    ].join("\n"));

    expectStdout(result, "help_ok\n");
    const docs = readFileSync(fileURLToPath(new URL("../docs/python.md", import.meta.url)), "utf8");
    for (const word of [
      "`language`",
      "`safesearch`",
      "`min_score`",
      "`recall_limit`",
      "`fanout`",
      "`num_results` 不是别名",
      '`engines=["exa"]`',
    ]) {
      expect(docs).toContain(word);
    }
  });
});
