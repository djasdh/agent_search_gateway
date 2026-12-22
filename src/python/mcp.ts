/** 网关共享的 Python MCP 工具：HTTP /mcp 与 `asg python --mcp` 复用同一注册与执行契约。 */
import process from "node:process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GATEWAY_VERSION } from "../version.js";
import type { PythonRunResult } from "./runner.js";
import { createPythonSession, REQUIREMENT_PATTERN, TIMEOUT_MS, type PythonSession } from "./session.js";

const PYTHON_DESCRIPTION =
  "直接运行 Python，用 print 返回结果，如 print(search('量子计算'))。" +
  "可直接用 search、fetch、resolve、publish、discover、install、fuzzy_search、fuzzy_match、parse_text。" +
  "按需用 discover 查本地来源或仓库能力（repository=True/<name>），用 install(target) 安装仓库适配器，help(search)/help(fetch)/help(discover)/help(install) 查参数。" +
  "fetch 可用 source 指定优先抓取源（sourceId 或 discover(tool='fetch') 记录），省略时按 URL 自动选择。" +
  "install 返回的 available 是 full/partial/none 字符串，须显式比较；discover 每项的 available 是布尔值。" +
  "每次使用新解释器，以运行网关或 CLI 的用户权限运行，非沙箱，仅限可信客户端。";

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
  truncated: z.boolean().optional(),
  total_chars: z.number().int().min(0).optional(),
  returned_chars: z.number().int().min(0).optional(),
  stdout_truncated: z.boolean().optional(),
  stdout_total_chars: z.number().int().min(0).optional(),
  stdout_returned_chars: z.number().int().min(0).optional(),
  stderr_truncated: z.boolean().optional(),
  stderr_total_chars: z.number().int().min(0).optional(),
  stderr_returned_chars: z.number().int().min(0).optional(),
});
const TEXT_LIMIT = 4096;
const TRUNCATED_HINT = "\n…（输出已截断，完整内容见 structuredContent）";
const STRUCTURED_TRUNCATED_HINT =
  "\n…（输出已截断，structuredContent 也受 1 MiB 上限截断，详见 truncated/total_chars/returned_chars）";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function truncatedHint(result: PythonRunResult): string {
  return result.truncated ? STRUCTURED_TRUNCATED_HINT : TRUNCATED_HINT;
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
  const hint = truncatedHint(result);
  return `${full.slice(0, TEXT_LIMIT - hint.length)}${hint}`;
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
