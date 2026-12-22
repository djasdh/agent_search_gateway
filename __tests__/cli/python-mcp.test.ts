import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TSX_CLI = join(REPO, "node_modules", "tsx", "dist", "cli.mjs");
const CLI_ENTRY = join(REPO, "src", "cli", "asg.ts");
const TIMEOUT = 60_000;
const CONFIG = JSON.stringify({ logging: { level: "error", file: "" }, flaresolverr: { enabled: false }, browser: { enabled: false }, embedding: { enabled: false } });
function resolvePython(): string {
  const fallback = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const candidate of [process.env.ASG_PYTHON?.trim(), ...fallback]) {
    if (!candidate) continue;
    const probe = spawnSync(candidate, ["-c", "import sys; print(sys.version_info[0])"], {
      encoding: "utf8", timeout: 10_000, windowsHide: true,
    });
    if (probe.status === 0 && probe.stdout.trim() === "3") return candidate;
  }
  throw new Error("未找到 Python 3");
}
const PYTHON = resolvePython();
interface Workspace {
  parent: string; root: string; work: string; wheelhouse: string; home: string; cache: string; tmp: string;
}
type RawResult = { content?: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown>;
  isError?: boolean };
let workspace!: Workspace;
let client!: Client;

function makeWorkspace(): Workspace {
  const parent = mkdtempSync(join(tmpdir(), "asg-python-mcp-"));
  const ws: Workspace = {
    parent, root: join(parent, "root"), work: join(parent, "work"), wheelhouse: join(parent, "wheelhouse"),
    home: join(parent, "home"), cache: join(parent, "cache"), tmp: join(parent, "tmp"),
  };
  for (const dir of [ws.root, ws.work, ws.home, ws.cache, ws.tmp]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(ws.root, "gateway.yaml"), CONFIG, "utf8");
  const smoke = spawnSync(PYTHON, [join(REPO, "scripts", "install", "smoke-python.py"), ws.wheelhouse], {
    encoding: "utf8", timeout: 20_000, windowsHide: true,
  });
  if (smoke.status !== 0) throw new Error(`生成离线包失败：${smoke.stderr}`);
  return ws;
}

function testEnv(ws: Workspace): Record<string, string> {
  return {
    ASG_PYTHON: PYTHON, ASG_PYTHON_WHEELHOUSE: ws.wheelhouse, HOME: ws.home, USERPROFILE: ws.home,
    XDG_CACHE_HOME: ws.cache, TMPDIR: ws.tmp, TMP: ws.tmp, TEMP: ws.tmp, PIP_DISABLE_PIP_VERSION_CHECK: "1",
  };
}
async function callPython(args: Record<string, unknown>) {
  const raw = (await client.callTool({ name: "python", arguments: args })) as unknown as RawResult;
  const sc = raw.structuredContent;
  const text = (raw.content ?? []).flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("");
  const field = (key: string): string => (typeof sc?.[key] === "string" ? (sc[key] as string) : "");
  return { raw, text, isError: raw.isError === true, sc, stdout: field("stdout"), stderr: field("stderr"), exit_code: sc?.exit_code };
}

beforeAll(async () => {
  workspace = makeWorkspace();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [TSX_CLI, CLI_ENTRY, "--root", workspace.root, "python", "--mcp"],
    cwd: workspace.work,
    env: testEnv(workspace),
  });
  client = new Client({ name: "python-mcp-test", version: "1.0.0" });
  await client.connect(transport);
}, TIMEOUT);
afterAll(async () => {
  await client?.close().catch(() => undefined);
  if (workspace) rmSync(workspace.parent, { recursive: true, force: true });
});

describe("asg python --mcp", () => {
  it("只暴露 python 工具且输入契约严格", { timeout: TIMEOUT }, async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["python"]);
    const description = tools[0]!.description ?? "";
    expect(description).toContain("help");
    expect(description).toContain("search");
    expect(description).toContain("discover(repository=True, group_by='adapter')");
    expect(description).not.toContain("repository=...");
    expect(description).toContain("exit_code");
    expect(description).toContain("isError=false");
    expect(description).not.toMatch(
      /from asg import\s+(discover|search|fetch|resolve|publish|fuzzy_search|fuzzy_match|parse_text)/,
    );
    const schema = tools[0]!.inputSchema;
    const props = schema.properties as Record<string, Record<string, unknown>>;
    expect(schema.required).toContain("code");
    expect(props.code).toMatchObject({ type: "string" });
    expect(props.packages).toMatchObject({ type: "array", items: { type: "string" } });
    expect(props.timeout_ms).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 2_147_483_647,
      description: "执行超时时间（毫秒），默认 300000，可按需调整。",
    });
  });

  it("直接注入函数，help(search) 可用且覆盖名字不影响下一次调用", { timeout: TIMEOUT }, async () => {
    const direct = await callPython({
      code: [
        "assert callable(search)",
        "import io, contextlib, asg",
        "assert all(globals()[name] is getattr(asg, name) for name in asg.__all__)",
        "out = io.StringIO()",
        "with contextlib.redirect_stdout(out): help(search)",
        "text = out.getvalue()",
        "for word in ('engines', 'variants', 'match'):",
        "    assert word in text, (word, text)",
        "search = None",
        "print('direct_ok')",
      ].join("\n"),
    });
    expect(direct.isError, direct.text).toBe(false);
    expect(direct.sc).toEqual({ stdout: "direct_ok\n", stderr: "", exit_code: 0 });
    const next = await callPython({
      code: "import asg\nassert callable(search) and search is asg.search\nprint('clean')",
    });
    expect(next.isError, next.text).toBe(false);
    expect(next.sc).toEqual({ stdout: "clean\n", stderr: "", exit_code: 0 });
  });

  it("真实 discover('pdf', tool='fetch', match='exact') 命中内置抓取能力", { timeout: TIMEOUT }, async () => {
    const result = await callPython({ code: "from asg import discover\nitems = discover('pdf', tool='fetch', match='exact')\nassert any(i['sourceId'] == 'builtin:web' and i['capability']['name'] == 'pdf' for i in items), items\nprint('pdf-ok')" });
    expect(result.isError, result.text).toBe(false);
    expect(result.sc).toEqual({ stdout: "pdf-ok\n", stderr: "", exit_code: 0 });
    expect(result.text).toContain("pdf-ok");
  });

  it("publish 读取启动 cwd 内的产物文件", { timeout: TIMEOUT }, async () => {
    const result = await callPython({
      code: "import pathlib\nfrom asg import publish\npathlib.Path('artifact.txt').write_text('from-mcp', encoding='utf-8')\nprint(publish('artifact.txt')['ref'])",
    });
    expect(result.isError, result.text).toBe(false);
    const digest = createHash("sha256").update(readFileSync(join(workspace.work, "artifact.txt"))).digest("hex");
    expect(result.stdout.trim()).toBe(`file@${digest}`);
    expect(result.exit_code).toBe(0);
  });

  it("并发调用隔离环境与 packages，且离线包可用", { timeout: TIMEOUT }, async () => {
    const [withPkg, bare] = await Promise.all([
      callPython({ packages: ["asg-smoke==1.0"], code: "import os, time\nos.environ['ASG_MCP_LEAK'] = '1'\ntime.sleep(0.2)\nimport asg_smoke\nprint('pkg=' + str(asg_smoke.answer))" }),
      callPython({ code: "import os, time\ntime.sleep(0.2)\nassert 'ASG_MCP_LEAK' not in os.environ\ntry: import asg_smoke\nexcept ModuleNotFoundError: print('isolated')\nelse: raise SystemExit(4)" }),
    ]);
    expect(withPkg.isError, withPkg.text).toBe(false);
    expect(withPkg.stdout.trim()).toBe("pkg=42");
    expect(bare.isError, bare.text).toBe(false);
    expect(bare.stdout.trim()).toBe("isolated");
  });

  it("超过 4K 输出保留完整 structuredContent 且 text 精简预览", { timeout: TIMEOUT }, async () => {
    const full = `HEAD-${"a".repeat(5000)}\nTAIL-END\n`;
    const result = await callPython({ code: "print('HEAD-' + 'a' * 5000)\nprint('TAIL-END')" });
    expect(result.isError, result.text).toBe(false);
    expect(result.sc).toEqual({ stdout: full, stderr: "", exit_code: 0 });
    expect(result.text.length).toBeLessThan(full.length);
    expect(result.text.length).toBeLessThanOrEqual(4096);
    expect(result.text.startsWith("HEAD-")).toBe(true);
    expect(result.text).not.toContain("TAIL-END");
    expect(result.text).toContain("完整内容见 structuredContent");
  });

  it("超过 1 MiB 的 stdout/stderr 以结构化字段报告截断与真实字符数", { timeout: TIMEOUT }, async () => {
    const out = await callPython({ code: "print('y' * 1500000)" });
    expect(out.isError, out.text).toBe(false);
    const outSc = out.sc ?? {};
    expect(outSc.truncated).toBe(true);
    expect(outSc.stdout_truncated).toBe(true);
    expect(outSc.stderr_truncated).toBe(false);
    expect(outSc.total_chars).toBe(1500001);
    expect(outSc.stdout_total_chars).toBe(1500001);
    expect(outSc.returned_chars).toBe(1_048_576);
    expect(outSc.stdout_returned_chars).toBe(1_048_576);
    expect(out.stdout.length).toBe(1_048_576);
    expect(out.text).toContain("输出已截断");
    expect(out.text).toContain("structuredContent");
    expect(out.text).not.toContain("完整内容");
    expect(out.text.length).toBeLessThanOrEqual(4096);

    const err = await callPython({ code: "import sys\nsys.stderr.write('错' * 400000)" });
    expect(err.isError, err.text).toBe(false);
    const errSc = err.sc ?? {};
    expect(errSc.truncated).toBe(true);
    expect(errSc.stderr_truncated).toBe(true);
    expect(errSc.total_chars).toBe(400000);
    expect(errSc.stderr_total_chars).toBe(400000);
    expect(err.stderr).not.toContain("\uFFFD");
    expect(errSc.returned_chars).toBe([...err.stderr].length);
    expect(errSc.stderr_returned_chars).toBe([...err.stderr].length);
    expect(err.text).toContain("输出已截断");
    expect(err.text).toContain("structuredContent");
    expect(err.text).not.toContain("完整内容");
  });

  it("未知参数与非法包名拒绝且不执行脚本", { timeout: TIMEOUT }, async () => {
    const marker = join(workspace.work, "rejected-ran.txt");
    const script = "import pathlib\npathlib.Path('rejected-ran.txt').write_text('ran')";
    const unknown = await callPython({ code: script, extra: true });
    expect(unknown.isError).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const badPkg = await callPython({ code: script, packages: ["bad package!"] });
    expect(badPkg.isError).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("超时返回 isError 后会话仍可继续调用", { timeout: TIMEOUT }, async () => {
    const timed = await callPython({ code: "import time\ntime.sleep(5)\nprint('late')", timeout_ms: 150 });
    expect(timed.isError).toBe(true);
    expect(timed.text.length).toBeGreaterThan(0);
    const next = await callPython({ code: "print('after-timeout')" });
    expect(next.isError, next.text).toBe(false);
    expect(next.sc).toEqual({ stdout: "after-timeout\n", stderr: "", exit_code: 0 });
  });

  it("非零退出返回成功工具结果与完整结构化输出", { timeout: TIMEOUT }, async () => {
    const result = await callPython({
      code: "import sys\nprint('out-line')\nprint('err-line', file=sys.stderr)\nsys.exit(7)",
    });
    expect(result.isError, result.text).toBe(false);
    expect(result.sc).toEqual({ stdout: "out-line\n", stderr: "err-line\n", exit_code: 7 });
    expect(result.sc).not.toHaveProperty("exitCode");
    expect(result.text).toContain("Python 退出码 7");
    expect(result.text).toContain("out-line");
    expect(result.text).toContain("err-line");
  });

  it("未捕获异常保留 traceback 且异常前 stdout 可按字段读取", { timeout: TIMEOUT }, async () => {
    const result = await callPython({
      code: "print('before')\nraise ValueError('demo')",
    });
    expect(result.isError, result.text).toBe(false);
    expect(result.sc).toMatchObject({ stdout: "before\n", exit_code: 1 });
    expect(result.sc).not.toHaveProperty("exitCode");
    expect(result.stderr).toContain("Traceback (most recent call last)");
    expect(result.stderr).toContain("ValueError: demo");
    expect(result.text).toContain("Python 退出码 1");
    expect(result.text).toContain("before");
  });

  it("stdio 解释器启动失败返回工具错误而不是结构化结果", { timeout: TIMEOUT }, async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [TSX_CLI, CLI_ENTRY, "--root", workspace.root, "python", "--mcp"],
      cwd: workspace.work,
      env: { ...testEnv(workspace), ASG_PYTHON: join(workspace.work, "missing-python") },
    });
    const failed = new Client({ name: "python-mcp-launch-failure", version: "1.0.0" });
    try {
      await failed.connect(transport);
      const result = (await failed.callTool({
        name: "python",
        arguments: { code: "print('should-not-run')" },
      })) as RawResult;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      const text = (result.content ?? []).flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("");
      expect(text).toMatch(/无法启动 Python 子进程/);
    } finally {
      await failed.close().catch(() => undefined);
    }
  });
});
