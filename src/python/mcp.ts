/** `asg python --mcp`：本地可信 Python 的 stdio MCP 服务（仅一个 python 工具）。 */
import process from "node:process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GATEWAY_VERSION } from "../version.js";
import type { PythonRunResult } from "./runner.js";
import { createPythonSession, REQUIREMENT_PATTERN, TIMEOUT_MS, type PythonSession } from "./session.js";

const PYTHON_DESCRIPTION =
  "执行本地 Python 源码（仅面向可信本地 MCP 客户端）。代码与依赖以启动本进程的用户权限运行，不是沙箱；不要运行不可信代码。" +
  "每次调用启动独立解释器，不保留变量或模块状态。脚本可 `from asg import discover, search, fetch, resolve, publish` 调用网关五个原子函数；" +
  "随包解释器预装 polars、rapidfuzz、xlsxwriter。用 `from asg import fuzzy_search, fuzzy_match, parse_text` 在本地筛选原对象、匹配单项或提取 json/date/number/table。" +
  "`search(q, match='fuzzy', variants=[纠错词])` 支持近似选源及最多三个额外上游查询；`resolve(标题, match='fuzzy', candidates=hits)` 在给定候选中匹配。" +
  "交付文件用 `print(publish('路径'))`：仅允许当前工作目录 cwd 内的常规文件，返回 `file@sha256` 引用。" +
  "`packages` 可选，每项为 `name` 或 `name==version`（与 `--with` 相同，仅 wheel，省略时不安装依赖）；" +
  `\`timeout_ms\` 为 1-${TIMEOUT_MS} 毫秒（默认 ${TIMEOUT_MS}）。返回 stdout、stderr 与 exitCode，非零退出码标记失败。`;

const pythonInputSchema = z.strictObject({
  code: z.string().describe("要执行的 Python 源码；每次调用启动新的解释器"),
  packages: z
    .array(z.string().regex(REQUIREMENT_PATTERN, "包声明仅接受 name 或 name==version"))
    .optional()
    .describe("可选依赖声明列表，每项为 name 或 name==version；省略时不安装依赖"),
  timeout_ms: z
    .number()
    .int()
    .min(1)
    .max(TIMEOUT_MS)
    .optional()
    .describe(`执行超时毫秒数（1-${TIMEOUT_MS}，默认 ${TIMEOUT_MS}）`),
});
const pythonOutputSchema = z.strictObject({
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.number().int(),
});
const TEXT_LIMIT = 4096;
const TRUNCATED_HINT = "\n…（输出已截断，完整内容见 structuredContent）";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function renderText(result: PythonRunResult): string {
  const chunks: string[] = [];
  if (result.exitCode !== 0) chunks.push(`Python 退出码 ${result.exitCode}`);
  for (const part of [result.stdout, result.stderr]) {
    const trimmed = part.trimEnd();
    if (trimmed) chunks.push(trimmed);
  }
  const full = chunks.join("\n") || (result.exitCode === 0 ? "Python 执行完成（无输出）" : "");
  if (full.length <= TEXT_LIMIT) return full;
  return `${full.slice(0, TEXT_LIMIT - TRUNCATED_HINT.length)}${TRUNCATED_HINT}`;
}

function registerPythonTool(server: McpServer, session: PythonSession): void {
  server.registerTool(
    "python",
    { description: PYTHON_DESCRIPTION, inputSchema: pythonInputSchema, outputSchema: pythonOutputSchema },
    async (args, extra) => {
      try {
        const result = await session.run(args, extra.signal);
        return {
          content: [{ type: "text" as const, text: renderText(result) }],
          structuredContent: { ...result },
          isError: result.exitCode !== 0,
        };
      } catch (error) {
        return { content: [{ type: "text" as const, text: errorMessage(error) }], isError: true };
      }
    },
  );
}

/** 仅 stdio：退出事件只唤醒主 Promise，finally 统一清理监听器并关闭 server/session。 */
export async function servePythonMcp(root: string, cwd: string): Promise<void> {
  const session = createPythonSession(root, cwd);
  const server = new McpServer(
    { name: "agent-search-gateway", version: GATEWAY_VERSION },
    { capabilities: { tools: {} } },
  );
  const transport = new StdioServerTransport();
  const saved = { log: console.log, info: console.info, debug: console.debug };
  const redirect = console.error.bind(console);
  console.log = redirect;
  console.info = redirect;
  console.debug = redirect;

  let finish!: () => void;
  const exited = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const onExit = (): void => finish();
  const cleanup = (): void => {
    process.stdin.off("end", onExit);
    process.stdin.off("close", onExit);
    process.stdin.off("error", onExit);
    process.off("SIGINT", onExit);
    process.off("SIGTERM", onExit);
    server.server.onclose = undefined;
    console.log = saved.log;
    console.info = saved.info;
    console.debug = saved.debug;
  };

  try {
    registerPythonTool(server, session);
    server.server.onclose = onExit;
    process.stdin.on("end", onExit);
    process.stdin.on("close", onExit);
    process.stdin.on("error", onExit);
    process.on("SIGINT", onExit);
    process.on("SIGTERM", onExit);
    await server.connect(transport);
    await exited;
  } finally {
    cleanup();
    await server.close().catch(() => undefined);
    await session.close().catch(() => undefined);
  }
}
