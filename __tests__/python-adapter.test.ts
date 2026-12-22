import { cwd } from "node:process";
import { describe, expect, it, vi } from "vitest";
import type { CapabilitySearchResult } from "../src/capabilities/catalog.js";
import type { FetchOutcome, FetchResolveOutcome, FetchService } from "../src/fetch/service.js";
import type { SearchService } from "../src/search/service-types.js";
import { createPythonBridge } from "../src/python/bridge.js";
import { runPython } from "../src/python/runner.js";

const PYTHON = process.env.PYTHON ?? "python3";
const INVALID_PARAMS_CODE = "PYTHON_BRIDGE_INVALID_PARAMS";
const ABORTED_CODE = "PYTHON_BRIDGE_ABORTED";

type SeenCall = { method: string; params: Record<string, unknown> };

async function runScript(code: string) {
  const seen: SeenCall[] = [];
  const result = await runPython({
    executable: PYTHON,
    cwd: cwd(),
    code,
    timeoutMs: 10_000,
    call: async (method, params) => {
      seen.push({ method, params });
      if (method === "discover") return [];
      if (method === "install") return { id: "demo", changed: true };
      return { ok: true, text: "" };
    },
  });
  return { result, seen };
}

function createBridge() {
  const search = vi.fn<SearchService["search"]>(async () => ({ ok: true, text: "", results: [] }));
  const fetch = vi.fn<FetchService["fetch"]>(async (): Promise<FetchOutcome> => ({ ok: true, text: "" }));
  const resolve = vi.fn<FetchService["resolve"]>(async (ref): Promise<FetchResolveOutcome> => (
    { ok: true, ref, text: "" }
  ));
  const discover = vi.fn(async (_params: unknown, _signal?: AbortSignal): Promise<CapabilitySearchResult> => (
    { page: 1, page_size: 10, total: 0, total_pages: 1, results: [] }
  ));
  const install = vi.fn(async (_target: unknown, _signal: AbortSignal) => (
    { id: "demo", repository: "official", version: "1.0.0", packageSha256: "a".repeat(64), installed: true, loaded: true, availability: "partial", changed: true } as const
  ));
  const publish = vi.fn(async () => ({ ref: "file@x" }));
  const bridge = createPythonBridge({ search, fetch, resolve, discover, install, publish });
  return { bridge, search, fetch, resolve, discover, install, publish };
}

describe("Python discover/install 参数契约", () => {
  it("discover 显式关键字转发，tool=None 省略，仓库参数按需透传", async () => {
    const { result, seen } = await runScript([
      "discover()",
      "discover('x', tool=None, repository=True)",
      "discover('y', tool='search', match='exact', limit=5, repository='official')",
      "discover('z', options={'lang': 'zh'})",
    ].join("\n"));
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(seen).toEqual([
      { method: "discover", params: { query: "" } },
      { method: "discover", params: { query: "x", repository: true } },
      { method: "discover", params: { query: "y", tool: "search", match: "exact", limit: 5, repository: "official" } },
      { method: "discover", params: { query: "z", options: { lang: "zh" } } },
    ]);
  });

  it("install 只投影三字段并忽略映射中的不可序列化附加字段", async () => {
    const { result, seen } = await runScript([
      "install('official:demo')",
      "record = {'repository': 'team', 'adapterId': 'demo', 'packageSha256': 'b' * 64, 'extra': object(), 'tool': 'search'}",
      "ack = install(record)",
      "assert ack['id'] == 'demo'",
    ].join("\n"));
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(seen).toEqual([
      { method: "install", params: { target: "official:demo" } },
      {
        method: "install",
        params: {
          target: { repository: "team", adapterId: "demo", packageSha256: "b".repeat(64) },
        },
      },
    ]);
  });

  it("install 错误码经 AsgError 透传，help 文档覆盖新增参数", async () => {
    const seen: SeenCall[] = [];
    const result = await runPython({
      executable: PYTHON,
      cwd: cwd(),
      code: [
        "try:",
        "    install('official:missing')",
        "except RuntimeError as exc:",
        "    print(getattr(exc, 'code', None))",
        "import io, contextlib",
        "buf = io.StringIO()",
        "with contextlib.redirect_stdout(buf):",
        "    help(discover)",
        "    help(install)",
        "text = buf.getvalue()",
        "assert 'repository' in text and 'packageSha256' in text and 'availability' in text, text",
        "assert all(s in text for s in ('full', 'partial', 'none')), text",
      ].join("\n"),
      timeoutMs: 10_000,
      call: async (method, params) => {
        seen.push({ method, params });
        const error = new Error("适配器不存在") as Error & { code?: string };
        error.code = "ADAPTER_NOT_FOUND";
        throw error;
      },
    });
    expect(result).toEqual({ exitCode: 0, stdout: "ADAPTER_NOT_FOUND\n", stderr: "" });
    expect(seen).toEqual([{ method: "install", params: { target: "official:missing" } }]);
  });
});

describe("Python 桥接 discover/install", () => {
  it("仓库 discover 转发 repository 与取消信号并返回分页结果对象", async () => {
    const { bridge, discover } = createBridge();
    const signal = new AbortController().signal;
    const results: CapabilitySearchResult["results"] = [
      {
        tool: "search",
        sourceId: "gateway.search:demo",
        displayName: "演示",
        available: false,
        capability: { category: "general", requiresQuery: true },
        repository: "official",
        adapterId: "demo",
        version: "1.0.0",
        packageSha256: "a".repeat(64),
        verification: "passed",
        requires: { commands: [], credentials: [] },
        installed: false,
        loaded: false,
      },
    ];
    discover.mockResolvedValue({ page: 1, page_size: 10, total: 1, total_pages: 1, results });

    const output = await bridge(
      "discover",
      { query: "演示", tool: "search", repository: "official" },
      signal,
    );

    expect(discover).toHaveBeenCalledWith(
      { query: "演示", tool: "search", repository: "official" },
      signal,
    );
    expect(output).toEqual({ page: 1, page_size: 10, total: 1, total_pages: 1, results });
  });

  it("install 转发字符串、投影记录、透传错误码与取消", async () => {
    const { bridge, install } = createBridge();
    const signal = new AbortController().signal;
    const ack = await bridge("install", { target: "official:demo" }, signal);
    expect(ack).toMatchObject({ id: "demo", availability: "partial", changed: true });
    expect(install).toHaveBeenCalledWith("official:demo", signal);

    await bridge(
      "install",
      {
        target: {
          repository: "team",
          adapterId: "demo",
          packageSha256: "c".repeat(64),
          ignored: "x",
        },
      },
      signal,
    );
    expect(install).toHaveBeenLastCalledWith(
      { repository: "team", adapterId: "demo", packageSha256: "c".repeat(64) },
      signal,
    );

    install.mockRejectedValueOnce(Object.assign(new Error("摘要变化"), { code: "ADAPTER_SNAPSHOT_CHANGED" }));
    await expect(bridge("install", { target: "official:demo" }, signal)).rejects.toMatchObject({
      code: "ADAPTER_SNAPSHOT_CHANGED",
    });
  });

  it("install 拒绝非法目标并传递中断信号", async () => {
    const { bridge, install } = createBridge();
    const signal = new AbortController().signal;
    const invalidTargets = [
      { target: "" },
      { target: { repository: "official", adapterId: "demo" } },
      { target: { repository: "official", adapterId: 1, packageSha256: "a".repeat(64) } },
      { target: 42 },
      {},
    ];
    for (const params of invalidTargets) {
      await expect(bridge("install", params, signal)).rejects.toMatchObject({
        code: INVALID_PARAMS_CODE,
      });
    }
    expect(install).not.toHaveBeenCalled();

    const aborted = new AbortController();
    aborted.abort();
    await expect(bridge("install", { target: "official:demo" }, aborted.signal)).rejects.toMatchObject({
      code: ABORTED_CODE,
    });
    expect(install).not.toHaveBeenCalled();

    let seenSignal: AbortSignal | undefined;
    install.mockImplementationOnce((_target, current) => {
      seenSignal = current;
      return new Promise((_resolve, reject) => {
        current.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const controller = new AbortController();
    const pending = bridge("install", { target: "official:demo" }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: ABORTED_CODE });
    expect(seenSignal?.aborted).toBe(true);
  });
});
