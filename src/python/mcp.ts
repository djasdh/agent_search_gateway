/** 网关共享的 Python MCP 工具：HTTP /mcp 与 `asg python --mcp` 复用同一注册与执行契约。 */
import process from "node:process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GATEWAY_VERSION } from "../version.js";
import type { PythonRunResult } from "./runner.js";
import { createPythonSession, REQUIREMENT_PATTERN, TIMEOUT_MS, type PythonSession } from "./session.js";

const PYTHON_DESCRIPTION = `在新解释器中执行 Python，print 写入 stdout，返回 stdout、stderr 和 exitCode。以网关或 CLI 用户权限运行，非沙箱。
参数示例（? 表示可选）：{ code: "import numpy as np\\nprint(np.mean([1, 2, 3]))", packages?: ["numpy"], timeout_ms?: 30000 }
内置函数无需导入：search、fetch、resolve、publish、discover、install、fuzzy_search、fuzzy_match、parse_text。help(函数名) 显示用法。
discover 查询本地来源或仓库，记录的 available 为布尔值；install 安装适配器，返回的 available 为 full、partial 或 none。`;

const pythonInputSchema = z.strictObject({
  code: z.string().describe("Python 源码"),
  packages: z
    .array(z.string().regex(REQUIREMENT_PATTERN, "包声明仅接受 name 或 name==version"))
    .optional()
    .describe("需安装的依赖，每项为 name 或 name==version"),
  timeout_ms: z
    .number()
    .int()
    .min(1)
    .max(TIMEOUT_MS)
    .optional()
    .describe(`执行超时时间（毫秒），默认 ${TIMEOUT_MS}`),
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

export function registerPythonTool(
  server: McpServer,
  session: PythonSession,
  resolveSignal: (signal: AbortSignal) => AbortSignal = (signal) => signal,
): void {
  server.registerTool(
    "python",
    { description: PYTHON_DESCRIPTION, inputSchema: pythonInputSchema, outputSchema: pythonOutputSchema },
    async (args, extra) => {
      try {
        const result = await session.run(args, resolveSignal(extra.signal));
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
