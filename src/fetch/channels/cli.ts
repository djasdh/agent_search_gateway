/**
 * 统一 CLI 进程执行：所有 CLI 通道共用。
 *
 * 永不 `shell: true`；超时、命令不存在、非零退出都收敛成 `CliResult`，
 * 由各后端自己映射成业务错误码。
 */
import { execFile } from "node:child_process";
import type { CliResult, CliRunOptions } from "./types.js";

const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024;

type CliExecError = NodeJS.ErrnoException & { killed?: boolean };

function exitCodeOf(error: CliExecError | null): number | null {
  if (!error) return null;
  return typeof error.code === "number" ? error.code : null;
}

function spawnErrorOf(error: CliExecError | null): string | undefined {
  if (!error) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function toCliResult(
  err: Error | null,
  stdout: string | null,
  stderr: string | null,
): CliResult {
  const error = err as CliExecError | null;
  return {
    failed: Boolean(err),
    exitCode: exitCodeOf(error),
    timedOut: Boolean(error?.killed),
    spawnError: spawnErrorOf(error),
    stdout: stdout ?? "",
    stderr: stderr ?? "",
  };
}

export function runCliProcess(
  command: string,
  args: readonly string[],
  opts: CliRunOptions,
): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      {
        timeout: opts.timeoutMs,
        maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
        encoding: "utf8",
        windowsHide: true,
        env: opts.env ?? process.env,
        cwd: opts.cwd,
      },
      (err, stdout, stderr) => {
        resolve(toCliResult(err, stdout, stderr));
      },
    );
  });
}
