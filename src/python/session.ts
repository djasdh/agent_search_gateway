/** 可复用 Python 执行会话：共享延迟宿主，每次执行启动独立隔离子进程。 */

import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { CliError, EXIT } from "../cli/errors.js";
import type { PythonHost } from "./host.js";
import {
  runPython,
  type PythonCall,
  type PythonPackages,
  type PythonRunResult,
} from "./runner.js";

export const TIMEOUT_MS = 5 * 60 * 1000;

export const REQUIREMENT_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:==[A-Za-z0-9](?:[A-Za-z0-9._+!-]*[A-Za-z0-9])?)?$/;

export interface PythonSessionRunOptions {
  code: string;
  packages?: string[];
  timeout_ms?: number;
}

export interface PythonSession {
  run(options: PythonSessionRunOptions, signal: AbortSignal): Promise<PythonRunResult>;
  close(): Promise<void>;
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function resolveExecutable(cwd: string): string {
  const configured = process.env.ASG_PYTHON?.trim();
  if (configured) {
    if (isAbsolute(configured) || !hasPathSeparator(configured)) return configured;
    return resolve(cwd, configured);
  }
  const relative =
    process.platform === "win32"
      ? "interpreter/python.exe"
      : "interpreter/bin/python3";
  const bundled = fileURLToPath(new URL(`../../runtime/python/${relative}`, import.meta.url));
  if (!existsSync(bundled)) {
    throw new CliError(
      "PYTHON_MISSING",
      EXIT.MISSING,
      `未找到随包 Python 解释器：${bundled}（可通过 ASG_PYTHON 指定）`,
    );
  }
  return bundled;
}

function packagesOption(root: string, requirements?: string[]): PythonPackages | undefined {
  if (!requirements || requirements.length === 0) return undefined;
  const wheelhouse = process.env.ASG_PYTHON_WHEELHOUSE?.trim();
  return wheelhouse
    ? { requirements, root, wheelhouse }
    : { requirements, root };
}

export function createPythonSession(
  root: string,
  cwd: string,
  createBridge?: (cwd: string) => PythonCall,
): PythonSession {
  const sessionCwd = resolve(cwd);
  const sessionRoot = resolve(sessionCwd, root);
  let closed = false;
  let hostPromise: Promise<PythonHost | null> | undefined;
  let closePromise: Promise<void> | undefined;
  const closing = new AbortController();
  const active = new Set<Promise<unknown>>();

  const getHost = (): Promise<PythonHost | null> => {
    if (closed) return Promise.resolve(null);
    if (!hostPromise) {
      hostPromise = import("./host.js")
        .then((mod) => {
          if (closed) return null;
          return mod.createPythonHost({ root: sessionRoot, cwd: sessionCwd });
        })
        .catch((error: unknown) => {
          hostPromise = undefined;
          throw error;
        });
    }
    return hostPromise;
  };

  const call: PythonCall = async (method, params, signal) => {
    if (signal.aborted || closed) throw new Error("调用已取消");
    const host = await getHost();
    if (!host || signal.aborted || closed) throw new Error("调用已取消");
    return host.call(method, params, signal);
  };

  const runIn = (
    runCwd: string,
    bridge: PythonCall,
    options: PythonSessionRunOptions,
    signal: AbortSignal,
  ): Promise<PythonRunResult> => {
    return runPython({
      executable: resolveExecutable(sessionCwd),
      cwd: runCwd,
      code: options.code,
      timeoutMs: options.timeout_ms ?? TIMEOUT_MS,
      signal: AbortSignal.any([signal, closing.signal]),
      packages: packagesOption(sessionRoot, options.packages),
      call: bridge,
    });
  };

  const execute = async (
    options: PythonSessionRunOptions,
    signal: AbortSignal,
  ): Promise<PythonRunResult> => {
    if (!createBridge) return runIn(sessionCwd, call, options, signal);
    const workspace = await mkdtemp(join(tmpdir(), "asg-python-"));
    try {
      return await runIn(workspace, createBridge(workspace), options, signal);
    } finally {
      await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
    }
  };

  const run = async (
    options: PythonSessionRunOptions,
    signal: AbortSignal,
  ): Promise<PythonRunResult> => {
    if (closed) throw new Error("Python 会话已关闭");
    const task = execute(options, signal);
    active.add(task);
    try {
      return await task;
    } finally {
      active.delete(task);
    }
  };

  const shutdown = async (): Promise<void> => {
    const pending = hostPromise;
    await Promise.allSettled([...active]);
    const host = await pending?.catch(() => null);
    await host?.close();
  };

  return {
    run,
    close() {
      if (!closePromise) {
        closed = true;
        closing.abort();
        closePromise = shutdown();
      }
      return closePromise;
    },
  };
}
