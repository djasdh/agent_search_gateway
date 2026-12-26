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

function candidate(page: number): CleanedResult {
  const ref = `web@https://example.com/warn-${page}`;
  return {
    ref,
    text: `标题第${page}页 摘要`,
    key: `warn:${page}`,
    version: "v1",
    score: 0.8,
    range: [0, 1],
    url: `https://example.com/warn-${page}`,
    display: { title: `标题第${page}页`, content: "摘要", publishedDate: "2024-01-02" },
    origins: [{ sourceId: "local_sx", rank: 1, ref, engines: ["local_sx"] }],
  };
}

function createHarness() {
  const search = vi.fn<SearchServiceCall>(async (params: SearchParams): Promise<SearchOutcome> => {
    if (params.page !== undefined) {
      return {
        ok: true,
        text: "",
        pagination: { search_id: "srch_warn", page: params.page, page_size: 1, total: 2, total_pages: 2 },
        partial: true,
        warnings: ["部分来源失败：beta", "结果可能不完整"],
        results: [candidate(2)],
      };
    }
    if (params.query === "无警告") {
      return {
        ok: true,
        text: "",
        pagination: { search_id: "srch_plain", page: 1, page_size: 1, total: 1, total_pages: 1 },
        partial: false,
        results: [candidate(1)],
      };
    }
    if (params.query === "空警告") {
      return {
        ok: true,
        text: "",
        pagination: { search_id: "srch_empty_warn", page: 1, page_size: 1, total: 1, total_pages: 1 },
        partial: false,
        warnings: [],
        results: [candidate(1)],
      };
    }
    return {
      ok: true,
      text: "",
      pagination: { search_id: "srch_warn", page: 1, page_size: 1, total: 2, total_pages: 2 },
      partial: true,
      warnings: ["部分来源失败：beta"],
      results: [candidate(1)],
    };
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
  return { bridge, search };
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

describe("Python 真实桥接：search warnings 提示", () => {
  it("首次、显式 page 与 fields 均保留非空 warnings，无警告返回不新增键", async () => {
    const harness = createHarness();
    const { result, seen } = await runScript(harness, [
      "import json",
      "from asg import search",
      "first = search('警告', limit=1)",
      "assert first['warnings'] == ['部分来源失败：beta'], first",
      "assert first['partial'] is True and first['page'] == 1, first",
      "assert json.loads(json.dumps(first, ensure_ascii=False))['warnings'] == ['部分来源失败：beta']",
      "projected = search('警告', limit=1, fields=['title', 'url'])",
      "assert projected['warnings'] == ['部分来源失败：beta'], projected",
      "assert list(projected[0]) == ['title', 'url'], projected[0]",
      "assert projected[0] == {'title': '标题第1页', 'url': 'https://example.com/warn-1'}, projected[0]",
      "page2 = search(first['search_id'], page=2)",
      "assert page2['warnings'] == ['部分来源失败：beta', '结果可能不完整'], page2",
      "assert page2['page'] == 2 and page2['partial'] is True, page2",
      "assert page2[0]['title'] == '标题第2页', page2[0]",
      "page2_projected = search(first['search_id'], page=2, fields=['title'])",
      "assert page2_projected['warnings'] == page2['warnings'], page2_projected",
      "assert list(page2_projected[0]) == ['title'], page2_projected[0]",
      "plain = search('无警告', limit=1)",
      "assert 'warnings' not in plain, plain",
      "empty = search('空警告', limit=1)",
      "assert 'warnings' not in empty, empty",
      "print('warnings_ok')",
    ].join("\n"));

    expectStdout(result, "warnings_ok\n");
    expect(seen).toEqual([
      { method: "search", params: { query: "警告", limit: 1 } },
      { method: "search", params: { query: "警告", limit: 1 } },
      { method: "search", params: { query: "srch_warn", page: 2 } },
      { method: "search", params: { query: "srch_warn", page: 2 } },
      { method: "search", params: { query: "无警告", limit: 1 } },
      { method: "search", params: { query: "空警告", limit: 1 } },
    ]);
    expect(harness.search).toHaveBeenCalledTimes(6);
  });

  it("help(search) 与 docs/python.md 说明 warnings 非空返回与无提示省略", async () => {
    const harness = createHarness();
    const { result } = await runScript(harness, [
      "import contextlib, io",
      "from asg import search",
      "out = io.StringIO()",
      "with contextlib.redirect_stdout(out):",
      "    help(search)",
      "text = out.getvalue()",
      "for word in ('warnings', '非空', '无提示时省略', 'fields', 'page'):",
      "    assert word in text, (word, text)",
      "print('help_warnings_ok')",
    ].join("\n"));

    expectStdout(result, "help_warnings_ok\n");
    const docs = readFileSync(fileURLToPath(new URL("../docs/python.md", import.meta.url)), "utf8");
    for (const word of ["`warnings`", "非空字符串数组", "无提示时省略该键", "`fields` 投影均保留"]) {
      expect(docs).toContain(word);
    }
  });
});
