/** asg update check|apply */

import { takeValue } from "../args.js";
import type { CommandFn } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import { runUpdate, type UpdateAction } from "../deps/update.js";

const USAGE = `用法: asg update <check|apply> [--version <v>]

  check              查询是否有可用更新
  apply              下载、校验、切换版本并重启；失败自动回滚
  apply --version v  安装指定版本

更新期间整栈会重启，MCP 连接会短暂断开。`;

function parseUpdateAction(subcommand: string): UpdateAction {
  if (!["check", "apply"].includes(subcommand)) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, `未知子命令：${subcommand}\n\n${USAGE}`);
  }
  return subcommand as UpdateAction;
}

function isAheadOfRelease(result: Awaited<ReturnType<typeof runUpdate>>): boolean {
  if (!result.current_version) return false;
  if (!result.version) return false;
  return result.current_version !== result.version;
}

function formatAvailableUpdate(result: Awaited<ReturnType<typeof runUpdate>>): string {
  const current = result.current_version ? `：${result.current_version}` : "";
  return `有可用更新${current} → ${result.version ?? "未知"}。`;
}

function formatLatestVersion(result: Awaited<ReturnType<typeof runUpdate>>): string {
  return `已是最新版本${result.version ? `（${result.version}）` : ""}。`;
}

function formatCheckResult(result: Awaited<ReturnType<typeof runUpdate>>): string {
  if (!result.up_to_date) return formatAvailableUpdate(result);
  if (isAheadOfRelease(result)) {
    return `当前 ${result.current_version}，已不低于最新发布 ${result.version}。`;
  }
  return formatLatestVersion(result);
}

function formatUpdateHuman(action: UpdateAction, result: Awaited<ReturnType<typeof runUpdate>>): string {
  if (action === "check") return formatCheckResult(result);
  return `更新完成${result.version ? `（目标版本 ${result.version}）` : ""}，整栈已重启。`;
}

function isUpdateHelp(flag: string): boolean {
  return flag === "-h" || flag === "--help";
}

function validateVersionOption(action: UpdateAction, version: string | undefined): void {
  if (version !== undefined && action === "check") {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "--version 只用于 apply");
  }
}

export const run: CommandFn = async ({ root, reporter, rest }) => {
  const [subcommand, ...args] = rest;

  if (!subcommand) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, USAGE);
  }
  if (isUpdateHelp(subcommand)) {
    return { data: { usage: USAGE }, human: USAGE };
  }
  const action = parseUpdateAction(subcommand);

  const version = takeValue(args, "--version");
  if (args.length > 0) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, `未知参数：${args.join(" ")}\n\n${USAGE}`);
  }
  validateVersionOption(action, version);

  const result = await runUpdate({
    root,
    action,
    ...(version === undefined ? {} : { version }),
    reporter,
  });

  return { data: result, human: formatUpdateHuman(action, result) };
};
