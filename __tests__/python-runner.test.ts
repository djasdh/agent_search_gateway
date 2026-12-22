import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_TIMEOUT_MS, runPython } from "../src/python/runner.js";

const PYTHON = process.env.PYTHON ?? "python3";
const dirs: string[] = [];

type PythonCall = (
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

const unusedCall: PythonCall = async () => {
  throw new Error("不应调用 call");
};

const BRANCH_CODE = [
  "from asg import discover, search, fetch",
  "first = discover('入口', limit=1)",
  "if first['route'] == 'search':",
  "    second = search('细节', page=2)",
  "    print('搜索:' + second['value'])",
  "else:",
  "    second = fetch(first['url'], raw=False)",
  "    print('抓取:' + second['value'])",
].join("\n");

function makeCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-python-runner-"));
  dirs.push(dir);
  return dir;
}

function run(
  cwd: string,
  code: string,
  call: PythonCall = unusedCall,
  extra: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
  return runPython({
    executable: PYTHON,
    cwd,
    code,
    timeoutMs: extra.timeoutMs ?? 5000,
    signal: extra.signal,
    call,
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("runPython 真实 Python 子进程约定", () => {
  it("遵守 cwd，原样返回中文 stdout/stderr 与退出码", async () => {
    const cwd = makeCwd();
    writeFileSync(join(cwd, "marker.txt"), "路径中的中文", "utf8");
    const result = await run(
      cwd,
      [
        "import pathlib, sys",
        "sys.stdout.write(pathlib.Path('marker.txt').read_text(encoding='utf-8') + '\\n')",
        "sys.stderr.write('错误：来自中文\\n')",
      ].join("\n"),
    );
    expect(result).toEqual({
      exitCode: 0,
      stdout: "路径中的中文\n",
      stderr: "错误：来自中文\n",
    });
  });

  it("五个 asg 封装按首参键名与关键字原样透传，并返回原生 JSON 类型", async () => {
    const cwd = makeCwd();
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    const signals: AbortSignal[] = [];
    const replies: Record<string, unknown> = {
      discover: { title: "发现", items: ["甲", 2, null], meta: { ok: true, ratio: 1.5 } },
      search: ["搜索结果", false],
      fetch: "抓取正文：中文",
      resolve: 42,
      publish: null,
    };
    const result = await run(
      cwd,
      [
        "from asg import discover, search, fetch, resolve, publish",
        "d = discover('中文查询', limit=3, options={'lang': 'zh', 'strict': True})",
        "s = search('第二查询', fresh=True, tags=['a', 'b'])",
        "f = fetch('https://example.test/文档?q=1', timeout_ms=1200, raw=False)",
        "r = resolve('ref://文档#一', kind=None, depth=2.5)",
        "p = publish('docs/报告.md', overwrite=True, note='发布')",
        "assert isinstance(d, dict) and d['items'] == ['甲', 2, None]",
        "assert d['meta']['ok'] is True and d['meta']['ratio'] == 1.5",
        "assert isinstance(s, list) and s == ['搜索结果', False]",
        "assert isinstance(f, str) and f == '抓取正文：中文'",
        "assert isinstance(r, int) and not isinstance(r, bool) and r == 42",
        "assert p is None",
        "print('原生类型正确')",
      ].join("\n"),
      async (method, params, signal) => {
        seen.push({ method, params });
        signals.push(signal);
        return replies[method];
      },
    );
    expect(result).toEqual({ exitCode: 0, stdout: "原生类型正确\n", stderr: "" });
    expect(seen).toEqual([
      {
        method: "discover",
        params: { query: "中文查询", limit: 3, options: { lang: "zh", strict: true } },
      },
      {
        method: "search",
        params: { query: "第二查询", fresh: true, tags: ["a", "b"] },
      },
      {
        method: "fetch",
        params: { url: "https://example.test/文档?q=1", timeout_ms: 1200, raw: false },
      },
      {
        method: "resolve",
        params: { ref: "ref://文档#一", kind: null, depth: 2.5 },
      },
      {
        method: "publish",
        params: { path: "docs/报告.md", overwrite: true, note: "发布" },
      },
    ]);
    expect(signals).toHaveLength(5);
    expect(signals.every((signal) => signal instanceof AbortSignal && !signal.aborted)).toBe(true);
  });

  it("单次执行内按首个调用结果走 if 分支并继续后续调用", async () => {
    const cwd = makeCwd();
    const seen: string[] = [];
    const replies: Record<string, unknown> = {
      discover: { route: "search" },
      search: { value: "命中" },
    };
    const result = await run(cwd, BRANCH_CODE, async (method) => {
      seen.push(method);
      return replies[method];
    });
    expect(result).toEqual({ exitCode: 0, stdout: "搜索:命中\n", stderr: "" });
    expect(seen).toEqual(["discover", "search"]);
  });

  it("单次执行内按首个调用结果走 else 分支并继续后续调用", async () => {
    const cwd = makeCwd();
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    const replies: Record<string, unknown> = {
      discover: { route: "fetch", url: "https://example.test/页面" },
      fetch: { value: "抓取成功" },
    };
    const result = await run(cwd, BRANCH_CODE, async (method, params) => {
      seen.push({ method, params });
      return replies[method];
    });
    expect(result).toEqual({ exitCode: 0, stdout: "抓取:抓取成功\n", stderr: "" });
    expect(seen).toEqual([
      { method: "discover", params: { query: "入口", limit: 1 } },
      { method: "fetch", params: { url: "https://example.test/页面", raw: false } },
    ]);
  });

  it("中文输出与控制消息隔离，用户 stdout/stderr 不被污染", async () => {
    const cwd = makeCwd();
    const seen: string[] = [];
    const replies: Record<string, unknown> = {
      discover: { text: "隔离成功" },
      search: { text: "中文值" },
    };
    const result = await run(
      cwd,
      [
        "import sys",
        "from asg import discover, search",
        "print('{\"id\": 0, \"method\": \"fake\", \"params\": {}}')",
        "sys.stderr.write('错误流：中文\\n')",
        "first = discover('控制隔离', limit=2)",
        "print('结果：' + first['text'])",
        "second = search('第二条', extra={'k': '值'})",
        "print('二：' + second['text'])",
        "sys.stderr.write('{\"error\": \"not real\"}\\n')",
      ].join("\n"),
      async (method) => {
        seen.push(method);
        return replies[method];
      },
    );
    expect(result).toEqual({
      exitCode: 0,
      stdout: '{"id": 0, "method": "fake", "params": {}}\n结果：隔离成功\n二：中文值\n',
      stderr: '错误流：中文\n{"error": "not real"}\n',
    });
    expect(seen).toEqual(["discover", "search"]);
  });

  it("主机 call 拒绝时 Python 抛出可捕获的 RuntimeError 并可继续执行", async () => {
    const cwd = makeCwd();
    const result = await run(
      cwd,
      [
        "from asg import discover",
        "try:",
        "    discover('会失败')",
        "except RuntimeError as exc:",
        "    print('捕获:' + type(exc).__name__)",
        "else:",
        "    print('未抛出')",
        "print('继续')",
      ].join("\n"),
      async () => {
        throw new Error("主机失败：中文");
      },
    );
    expect(result).toEqual({ exitCode: 0, stdout: "捕获:RuntimeError\n继续\n", stderr: "" });
  });

  it("主机 call 拒绝未被捕获时以非零退出并在 stderr 报告 RuntimeError", async () => {
    const cwd = makeCwd();
    const result = await run(
      cwd,
      ["from asg import search", "search('坏查询')"].join("\n"),
      async () => {
        throw new Error("主机失败：中文");
      },
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("RuntimeError");
  });

  it("未捕获的 Python 异常表现为非零退出码与 stderr，而不是拒绝", async () => {
    const cwd = makeCwd();
    const result = await run(cwd, ["print('前')", "raise ValueError('爆炸：中文')"].join("\n"));
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("前\n");
    expect(result.stderr).toContain("ValueError");
    expect(result.stderr).toContain("爆炸：中文");
  });

  it("脚本主动退出时透传非零退出码", async () => {
    const cwd = makeCwd();
    const result = await run(cwd, "import sys\nsys.stdout.write('部分')\nsys.exit(7)");
    expect(result).toEqual({ exitCode: 7, stdout: "部分", stderr: "" });
  });

  it("取消信号拒绝运行并中止进行中的 call", { timeout: 3000 }, async () => {
    const cwd = makeCwd();
    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let callSignal: AbortSignal | undefined;
    const pending = run(
      cwd,
      ["from asg import search", "search('取消查询', limit=1)"].join("\n"),
      (_method, _params, signal) => {
        callSignal = signal;
        markStarted();
        return new Promise<unknown>(() => {});
      },
      { signal: controller.signal },
    );
    await started;
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(callSignal).toBeDefined();
    expect(callSignal?.aborted).toBe(true);
  });

  it("已取消的 AbortSignal 直接拒绝运行", { timeout: 3000 }, async () => {
    const cwd = makeCwd();
    const controller = new AbortController();
    controller.abort();
    const pending = run(cwd, "import time\ntime.sleep(5)", unusedCall, { signal: controller.signal });
    await expect(pending).rejects.toThrow();
  });

  it("超过 timeoutMs 后拒绝并终止挂起脚本", { timeout: 2000 }, async () => {
    const cwd = makeCwd();
    const startedAt = Date.now();
    const pending = run(cwd, "import time\ntime.sleep(5)", unusedCall, { timeoutMs: 200 });
    await expect(pending).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  it("timeoutMs 接受 Node 定时器上限并拒绝溢出或非整数", { timeout: 3000 }, async () => {
    const cwd = makeCwd();
    const atLimit = await run(cwd, "print('limit-ok')", unusedCall, { timeoutMs: MAX_TIMEOUT_MS });
    expect(atLimit).toEqual({ exitCode: 0, stdout: "limit-ok\n", stderr: "" });
    await expect(
      run(cwd, "print('overflow')", unusedCall, { timeoutMs: MAX_TIMEOUT_MS + 1 }),
    ).rejects.toThrow("2147483647");
    await expect(
      run(cwd, "print('fraction')", unusedCall, { timeoutMs: 1.5 }),
    ).rejects.toThrow(/整数/);
  });
});
