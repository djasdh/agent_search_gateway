/** 网关共享的 Python MCP 工具：HTTP /mcp 与 `asg python --mcp` 复用同一注册与执行契约。 */
import process from "node:process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GATEWAY_VERSION } from "../version.js";
import { MAX_TIMEOUT_MS, type PythonRunResult } from "./runner.js";
import { createPythonSession, REQUIREMENT_PATTERN, TIMEOUT_MS, type PythonSession } from "./session.js";

const PYTHON_DESCRIPTION =
  "在独立解释器中执行 Python，通过 print 输出结果。以网关或 CLI 用户权限运行，非沙箱。\n\n" +
  "示例：print(fetch(\"https://example.com\")[\"text\"][:200])\n\n" +
  "按需遍历全部搜索结果（每页 5 条，break 可提前停止）：\nfor row in search(\"关键词\", limit=5): print(row[\"ref\"])\n\n" +
  "内置函数无需导入：search、fetch、resolve、publish、discover、install、fuzzy_search、fuzzy_match、parse_text。使用 help(函数名) 查看详细用法。\n\n" +
  "discover() 查询本地能力，discover(repository=True) 查询已启用仓库，discover(repository=True, group_by='adapter') 按适配器聚合。能力记录的 available 是布尔值；install(target) 接受仓库记录，安装回执的 availability 为 full、partial 或 none。\n\n" +
  "HTTP MCP 使用临时工作目录，调用结束后自动清理，需要保留的文件请在本次调用内使用 publish() 发布。\n\n" +
  "脚本正常启动后，即使以非零退出码结束也返回成功工具结果（isError=false）：从 structuredContent 读取 stdout、stderr 与 exit_code，文本会提示非零退出码，未捕获异常的 traceback 保留在 stderr。只有启动失败、超时、取消或传输错误等工具失败才返回 isError=true。";

const pythonInputSchema = z.strictObject({
  code: z.string().describe("Python 源码"),
  packages: z
    .array(z.string().regex(REQUIREMENT_PATTERN, "包声明仅接受 name 或 name==version"))
    .optional()
    .describe("额外 Python 依赖列表，每项为 name 或 name==version。首次安装可能联网，pip 安装超时 30 秒，安装结果缓存于 data/python/ 并自动复用。可通过 ASG_PYTHON_WHEELHOUSE 配置离线安装。"),
  timeout_ms: z
    .number()
    .int()
    .min(1)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(`执行超时时间（毫秒），默认 ${TIMEOUT_MS}，可按需调整。`),
});
const pythonOutputSchema = z.strictObject({
  stdout: z.string(),
  stderr: z.string(),
  exit_code: z.number().int(),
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
        const { exitCode, ...rest } = result;
        return {
          content: [{ type: "text" as const, text: renderText(result) }],
          structuredContent: { ...rest, exit_code: exitCode },
          isError: false,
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
