import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TIMEOUT_MS } from "../src/python/session.js";
import { closeGatewayRuntime, createServer, startHttpServer } from "../src/server.js";
import type { Settings } from "../src/settings/index.js";
import { createSilentLogger } from "./helpers/logger.js";
import { deepMerge, makeSecrets, makeSettings, type DeepPartial } from "./helpers/settings.js";

const PYTHON = process.env.PYTHON?.trim() || "python3";
const DOWNLOAD_DIR = mkdtempSync(join(tmpdir(), "gw-python-http-"));
const silentLogger = createSilentLogger();
afterAll(async () => {
  await closeGatewayRuntime();
  rmSync(DOWNLOAD_DIR, { recursive: true, force: true });
});

async function startPythonHttp(overrides: DeepPartial<Settings> = {}, token?: string) {
  const base: DeepPartial<Settings> = {
    gateway: { port: 0 },
    search: { sources: { searxng: { type: "searxng", url: "http://127.0.0.1:1", timeout_ms: 5000 } } },
    fetch: { download_dir: DOWNLOAD_DIR },
    ad_filter: { enabled: false, level: "off" },
  };
  const http = await startHttpServer(
    {
      settings: makeSettings(deepMerge(base, overrides)),
      secrets: makeSecrets(token ? { gateway: { token } } : {}),
      logger: silentLogger,
    },
    createServer,
  );
  return { url: http.url, close: http.close };
}

async function connectClient(url: string, token?: string): Promise<Client> {
  const requestInit = token ? { headers: { Authorization: `Bearer ${token}` } } : undefined;
  const transport = new StreamableHTTPClientTransport(new URL(url), requestInit ? { requestInit } : undefined);
  const client = new Client({ name: "python-http-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

async function callPython(client: Client, code: string, timeoutMs?: number) {
  const args = { code, ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }) };
  const result = (await client.callTool({ name: "python", arguments: args })) as CallToolResult;
  const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
  const structured = result.structuredContent;
  const raw = structured?.stdout;
  const stdout = typeof raw === "string" ? raw.trim() : "";
  return { isError: result.isError === true, text, structured, stdout };
}

type PythonResult = Awaited<ReturnType<typeof callPython>>;
function expectDone(result: PythonResult, stdout: string): void {
  expect(result.isError, result.text).toBe(false);
  expect(result.structured).toEqual({ stdout, stderr: "", exit_code: 0 });
  expect(result.structured).not.toHaveProperty("exitCode");
}

describe("HTTP /mcp python 工具", () => {
  let client!: Client;
  let close!: () => Promise<void>;
  beforeAll(async () => {
    vi.stubEnv("ASG_PYTHON", PYTHON);
    const server = await startPythonHttp({
      search: { sources: { http_host_probe: { type: "searxng", url: "http://127.0.0.1:1", timeout_ms: 5000 } } },
    });
    close = server.close;
    client = await connectClient(server.url);
  });
  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await close?.();
    vi.unstubAllEnvs();
  });

  it("tools/call 执行真实 Python 并返回结构化输出", { timeout: 20_000 }, async () => {
    const result = await callPython(client, "print('你好', 6 * 7)");
    expectDone(result, "你好 42\n");
    expect(result.text).toContain("你好 42");
  });

  it("预注入宿主配置的源可被直接注入的 discover 读取", { timeout: 20_000 }, async () => {
    const code = "ids = [item['sourceId'] for item in discover(tool='search', limit=50)]\n" +
      "assert 'http_host_probe' in ids, ids\nprint('discover-host-ok')";
    expectDone(await callPython(client, code), "discover-host-ok\n");
  });

  it("timeout_ms 支持超过默认 300000，并校验正整数与 Node 定时器溢出边界", { timeout: 20_000 }, async () => {
    expect(TIMEOUT_MS).toBe(300_000);
    expectDone(await callPython(client, "print('默认预算可用')"), "默认预算可用\n");
    expectDone(await callPython(client, "print('过了默认值')", 300_001), "过了默认值\n");
    expectDone(await callPython(client, "print('上限内')", 2_147_483_647), "上限内\n");
    for (const timeoutMs of [2_147_483_648, 0, -1, 1.5]) {
      const rejected = await callPython(client, "print('不应执行')", timeoutMs);
      expect(rejected.isError, rejected.text).toBe(true);
      expect(rejected.stdout).toBe("");
    }
  });

  it("脚本异常仍返回成功工具结果、保留 stdout 与 traceback，超时后会话仍可恢复", { timeout: 20_000 }, async () => {
    const failed = await callPython(client, "print('before')\nraise ValueError('boom')");
    expect(failed.isError, failed.text).toBe(false);
    expect(failed.structured).toMatchObject({ stdout: "before\n", exit_code: 1 });
    expect(failed.structured).not.toHaveProperty("exitCode");
    const stderr = String(failed.structured?.stderr ?? "");
    expect(stderr).toContain("Traceback (most recent call last)");
    expect(stderr).toContain("ValueError: boom");
    expect(failed.stdout).toBe("before");
    expect(failed.text).toContain("Python 退出码 1");
    expect(failed.text).toContain("before");

    const exited = await callPython(client, "import sys\nprint('partial')\nsys.exit(7)");
    expect(exited.isError, exited.text).toBe(false);
    expect(exited.structured).toEqual({ stdout: "partial\n", stderr: "", exit_code: 7 });
    expect(exited.text).toContain("Python 退出码 7");

    expectDone(await callPython(client, "print('after-error')"), "after-error\n");
    const timed = await callPython(client, "import time\ntime.sleep(5)\nprint('late')", 200);
    expect(timed.isError).toBe(true);
    expect(timed.text.length).toBeGreaterThan(0);
    expectDone(await callPython(client, "print('after-timeout')"), "after-timeout\n");
  });

  it("解释器启动失败属于工具错误而不是脚本退出码", { timeout: 20_000 }, async () => {
    try {
      vi.stubEnv("ASG_PYTHON", join(DOWNLOAD_DIR, "missing-python"));
      const failed = await callPython(client, "print('should-not-run')");
      expect(failed.isError).toBe(true);
      expect(failed.structured).toBeUndefined();
      expect(failed.text).toMatch(/无法启动 Python 子进程/);
    } finally {
      vi.stubEnv("ASG_PYTHON", PYTHON);
    }
    expectDone(await callPython(client, "print('after-launch-failure')"), "after-launch-failure\n");
  });

  it("并发同名文件使用不同 cwd 且结束后清理", { timeout: 20_000 }, async () => {
    const code = "import os, pathlib\n" +
      "pathlib.Path('shared.txt').write_text('ok', encoding='utf-8')\nprint(os.getcwd())";
    const results = await Promise.all([callPython(client, code), callPython(client, code)]);
    const cwds = results.map((result) => {
      expect(result.isError, result.text).toBe(false);
      expect(result.structured).toMatchObject({ stderr: "", exit_code: 0 });
      return result.stdout;
    });
    expect(cwds[0]).not.toBe(cwds[1]);
    for (const cwd of cwds) {
      expect(cwd.length).toBeGreaterThan(0);
      expect(existsSync(cwd)).toBe(false);
    }
  });

  it("publish 后另一次调用能 resolve 文件引用", { timeout: 20_000 }, async () => {
    const published = await callPython(client, "import pathlib\n" +
      "pathlib.Path('artifact.txt').write_text('artifact-body', encoding='utf-8')\nprint(publish('artifact.txt')['ref'])");
    expect(published.isError, published.text).toBe(false);
    const ref = published.stdout;
    expect(ref).toMatch(/^file@[0-9a-f]{64}$/);
    const resolved = await callPython(client, `resolved = resolve(${JSON.stringify(ref)})\n` +
      `assert resolved['ref'] == ${JSON.stringify(ref)}, resolved\nprint(resolved['ref'])`);
    expect(resolved.isError, resolved.text).toBe(false);
    expect(resolved.stdout).toBe(ref);
  });

  it("publish 改为不同文件名同内容仍复用同一 file@ 且可跨调用读取", { timeout: 20_000 }, async () => {
    const first = await callPython(client, "import pathlib\n" +
      "pathlib.Path('same.txt').write_text('hello publish', encoding='utf-8')\n" +
      "print(publish('same.txt')['ref'])");
    expect(first.isError, first.text).toBe(false);
    const ref = first.stdout;
    const second = await callPython(client, "import pathlib\n" +
      "pathlib.Path('same-copy.png').write_text('hello publish', encoding='utf-8')\n" +
      `published = publish('same-copy.png')\nassert published['ref'] == ${JSON.stringify(ref)}, published\n` +
      `resolved = resolve(${JSON.stringify(ref)})\nassert resolved['type'] == 'file', resolved\nprint(published['ref'])`);
    expect(second.isError, second.text).toBe(false);
    expect(second.stdout).toBe(ref);
  });

  it("publish 失败向 Python 暴露稳定 AsgError.code", { timeout: 20_000 }, async () => {
    const code = [
      "import json, os, pathlib",
      "from asg import publish",
      "codes = {}",
      "def check(label, fn):",
      "    try:",
      "        fn()",
      "    except RuntimeError as exc:",
      "        assert type(exc).__name__ == 'AsgError', (label, type(exc).__name__)",
      "        codes[label] = exc.code",
      "    else:",
      "        raise AssertionError(label + ' 未失败')",
      "pathlib.Path('folder').mkdir()",
      "check('missing', lambda: publish('nope.txt'))",
      "check('outside', lambda: publish('../outside.txt'))",
      "check('directory', lambda: publish('folder'))",
      "if hasattr(os, 'symlink'):",
      "    pathlib.Path('real.txt').write_text('x', encoding='utf-8')",
      "    os.symlink('real.txt', 'link.txt')",
      "    check('symlink', lambda: publish('link.txt'))",
      "print(json.dumps(codes, sort_keys=True))",
    ].join("\n");
    const result = await callPython(client, code);
    expect(result.isError, result.text).toBe(false);
    expect(JSON.parse(result.stdout)).toEqual({
      directory: "PUBLISH_NOT_REGULAR_FILE",
      missing: "PUBLISH_NOT_FOUND",
      outside: "PUBLISH_OUTSIDE_CWD",
      ...(process.platform === "win32" ? {} : { symlink: "PUBLISH_NOT_REGULAR_FILE" }),
    });
  });

  it("已配置 Bearer token 时 python 仍受现有鉴权保护", { timeout: 20_000 }, async () => {
    const secured = await startPythonHttp({}, "secret-token");
    let authed: Client | undefined;
    try {
      await expect(connectClient(secured.url)).rejects.toMatchObject({ code: 401 });
      authed = await connectClient(secured.url, "secret-token");
      expectDone(await callPython(authed, "print('authed')"), "authed\n");
    } finally {
      await authed?.close().catch(() => undefined);
      await secured.close();
    }
  });
});
