import { cwd } from "node:process";
import { describe, expect, it } from "vitest";
import { runPython } from "../src/python/runner.js";

const PYTHON = process.env.PYTHON ?? "python3";

type Seen = { method: string; params: Record<string, unknown> };

async function run(code: string) {
  const seen: Seen[] = [];
  const result = await runPython({
    executable: PYTHON,
    cwd: cwd(),
    code,
    timeoutMs: 5000,
    call: async (method, params) => {
      seen.push({ method, params });
      if (method === "search") return [];
      if (method === "fetch") return { ok: true, text: "" };
      return { ok: true, ref: String(params.ref ?? ""), type: "web.page", text: "" };
    },
  });
  return { result, seen };
}

describe("Python 原子函数组合边界", () => {
  it("search 从发现记录提取 engines/categories，且不隐式推断", async () => {
    const { result, seen } = await run([
      "from asg import search",
      "record = {'tool': 'search', 'sourceId': 'local_sx', 'capability': {'category': 'general'}, 'extra': object()}",
      "search('q', engines=[record, 'other'])",
      "search('q', categories=[record])",
      "search('q', engines=[record])",
    ].join("\n"));
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(seen).toEqual([
      { method: "search", params: { query: "q", engines: ["local_sx", "other"] } },
      { method: "search", params: { query: "q", categories: ["general"] } },
      { method: "search", params: { query: "q", engines: ["local_sx"] } },
    ]);
  });

  it("错误 tool 或缺失结构明确报错且不调用后端", async () => {
    const { result, seen } = await run([
      "from asg import search",
      "fetch_record = {'tool': 'fetch', 'sourceId': 'builtin:web', 'capability': {'name': 'pdf'}, 'extra': object()}",
      "bad_calls = [",
      "    lambda: search('q', engines=[fetch_record]),",
      "    lambda: search('q', categories=[fetch_record]),",
      "    lambda: search('q', engines=[{'tool': 'search', 'capability': {'category': 'general'}}]),",
      "    lambda: search('q', categories=[{'tool': 'search', 'sourceId': 'local_sx'}]),",
      "    lambda: search('q', categories=[{'tool': 'search', 'sourceId': 'local_sx', 'capability': {}}]),",
      "]",
      "for bad_call in bad_calls:",
      "    try:",
      "        bad_call()",
      "    except (ValueError, TypeError) as exc:",
      "        assert str(exc), '错误信息不能为空'",
      "    else:",
      "        raise AssertionError('错误 tool 或缺失结构未报错')",
      "print('errors_ok')",
    ].join("\n"));
    expect(result).toEqual({ exitCode: 0, stdout: "errors_ok\n", stderr: "" });
    expect(seen).toEqual([]);
  });

  it("fetch 仍 URL，resolve 接受 Mapping 并覆盖 MappingProxyType ref/version", async () => {
    const { result, seen } = await run([
      "from types import MappingProxyType",
      "from asg import fetch, resolve",
      "fetch('https://example.com/a')",
      "resolve(MappingProxyType({'ref': 'web@https://example.com/a', 'extra': object()}))",
      "resolve(MappingProxyType({'ref': 'web@https://example.com/b', 'version': 'v2', 'extra': object()}))",
    ].join("\n"));
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(seen).toEqual([
      { method: "fetch", params: { url: "https://example.com/a" } },
      { method: "resolve", params: { ref: "web@https://example.com/a" } },
      { method: "resolve", params: { ref: "web@https://example.com/b", version: "v2" } },
    ]);
  });

  it("引导直接注入 asg.__all__ 九个函数且与显式导入同一引用", async () => {
    const names = [
      "discover", "install", "search", "fetch", "resolve", "publish",
      "fuzzy_search", "fuzzy_match", "parse_text",
    ];
    const { result, seen } = await run([
      `expected = ${JSON.stringify(names)}`,
      "missing = [name for name in expected if name not in globals()]",
      "assert not missing, missing",
      "injected = {name: globals()[name] for name in expected}",
      "import asg",
      "assert sorted(asg.__all__) == sorted(expected), asg.__all__",
      "from asg import *",
      "assert all(injected[name] is globals()[name] for name in expected)",
      "print('injected_ok')",
    ].join("\n"));
    expect(result).toEqual({ exitCode: 0, stdout: "injected_ok\n", stderr: "" });
    expect(seen).toEqual([]);
  });

  it("无需 import 直接调用 search 已知源仅产生 search 桥接", async () => {
    const { result, seen } = await run("search('q', engines=['local_sx'])");
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(seen).toEqual([
      { method: "search", params: { query: "q", engines: ["local_sx"] } },
    ]);
  });

  it("help(search) 含 engines/variants/match 且不调用宿主", async () => {
    const { result, seen } = await run("help(search)");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    for (const word of ["engines", "variants", "match"]) {
      expect(result.stdout).toContain(word);
    }
    expect(seen).toEqual([]);
  });

  it("脚本覆盖注入名字不污染下一次调用", async () => {
    const first = await run("assert callable(search)\nsearch = None");
    expect(first.result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(first.seen).toEqual([]);
    const second = await run("import asg\nassert callable(search) and search is asg.search\nprint('clean')");
    expect(second.result).toEqual({ exitCode: 0, stdout: "clean\n", stderr: "" });
    expect(second.seen).toEqual([]);
  });
});
