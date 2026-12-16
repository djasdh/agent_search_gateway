/**
 * `asg migrate search-sources [--check] [--apply] [--rollback [--id <id>]] [--only <sources>]`
 *
 * 迁移旧搜索引擎路由与 SearXNG 商业凭据到网关原生源；可重复执行、可回滚，报告不包含密钥值。
 */

import type { CommandFn, CommandResult } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import type { Reporter } from "../output.js";
import { takeFlag, takeValue } from "../args.js";
import { restartForConfig } from "../runtime/stack.js";
import {
  applySearchSourceMigration,
  checkSearchSourceMigration,
  rollbackSearchSourceMigration,
  type MigrationReport,
} from "../migrate/search-sources.js";

type RestartFn = (root: string, reporter: Reporter) => Promise<void>;
const defaultRestart: RestartFn = (root, reporter) => restartForConfig(root, reporter);
let restart: RestartFn = defaultRestart;

export function setMigrateRestartForTests(fn: RestartFn | null): void {
  restart = fn ?? defaultRestart;
}

function renderReport(report: MigrationReport): string {
  const lines: string[] = [];
  lines.push(`action=${report.action} dry_run=${report.dry_run}${report.id ? ` id=${report.id}` : ""}`);
  if (report.already_migrated) lines.push("已是迁移后状态（幂等跳过）");
  if (report.already_rolled_back) lines.push("该迁移已回滚（幂等跳过）");
  if (report.action === "rollback" && !report.already_rolled_back) {
    lines.push("rollback_compat: 旧格式配置需要兼容版本（升级前的 0.4.x 网关）才能启动；当前新运行时不再接受旧搜索配置。");
  }
  if (report.changed_files.length > 0) lines.push(`changed_files=${report.changed_files.join(",")}`);
  for (const item of report.route_diff) {
    lines.push(
      `route ${item.category}: before ${item.before.resident.join(",") || "-"} / ${item.before.rotating.join(",") || "-"} → after ${item.after.resident.join(",") || "-"} / ${item.after.rotating.join(",") || "-"}`,
    );
  }
  for (const warning of report.warnings) lines.push(`warning: ${warning}`);
  for (const warning of report.searxng_duplicate_risk.warnings) lines.push(`searxng: ${warning}`);
  return lines.join("\n");
}

export const run: CommandFn = async ({ root, reporter, rest }) => {
  const [sub, ...args] = rest;
  if (sub !== "search-sources") {
    throw new CliError(
      "UNEXPECTED",
      EXIT.USAGE,
      "用法: asg migrate search-sources [--check] [--apply] [--rollback [--id <id>]] [--only <sources>]",
    );
  }
  const check = takeFlag(args, "--check");
  const apply = takeFlag(args, "--apply");
  const rollback = takeFlag(args, "--rollback");
  const dryRun = takeFlag(args, "--dry-run");
  const id = takeValue(args, "--id");
  const onlyRaw = takeValue(args, "--only") ?? takeValue(args, "--source");
  if (args.length > 0) {
    throw new CliError(
      "UNEXPECTED",
      EXIT.USAGE,
      `未知参数：${args.join(" ")}（用法: asg migrate search-sources [--check] [--apply] [--rollback]）`,
    );
  }
  const modes = [check, apply, rollback].filter(Boolean).length;
  if (modes > 1) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "--check / --apply / --rollback 只能选一个");
  }
  const onlySources = onlyRaw
    ? onlyRaw
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : undefined;
  if (onlySources && rollback) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "--only 不能与 --rollback 同用");
  }

  if (rollback) {
    const report = rollbackSearchSourceMigration(root, {
      ...(id ? { id } : {}),
      dryRun: dryRun || check,
    });
    if (!report.dry_run && !report.already_rolled_back) await restart(root, reporter);
    return {
      data: { ...report, ...(report.dry_run || report.already_rolled_back ? {} : { restart: "all", restarted: true }) },
      human: renderReport(report),
    };
  }

  if (apply && !dryRun) {
    const report = applySearchSourceMigration(root, {
      ...(onlySources ? { onlySources } : {}),
    });
    if (!report.already_migrated && report.changed_files.length > 0) {
      await restart(root, reporter);
    }
    return {
      data: {
        ...report,
        ...(report.already_migrated || report.changed_files.length === 0
          ? { restart: "none", restarted: false }
          : { restart: "all", restarted: true }),
      },
      human: renderReport(report),
    };
  }

  const report = checkSearchSourceMigration(root, {
    ...(onlySources ? { onlySources } : {}),
  });
  return { data: report, human: renderReport(report) };
};
