import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CapabilitySearchResult } from "../src/capabilities/catalog.js";
import type { FetchResolveOutcome, FetchService } from "../src/fetch/service.js";
import { createPythonBridge } from "../src/python/bridge.js";
import { runPython } from "../src/python/runner.js";
import type { SearchService } from "../src/search/service-types.js";

const PYTHON = process.env.PYTHON ?? "python3";
const dirs: string[] = [];

function makeCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), "asg-python-errors-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Python AsgError 安全诊断透传", () => {
  it("对象读取失败保留重试、状态、分类、阶段、上游码和等待时间且忽略额外私密字段", async () => {
    const outcome = {
      ok: false,
      ref: "demo@note=1",
      code: "MCP_UPSTREAM",
      text: "[MCP_UPSTREAM] 对象读取失败：MCP 上游调用失败（network）",
      category: "network",
      status: 503,
      retryable: true,
      retryAfterMs: 2500,
      upstreamCode: "ECONNRESET",
      networkStage: "connect",
      secretField: "MUST_NOT_ESCAPE",
    } as FetchResolveOutcome & { secretField: string };
    const resolve = vi.fn<FetchService["resolve"]>(async () => outcome);
    const search = vi.fn<SearchService["search"]>(async () => ({ ok: true, text: "", results: [] }));
    const fetch = vi.fn<FetchService["fetch"]>(async () => ({ ok: true, text: "" }));
    const discover = vi.fn(async (): Promise<CapabilitySearchResult> => ({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] }));
    const publish = vi.fn(async () => ({ ok: true }));
    const bridge = createPythonBridge({ search, fetch, resolve, discover, publish });
    const cwd = makeCwd();
    const result = await runPython({
      executable: PYTHON,
      cwd,
      timeoutMs: 10_000,
      code: [
        "from asg import resolve",
        "try:",
        "    resolve('demo@note=1')",
        "except RuntimeError as exc:",
        "    assert type(exc).__name__ == 'AsgError', type(exc).__name__",
        "    assert exc.code == 'MCP_UPSTREAM', exc.code",
        "    assert exc.retryable is True, getattr(exc, 'retryable', None)",
        "    assert exc.status == 503, getattr(exc, 'status', None)",
        "    assert exc.category == 'network', getattr(exc, 'category', None)",
        "    assert exc.retry_after_ms == 2500, getattr(exc, 'retry_after_ms', None)",
        "    assert exc.network_stage == 'connect', getattr(exc, 'network_stage', None)",
        "    assert exc.upstream_code == 'ECONNRESET', getattr(exc, 'upstream_code', None)",
        "    for camel in ('retryAfterMs', 'upstreamCode', 'networkStage', 'adapterId',",
        "                  'completedFiles', 'totalFiles', 'timeoutMs', 'elapsedMs'):",
        "        assert not hasattr(exc, camel), camel",
        "    assert not hasattr(exc, 'secretField')",
        "    print('meta-ok')",
        "else:",
        "    raise AssertionError('预期抛出 AsgError')",
      ].join("\n"),
      call: (method, params, signal) => bridge(method, params, signal),
    });
    expect(result).toEqual({ exitCode: 0, stdout: "meta-ok\n", stderr: "" });
  });

  it("非法或超限诊断字段被丢弃并保持稳定错误码", async () => {
    const resolve = vi.fn<FetchService["resolve"]>(async (ref) => ({
      ok: false,
      ref,
      code: "MCP_UPSTREAM",
      text: "[MCP_UPSTREAM] 上游失败",
      category: "injected-category",
      status: 99,
      retryable: "yes",
      retryAfterMs: -1,
      upstreamCode: "Bearer SECRET_TOKEN",
      networkStage: "../secret path",
      headers: { authorization: "Bearer SECRET_TOKEN" },
    } as unknown as FetchResolveOutcome));
    const search = vi.fn<SearchService["search"]>(async () => ({ ok: true, text: "", results: [] }));
    const fetch = vi.fn<FetchService["fetch"]>(async () => ({ ok: true, text: "" }));
    const discover = vi.fn(async (): Promise<CapabilitySearchResult> => ({ page: 1, page_size: 10, total: 0, total_pages: 1, results: [] }));
    const publish = vi.fn(async () => ({ ok: true }));
    const bridge = createPythonBridge({ search, fetch, resolve, discover, publish });
    const cwd = makeCwd();
    const result = await runPython({
      executable: PYTHON,
      cwd,
      timeoutMs: 10_000,
      code: [
        "from asg import resolve",
        "try:",
        "    resolve('demo@note=1')",
        "except RuntimeError as exc:",
        "    assert getattr(exc, 'code', None) == 'MCP_UPSTREAM', getattr(exc, 'code', None)",
        "    assert getattr(exc, 'retryable', None) is None, getattr(exc, 'retryable', None)",
        "    assert getattr(exc, 'status', None) is None, getattr(exc, 'status', None)",
        "    assert getattr(exc, 'category', None) is None, getattr(exc, 'category', None)",
        "    assert getattr(exc, 'retry_after_ms', None) is None",
        "    assert getattr(exc, 'upstream_code', None) is None",
        "    assert getattr(exc, 'network_stage', None) is None",
        "    assert 'SECRET_TOKEN' not in str(exc), str(exc)",
        "    assert not hasattr(exc, 'headers')",
        "    print('invalid-meta-ok')",
        "else:",
        "    raise AssertionError('预期抛出 AsgError')",
      ].join("\n"),
      call: (method, params, signal) => bridge(method, params, signal),
    });
    expect(result).toEqual({ exitCode: 0, stdout: "invalid-meta-ok\n", stderr: "" });
  });

  it("直接抛出的服务错误也保留安全字段且提示可重试", async () => {
    const cwd = makeCwd();
    const result = await runPython({
      executable: PYTHON,
      cwd,
      timeoutMs: 10_000,
      code: [
        "from asg import resolve",
        "try:",
        "    resolve('demo@note=1')",
        "except RuntimeError as exc:",
        "    assert exc.code == 'MCP_TIMEOUT', exc.code",
        "    assert exc.retryable is True",
        "    assert exc.retry_after_ms == 400",
        "    assert exc.network_stage == 'read'",
        "    assert exc.upstream_code == 'UND_ERR_HEADERS_TIMEOUT'",
        "    assert '可重试' in str(exc), str(exc)",
        "    print('timeout-meta-ok')",
        "else:",
        "    raise AssertionError('预期抛出 AsgError')",
      ].join("\n"),
      call: async () => {
        const error = new Error("MCP 调用超时（>120ms）") as Error & Record<string, unknown>;
        Object.assign(error, {
          code: "MCP_TIMEOUT",
          retryable: true,
          retryAfterMs: 400,
          category: "timeout",
          networkStage: "read",
          upstreamCode: "UND_ERR_HEADERS_TIMEOUT",
        });
        throw error;
      },
    });
    expect(result).toEqual({ exitCode: 0, stdout: "timeout-meta-ok\n", stderr: "" });
  });

  it("不可重试且有 upstream 等待时间时不提示等待重试，仍保留等待字段", async () => {
    const cwd = makeCwd();
    const result = await runPython({
      executable: PYTHON,
      cwd,
      timeoutMs: 10_000,
      code: [
        "from asg import resolve",
        "try:",
        "    resolve('demo@note=1')",
        "except RuntimeError as exc:",
        "    assert exc.code == 'MCP_UPSTREAM', exc.code",
        "    assert exc.retryable is False",
        "    assert exc.retry_after_ms == 400",
        "    assert '不可重试' in str(exc), str(exc)",
        "    assert '等待' not in str(exc), str(exc)",
        "    assert '后重试' not in str(exc), str(exc)",
        "    print('non-retryable-meta-ok')",
        "else:",
        "    raise AssertionError('预期抛出 AsgError')",
      ].join("\n"),
      call: async () => {
        const error = new Error("MCP 上游调用失败") as Error & Record<string, unknown>;
        Object.assign(error, {
          code: "MCP_UPSTREAM",
          retryable: false,
          retryAfterMs: 400,
          category: "authentication",
          status: 401,
        });
        throw error;
      },
    });
    expect(result).toEqual({ exitCode: 0, stdout: "non-retryable-meta-ok\n", stderr: "" });
  });
});
