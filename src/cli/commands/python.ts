/** `asg python`：在调用目录运行本地 Python 脚本，原子调用按需装配网关宿主。 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { PythonHost } from "../../python/host.js";
import { runPython, type PythonPackages, type PythonRunResult } from "../../python/runner.js";
import type { CommandFn, CommandResult } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import type { Reporter } from "../output.js";

const TIMEOUT_MS = 5 * 60 * 1000;

const REQUIREMENT_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:==[A-Za-z0-9](?:[A-Za-z0-9._+!-]*[A-Za-z0-9])?)?$/;

const USAGE =
  "用法: asg python [--with <name[==version]>]... (-c <code> | - | <script.py>)\n\n" +
  "在调用目录执行本地 Python；首次调用 discover/search/fetch/resolve/publish 时才按 --root 装配网关。";

function usage(message: string): never {
  throw new CliError("UNEXPECTED", EXIT.USAGE, message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveExecutable(): string {
  const configured = process.env.ASG_PYTHON?.trim();
  if (configured) return configured;
  const relative =
    process.platform === "win32"
      ? "interpreter/python.exe"
      : "interpreter/bin/python3";
  const bundled = fileURLToPath(new URL(`../../../runtime/python/${relative}`, import.meta.url));
  if (!existsSync(bundled)) {
    throw new CliError(
      "PYTHON_MISSING",
      EXIT.MISSING,
      `未找到随包 Python 解释器：${bundled}（可通过 ASG_PYTHON 指定）`,
    );
  }
  return bundled;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readScript(path: string): Promise<string> {
  const file = resolve(process.cwd(), path);
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    throw new CliError("UNEXPECTED", EXIT.MISSING, `无法读取 Python 脚本 ${path}：${errorMessage(error)}`);
  }
}

function validateRequirement(value: string): string {
  if (!REQUIREMENT_PATTERN.test(value)) {
    usage(`--with 仅接受 name 或 name==version（禁止选项注入）：${value}\n${USAGE}`);
  }
  return value;
}

function parseWith(rest: string[]): { requirements: string[]; remaining: string[] } {
  const requirements: string[] = [];
  let index = 0;
  while (index < rest.length) {
    const arg = rest[index]!;
    let value: string;
    if (arg === "--with") {
      if (index + 1 >= rest.length) usage(`--with 需要包声明\n${USAGE}`);
      value = rest[index + 1]!;
      index += 2;
    } else if (arg.startsWith("--with=")) {
      value = arg.slice("--with=".length);
      index += 1;
    } else {
      break;
    }
    requirements.push(validateRequirement(value));
  }
  return { requirements, remaining: rest.slice(index) };
}

function packagesOption(root: string, requirements: string[]): PythonPackages | undefined {
  if (requirements.length === 0) return undefined;
  const wheelhouse = process.env.ASG_PYTHON_WHEELHOUSE?.trim();
  return wheelhouse
    ? { requirements, root, wheelhouse }
    : { requirements, root };
}

function noExtra(rest: string[], label: string): void {
  if (rest.length > 0) usage(`${label} 不接受额外参数\n${USAGE}`);
}

async function loadCode(rest: string[]): Promise<string> {
  const [first, ...tail] = rest;
  if (first === "-c") {
    if (tail.length === 0) usage(`python -c 需要代码字符串\n${USAGE}`);
    noExtra(tail.slice(1), "python -c");
    return tail[0]!;
  }
  if (first === "-") {
    noExtra(tail, "python -");
    return await readStdin();
  }
  if (!first) usage(USAGE);
  if (first.startsWith("-")) usage(`未知选项：${first}\n${USAGE}`);
  noExtra(tail, "python");
  return await readScript(first);
}

function signalExitCode(signal: NodeJS.Signals): number {
  return signal === "SIGTERM" ? 143 : 130;
}

function toCliError(error: unknown): CliError {
  const message = errorMessage(error);
  const spawnFailure = /无法启动|ENOENT/.test(message);
  return new CliError(
    spawnFailure ? "PYTHON_MISSING" : "UNEXPECTED",
    spawnFailure ? EXIT.MISSING : EXIT.FAIL,
    message,
  );
}

function writeHumanOutput(output: PythonRunResult): void {
  if (output.stdout) process.stdout.write(output.stdout);
  if (output.stderr) process.stderr.write(output.stderr);
}

function finishRun(
  output: PythonRunResult,
  mode: Reporter["mode"],
  aborted = false,
): CommandResult {
  if (mode === "human") {
    writeHumanOutput(output);
    return { data: { exit_code: output.exitCode }, human: "", exitCode: output.exitCode };
  }
  if (output.stderr) process.stderr.write(output.stderr);
  const data = { exit_code: output.exitCode, stdout: output.stdout, stderr: output.stderr };
  if (output.exitCode === 0) return { data, human: "", exitCode: 0 };
  const error = aborted
    ? { code: "PYTHON_ABORTED", message: "Python 执行已取消" }
    : { code: "PYTHON_FAILED", message: `Python 脚本退出码 ${output.exitCode}` };
  return { data, human: "", ok: false, error, exitCode: output.exitCode };
}

export const run: CommandFn = async ({ root, reporter, rest }) => {
  const parsed = parseWith(rest);
  const code = await loadCode(parsed.remaining);
  const executable = resolveExecutable();
  const cwd = process.cwd();
  let hostPromise: Promise<PythonHost | null> | undefined;
  let interrupted: NodeJS.Signals | null = null;
  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals): void => {
    if (interrupted) return;
    interrupted = signal;
    controller.abort();
  };
  const onSigint = (): void => stop("SIGINT");
  const onSigterm = (): void => stop("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    const result = await runPython({
      executable,
      cwd,
      code,
      timeoutMs: TIMEOUT_MS,
      signal: controller.signal,
      packages: packagesOption(root, parsed.requirements),
      call: async (method, params, signal) => {
        if (signal.aborted) throw new Error("调用已取消");
        if (!hostPromise) {
          hostPromise = import("../../python/host.js").then((mod) =>
            signal.aborted ? null : mod.createPythonHost({ root, cwd }),
          );
        }
        const host = await hostPromise;
        if (!host) throw new Error("调用已取消");
        return host.call(method, params, signal);
      },
    });
    return finishRun(result, reporter.mode);
  } catch (error) {
    if (!interrupted) throw toCliError(error);
    return finishRun(
      { exitCode: signalExitCode(interrupted), stdout: "", stderr: `已取消（${interrupted}）\n` },
      reporter.mode,
      true,
    );
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    const pending = hostPromise;
    if (pending) {
      const host = await pending.catch(() => null);
      await host?.close();
    }
  }
};
