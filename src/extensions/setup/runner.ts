/** 启动 setup 子进程、转发事件、处理超时与清理。 */

import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SetupHost, resolveSetupPaths, setupHostInfo } from "./host.js";
import {
  isWorkerToParentMessage,
  SETUP_PROTOCOL_VERSION,
  type SetupErrorInfo,
  type SetupInit,
  type SetupRpcReply,
  type WorkerToParentMessage,
} from "./protocol.js";
import type { SetupAction, SetupPluginInfo } from "./types.js";

/** 默认 10 分钟；插件安装/下载通常远小于这个值。 */
const DEFAULT_TIMEOUT_MS = 600_000;
const STDERR_TAIL_BYTES = 8_000;

export interface RunPluginSetupOptions {
  root: string;
  /** 插件入口；相对路径按 pluginDir 解析，必须位于 pluginDir 内。 */
  entry: string;
  action: SetupAction;
  plugin: SetupPluginInfo;
  backends?: string[];
  /** 默认 600000ms；0 表示不限时。 */
  timeoutMs?: number;
  /** 覆盖 worker 路径（测试或定制发行版使用）。 */
  workerPath?: string;
  /** 测试注入点；默认 child_process.fork。 */
  fork?: typeof fork;
  /** manifest 的 config_schema；提供后所有 config 写入都会先校验。 */
  configSchema?: unknown;
  /** 插件 log 与宿主内部日志。 */
  onLog?: (message: string) => void;
  onProgress?: (phase: string, detail?: string) => void;
}

export interface RunPluginSetupResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isInside(child: string, parent: string): boolean {
  const normalize = (value: string): string =>
    process.platform === "win32" ? value.toLowerCase() : value;
  const rel = path.relative(normalize(parent), normalize(child));
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function appendTail(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length <= STDERR_TAIL_BYTES ? next : next.slice(next.length - STDERR_TAIL_BYTES);
}

function forwardLines(
  stream: NodeJS.ReadableStream | null,
  prefix: string,
  onLine: (line: string) => void,
  onText: (text: string) => void,
): void {
  if (!stream) return;
  let buffer = "";
  const emit = (line: string): void => {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (trimmed.length > 0) onLine(`${prefix}${trimmed}`);
  };

  stream.on("data", (chunk: Buffer | string) => {
    const text = chunk.toString();
    onText(text);
    buffer += text;
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      emit(line);
    }
  });
  stream.on("end", () => {
    if (buffer.length > 0) {
      const line = buffer;
      buffer = "";
      emit(line);
    }
  });
}

function resolveTimeoutMs(value: number | undefined): number {
  const timeoutMs = value ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) {
    throw new Error("runPluginSetup 的 timeoutMs 必须是非负整数");
  }
  return timeoutMs;
}

function validateBackends(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error("runPluginSetup 的 backends 必须是字符串数组");
  }
  if (value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new Error("runPluginSetup 的 backends 必须是非空字符串数组");
  }
  return [...value];
}

function resolveSetupEntry(entryOption: string, pluginDir: string): string {
  const entry = path.isAbsolute(entryOption)
    ? path.normalize(entryOption)
    : path.resolve(pluginDir, entryOption);
  if (!isInside(entry, pluginDir)) {
    throw new Error(`setup 入口必须位于插件目录内：${entry}（插件目录：${pluginDir}）`);
  }
  return entry;
}

type ResolvedWorker =
  | { ok: true; forkImpl: typeof fork; workerPath: string }
  | { ok: false; error: string };

function resolveWorker(options: RunPluginSetupOptions): ResolvedWorker {
  const forkImpl = options.fork ?? fork;
  const workerPath =
    options.workerPath ?? fileURLToPath(new URL("./worker.js", import.meta.url));
  if (!options.fork && !fs.existsSync(workerPath)) {
    return {
      ok: false,
      error: `找不到 setup worker：${workerPath}。请先执行 npm run build 生成 dist 后再运行 setup。`,
    };
  }
  return { ok: true, forkImpl, workerPath };
}

function createSetupHost(options: RunPluginSetupOptions, root: string): SetupHost {
  return new SetupHost({
    root,
    plugin: options.plugin,
    logger: options.onLog,
    ...(options.configSchema !== undefined ? { configSchema: options.configSchema } : {}),
  });
}

function buildSetupInit(
  options: RunPluginSetupOptions,
  entry: string,
  backends: string[],
  host: SetupHost,
): SetupInit {
  return {
    protocolVersion: SETUP_PROTOCOL_VERSION,
    entry,
    action: options.action,
    backends,
    plugin: { ...options.plugin },
    host: setupHostInfo(),
    paths: host.initPaths(),
  };
}

type ForkedWorker = { ok: true; child: ChildProcess } | { ok: false; error: string };

function forkWorkerProcess(
  forkImpl: typeof fork,
  workerPath: string,
  cwd: string,
): ForkedWorker {
  try {
    const child = forkImpl(workerPath, [], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      serialization: "advanced",
    });
    return { ok: true, child };
  } catch (error) {
    return {
      ok: false,
      error: `无法启动 setup 子进程（${workerPath}）：${messageOf(error)}`,
    };
  }
}

function formatWorkerFailure(error: SetupErrorInfo): string {
  const stack = error.stack ? `\n${error.stack}` : "";
  return `${error.message}${stack}`;
}

function replyError(error: unknown): SetupErrorInfo {
  if (!(error instanceof Error) || !error.stack) {
    return { message: messageOf(error) };
  }
  return {
    message: messageOf(error),
    stack: error.stack.split("\n").slice(0, 12).join("\n"),
  };
}

function finishFromDone(
  message: Extract<WorkerToParentMessage, { type: "done" }>,
  finish: (result: RunPluginSetupResult, kill: boolean) => void,
): void {
  if (message.error) {
    finish({ ok: false, error: formatWorkerFailure(message.error) }, true);
    return;
  }
  finish({ ok: true, result: message.result }, true);
}

function dispatchCall(
  message: Extract<WorkerToParentMessage, { type: "call" }>,
  host: SetupHost,
  sendReply: (reply: SetupRpcReply) => void,
): void {
  void host.dispatch(message.method, message.args).then(
    (result) => {
      sendReply({ type: "reply", id: message.id, ok: true, result });
    },
    (error: unknown) => {
      sendReply({
        type: "reply",
        id: message.id,
        ok: false,
        error: replyError(error),
      });
    },
  );
}

function logUnknownWorkerMessage(options: RunPluginSetupOptions): void {
  options.onLog?.("[setup] 忽略无法识别的子进程消息");
}

function forwardWorkerLog(options: RunPluginSetupOptions, message: string): void {
  options.onLog?.(message);
}

function forwardWorkerProgress(
  options: RunPluginSetupOptions,
  phase: string,
  detail?: string,
): void {
  options.onProgress?.(phase, detail);
}

function dispatchWorkerMessage(
  raw: unknown,
  options: RunPluginSetupOptions,
  host: SetupHost,
  finish: (result: RunPluginSetupResult, kill: boolean) => void,
  sendReply: (reply: SetupRpcReply) => void,
): void {
  if (!isWorkerToParentMessage(raw)) {
    logUnknownWorkerMessage(options);
    return;
  }

  switch (raw.type) {
    case "log":
      forwardWorkerLog(options, raw.message);
      return;
    case "progress":
      forwardWorkerProgress(options, raw.phase, raw.detail);
      return;
    case "done":
      finishFromDone(raw, finish);
      return;
    case "call":
      dispatchCall(raw, host, sendReply);
      return;
  }
}

function initSendError(error: unknown): RunPluginSetupResult {
  return {
    ok: false,
    error: `无法向 setup 子进程发送 init：${messageOf(error)}`,
  };
}

class WorkerRun {
  private settled = false;
  private stderrTail = "";
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly child: ChildProcess,
    private readonly host: SetupHost,
    private readonly options: RunPluginSetupOptions,
    private readonly resolve: (result: RunPluginSetupResult) => void,
  ) {}

  private readonly onProcessExit = (): void => {
    this.host.dispose();
    this.killChild();
  };

  private readonly onSigint = (): void => {
    this.handleSignal("SIGINT");
  };

  private readonly onSigterm = (): void => {
    this.handleSignal("SIGTERM");
  };

  private readonly killChild = (): void => {
    if (this.child.killed) return;
    try {
      // setup 已经结束（done / 超时 / 父进程退出），直接强杀，避免残留孤儿进程。
      this.child.kill("SIGKILL");
    } catch {
      // 进程可能已经退出
    }
  };

  private readonly finish = (result: RunPluginSetupResult, kill: boolean): void => {
    if (this.settled) return;
    this.settled = true;
    if (this.timer) clearTimeout(this.timer);
    this.unregister();
    this.child.removeAllListeners("message");
    this.child.removeAllListeners("exit");
    // 保留 error 监听：子进程退出阶段仍可能 emit error，移除会导致未捕获异常。
    this.host.dispose();
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
    if (kill) this.killChild();
    this.resolve(result);
  };

  private readonly sendReply = (reply: SetupRpcReply): void => {
    try {
      this.child.send(reply);
    } catch {
      // 子进程已退出；done/exit 逻辑会给出最终错误
    }
  };

  private readonly onChildError = (error: Error): void => {
    this.finish(
      {
        ok: false,
        error: `setup 子进程启动/运行失败：${messageOf(error)}`,
      },
      true,
    );
  };

  private readonly onChildExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void => {
    if (this.settled) return;
    const detail = this.stderrTail.trim();
    this.finish(
      {
        ok: false,
        error: `setup 子进程在返回结果前退出（code=${String(code)}, signal=${String(signal)}）${
          detail ? `\n${detail}` : ""
        }`,
      },
      false,
    );
  };

  private handleSignal(signal: NodeJS.Signals): void {
    this.host.dispose();
    this.killChild();
    this.unregister();
    process.kill(process.pid, signal);
  }

  private registerProcessHooks(): void {
    process.once("exit", this.onProcessExit);
    process.once("SIGINT", this.onSigint);
    process.once("SIGTERM", this.onSigterm);
  }

  private unregister(): void {
    process.removeListener("exit", this.onProcessExit);
    process.removeListener("SIGINT", this.onSigint);
    process.removeListener("SIGTERM", this.onSigterm);
  }

  private forwardStreams(): void {
    const onText = (text: string): void => {
      this.stderrTail = appendTail(this.stderrTail, text);
    };
    forwardLines(
      this.child.stdout,
      "[setup stdout] ",
      (line) => this.options.onLog?.(line),
      onText,
    );
    forwardLines(
      this.child.stderr,
      "[setup stderr] ",
      (line) => this.options.onLog?.(line),
      onText,
    );
  }

  private armTimeout(timeoutMs: number): void {
    if (timeoutMs <= 0) return;
    this.timer = setTimeout(() => {
      if (this.settled) return;
      this.finish(
        {
          ok: false,
          error: `插件 ${this.options.plugin.id} 的 setup 在 ${timeoutMs}ms 内未完成（action=${this.options.action}）`,
        },
        true,
      );
    }, timeoutMs);
  }

  private sendInit(init: SetupInit): void {
    const onError = (error: unknown): void => {
      if (!error) return;
      this.finish(initSendError(error), true);
    };
    try {
      this.child.send({ type: "init", init }, onError);
    } catch (error) {
      this.finish(initSendError(error), true);
    }
  }

  start(init: SetupInit, timeoutMs: number): void {
    this.registerProcessHooks();
    this.child.on("message", (raw: unknown) => {
      dispatchWorkerMessage(
        raw,
        this.options,
        this.host,
        this.finish,
        this.sendReply,
      );
    });
    this.forwardStreams();
    this.child.once("error", this.onChildError);
    this.child.once("exit", this.onChildExit);
    this.armTimeout(timeoutMs);
    this.sendInit(init);
  }
}

/**
 * 在独立子进程里执行插件 setup。
 *
 * 子进程只做崩溃隔离/超时/日志转发，**不是安全沙箱**。
 */
export async function runPluginSetup(
  options: RunPluginSetupOptions,
): Promise<RunPluginSetupResult> {
  const paths = resolveSetupPaths(options.root, options.plugin.id);
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const backends = validateBackends(options.backends);
  const entry = resolveSetupEntry(options.entry, paths.pluginDir);
  const worker = resolveWorker(options);
  if (!worker.ok) return { ok: false, error: worker.error };

  const host = createSetupHost(options, paths.root);
  const init = buildSetupInit(options, entry, backends, host);
  const forked = forkWorkerProcess(worker.forkImpl, worker.workerPath, paths.root);
  if (!forked.ok) return { ok: false, error: forked.error };

  return await new Promise<RunPluginSetupResult>((resolve) => {
    const run = new WorkerRun(forked.child, host, options, resolve);
    run.start(init, timeoutMs);
  });
}
