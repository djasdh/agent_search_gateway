#!/usr/bin/env node
/** asg CLI 入口：解析全局参数、分发命令、统一输出与退出码。 */

import process from "node:process";
import { parseInvocation } from "./args.js";
import type { CommandFn } from "./context.js";
import { CliError, EXIT, asCliError } from "./errors.js";
import { Reporter, type ResultPayload } from "./output.js";
import { resolveRoot, version } from "./root.js";

const USAGE = `用法: asg <命令> [选项]

命令:
  status                      三个服务的现场探测
  search <query> [选项]       对运行中的网关做搜索测试
  fetch <url|ref> [选项]      对运行中的网关做抓取/对象读取测试
  start | stop | restart      整栈启停
  serve                       前台 supervisor（供服务管理器调用）
  logs [service...] [-f]      日志；默认合并 gateway + supervisor
  config get|set|validate      gateway.yaml / secrets.yaml
  engines list|status|enable|disable|route|secret  搜索引擎（searxng + 网关原生源）
  categories list|explain|route|clear   类别索引与类别路由策略
  extensions search|install|setup|list|remove|config|secret|repo  第三方插件与适配器仓库
  browser status|install       Playwright 浏览器
  python [--with <name[==version]>]... (-c <code> | - | <file>)  在调用目录运行本地 Python 脚本
  python --mcp                仅提供 python 的 stdio 服务；HTTP /mcp 已默认提供 python
  adlist update               广告过滤列表
  update check|apply          自更新
  doctor                      环境与配置检查

全局选项:
  --root <dir>                安装根（默认向上查找 gateway.yaml）
  --json                      输出一个 JSON result
  --jsonl                     NDJSON 事件流，最后一行为 result
  -h, --help                  显示帮助
  -v, --version               显示版本
`;

type Loader = () => Promise<CommandFn>;

const COMMANDS: Record<string, Loader> = {
  status: () => import("./commands/status.js").then((m) => m.run),
  search: () => import("./commands/search.js").then((m) => m.run),
  fetch: () => import("./commands/fetch.js").then((m) => m.run),
  start: () => import("./commands/start.js").then((m) => m.run),
  stop: () => import("./commands/stop.js").then((m) => m.run),
  restart: () => import("./commands/restart.js").then((m) => m.run),
  serve: () => import("./commands/serve.js").then((m) => m.run),
  logs: () => import("./commands/logs.js").then((m) => m.run),
  config: () => import("./commands/config.js").then((m) => m.run),
  engines: () => import("./commands/engines.js").then((m) => m.run),
  categories: () => import("./commands/categories.js").then((m) => m.run),
  extensions: () => import("./commands/extensions.js").then((m) => m.run),
  browser: () => import("./commands/browser.js").then((m) => m.run),
  python: () => import("./commands/python.js").then((m) => m.run),
  adlist: () => import("./commands/adlist.js").then((m) => m.run),
  update: () => import("./commands/update.js").then((m) => m.run),
  doctor: () => import("./commands/doctor.js").then((m) => m.run),
};

// 带子命令的顶层命令在输出里带上子命令（config.set / engines.list ...）。
const SUBCOMMANDS = new Set([
  "config",
  "engines",
  "categories",
  "extensions",
  "browser",
  "adlist",
  "update",
]);

function parseErrorExit(error: unknown): number {
  const cliError = asCliError(error);
  process.stderr.write(`${cliError.message}\n\n${USAGE}`);
  return cliError.exitCode;
}

function resultNameFor(command: string, rest: string[]): string {
  const subcommand = SUBCOMMANDS.has(command) ? rest[0] : undefined;
  return subcommand ? `${command}.${subcommand}` : command;
}

function successPayload(command: string, result: Awaited<ReturnType<CommandFn>>): ResultPayload {
  return {
    schema_version: 1,
    ok: result.ok ?? true,
    command,
    data: result.data,
    ...(result.error ? { error: result.error } : {}),
  };
}

function failurePayload(command: string, cliError: CliError): ResultPayload {
  return {
    schema_version: 1,
    ok: false,
    command,
    error: {
      code: cliError.code,
      message: cliError.message,
      ...(cliError.details === undefined ? {} : { details: cliError.details }),
    },
  };
}

function reportCommandError(
  error: unknown,
  reporter: Reporter,
  command: string,
): number {
  const cliError = asCliError(error);
  // 只有真正的内部失败（退出码 1）才打印堆栈；参数错误 / 校验失败是正常流程。
  if (cliError.code === "UNEXPECTED" && cliError.exitCode === EXIT.FAIL && error instanceof Error && error.stack) {
    reporter.info(error.stack);
  }
  reporter.result(failurePayload(command, cliError));
  return cliError.exitCode;
}

async function executeCommand(
  loader: Loader,
  root: string,
  reporter: Reporter,
  rest: string[],
  resultName: string,
): Promise<number> {
  try {
    const run = await loader();
    const result = await run({ root, reporter, rest });
    reporter.result(successPayload(resultName, result), result.human);
    return result.exitCode ?? EXIT.OK;
  } catch (error) {
    return reportCommandError(error, reporter, resultName);
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let invocation;
  try {
    invocation = parseInvocation(argv);
  } catch (error) {
    return parseErrorExit(error);
  }

  const { globals, command, rest } = invocation;
  if (globals.help) {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }

  const reporter = new Reporter({ json: globals.json, jsonl: globals.jsonl });

  if (globals.version) {
    const root = resolveRoot(globals.root);
    process.stdout.write(`${version(root)}\n`);
    return EXIT.OK;
  }

  if (!command) {
    process.stdout.write(USAGE);
    return EXIT.USAGE;
  }

  const loader = COMMANDS[command];
  if (!loader) {
    reporter.info(`未知命令: ${command}\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  const root = resolveRoot(globals.root);
  return executeCommand(loader, root, reporter, rest, resultNameFor(command, rest));
}

const invoked = process.argv[1] ? process.argv[1] : "";
if (invoked.endsWith("asg.js") || invoked.endsWith("asg.ts")) {
  void main().then((code) => {
    process.exitCode = code;
  });
}

export { CliError, EXIT };
