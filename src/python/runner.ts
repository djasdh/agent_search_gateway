/** 启动真实 CPython 子进程，经隔离标准流完成双向原子调用。 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  extractSafeErrorMetadata,
  type SafeErrorMetadata,
} from "../utils/error-diagnostics.js";

const DEFAULT_TIMEOUT_MS = 30_000;
/** Node.js setTimeout 支持的最大延迟（2^31-1 毫秒）；超过会溢出为 1ms。 */
export const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_CONTROL_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_ERROR_CHARS = 8_000;
const SAFE_ENV = new Set([
  "path", "pathext", "systemroot", "systemdrive", "windir", "comspec", "os",
  "number_of_processors", "processor_architecture", "programdata", "programfiles",
  "programfiles(x86)", "commonprogramfiles", "home", "homepath", "homedrive",
  "userprofile", "username", "user", "logname", "appdata", "localappdata",
  "tmpdir", "tmp", "temp", "lang", "lc_all", "lc_ctype", "tz", "virtual_env",
  "conda_prefix", "ld_library_path",
]);

export type PythonCall = (
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

export interface PythonPackages {
  requirements: string[];
  root: string;
  wheelhouse?: string;
}

export interface PythonRunOptions {
  executable: string;
  cwd: string;
  code: string;
  timeoutMs: number;
  signal?: AbortSignal;
  packages?: PythonPackages;
  call: PythonCall;
}

export interface PythonRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated?: boolean;
  total_chars?: number;
  returned_chars?: number;
  stdout_truncated?: boolean;
  stdout_total_chars?: number;
  stdout_returned_chars?: number;
  stderr_truncated?: boolean;
  stderr_total_chars?: number;
  stderr_returned_chars?: number;
}

type CallFields = { id: number; method: string; params: Record<string, unknown> };
type ChildMessage =
  | { type: "ready" }
  | { type: "out"; data: string }
  | { type: "out_end"; stream: "stdout"; totalBytes: number; totalChars: number }
  | ({ type: "call" } & CallFields);

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && SAFE_ENV.has(key.toLowerCase())) env[key] = value;
  }
  return env;
}

function runError(message: string, name: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function errorText(value: unknown): string {
  const text = value instanceof Error ? value.message || value.name : String(value);
  return text.length > MAX_ERROR_CHARS ? text.slice(0, MAX_ERROR_CHARS) : text;
}

function failureDetail(stderr: string): string {
  const text = stderr.trim();
  if (!text) return "";
  return `：${text.length > MAX_ERROR_CHARS ? `…${text.slice(-MAX_ERROR_CHARS)}` : text}`;
}

function errorCode(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function bootstrapPath(): string {
  const file = fileURLToPath(new URL("../../runtime/python/bootstrap.py", import.meta.url));
  if (!existsSync(file)) throw new Error(`找不到 Python 引导脚本：${file}`);
  return file;
}

function timeoutOf(timeoutMs: number | undefined): number {
  const value = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs 必须是 0-${MAX_TIMEOUT_MS} 的整数`);
  }
  return value;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function utf8LeadLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead < 0xc2) return 0;
  if (lead <= 0xdf) return 2;
  if (lead <= 0xef) return 3;
  if (lead <= 0xf4) return 4;
  return 0;
}

function completeUtf8Length(bytes: Buffer): number {
  let start = bytes.length - 1;
  let continuation = 0;
  while (start >= 0 && continuation < 3 && (bytes[start]! & 0xc0) === 0x80) {
    start -= 1;
    continuation += 1;
  }
  if (start < 0) return bytes.length;
  const expected = utf8LeadLength(bytes[start]!);
  if (expected === 0) return bytes.length;
  return bytes.length - start < expected ? start : bytes.length;
}

interface OutputSummary {
  text: string;
  totalChars: number;
  returnedChars: number;
  truncated: boolean;
}

class OutputBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private receivedBytes = 0;
  private receivedChars = 0;
  private readonly decoder = new StringDecoder("utf8");
  private reportedTotalBytes: number | undefined;
  private reportedTotalChars: number | undefined;
  private summary: OutputSummary | undefined;

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.receivedBytes += chunk.length;
    this.receivedChars += countCodePoints(this.decoder.write(chunk));
    const remaining = MAX_OUTPUT_BYTES - this.size;
    if (remaining <= 0) return;
    const part = chunk.subarray(0, Math.min(chunk.length, remaining));
    this.chunks.push(part);
    this.size += part.length;
  }

  setReportedTotals(totalBytes: number, totalChars: number): void {
    this.reportedTotalBytes = totalBytes;
    this.reportedTotalChars = totalChars;
  }

  finish(): OutputSummary {
    if (this.summary) return this.summary;
    this.receivedChars += countCodePoints(this.decoder.end());
    const bytes = Buffer.concat(this.chunks);
    const text = bytes.subarray(0, completeUtf8Length(bytes)).toString("utf8");
    const totalChars = this.reportedTotalChars ?? this.receivedChars;
    const returnedChars = countCodePoints(text);
    const summary: OutputSummary = {
      text,
      totalChars,
      returnedChars,
      truncated:
        (this.reportedTotalBytes ?? this.receivedBytes) > this.size
        || totalChars > returnedChars,
    };
    this.summary = summary;
    return summary;
  }
}

class LineBuffer {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): string[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const lines: string[] = [];
    let newline = this.buffer.indexOf(0x0a);
    while (newline >= 0) {
      const raw = this.buffer.subarray(0, newline);
      if (raw.length > MAX_CONTROL_BYTES) throw new Error("Python 控制消息超过大小上限");
      lines.push(raw.toString("utf8"));
      this.buffer = this.buffer.subarray(newline + 1);
      newline = this.buffer.indexOf(0x0a);
    }
    if (this.buffer.length > MAX_CONTROL_BYTES) throw new Error("Python 控制消息超过大小上限");
    return lines;
  }
}

function encodeLine(message: object): string {
  const line = `${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_CONTROL_BYTES) {
    throw new Error("控制消息超过大小上限");
  }
  return line;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCall(raw: Record<string, unknown>): raw is Record<string, unknown> & CallFields {
  return typeof raw.id === "number" && Number.isSafeInteger(raw.id)
    && typeof raw.method === "string" && raw.method.length > 0
    && isRecord(raw.params);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseOutEnd(raw: Record<string, unknown>): ChildMessage | undefined {
  if (raw.type !== "out_end" || raw.stream !== "stdout") return undefined;
  if (!isNonNegativeSafeInteger(raw.total_bytes) || !isNonNegativeSafeInteger(raw.total_chars)) {
    return undefined;
  }
  return {
    type: "out_end",
    stream: "stdout",
    totalBytes: raw.total_bytes,
    totalChars: raw.total_chars,
  };
}

function parseRecord(line: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new Error("Python 控制消息不是合法 JSON");
  }
  if (!isRecord(raw)) throw new Error("Python 控制消息必须是 JSON 对象");
  return raw;
}

function parseMessage(line: string): ChildMessage {
  const raw = parseRecord(line);
  if (raw.type === "ready") {
    return { type: "ready" };
  }
  if (raw.type === "out" && typeof raw.data === "string") {
    return { type: "out", data: raw.data };
  }
  const outEnd = parseOutEnd(raw);
  if (outEnd) return outEnd;
  if (raw.type === "call" && isCall(raw)) {
    return { type: "call", id: raw.id, method: raw.method, params: raw.params };
  }
  throw new Error("Python 控制消息格式非法");
}

function failureText(value: unknown, metadata: SafeErrorMetadata): string {
  const text = errorText(value);
  if (text.includes("重试")) return text;
  const parts: string[] = [];
  if (metadata.retryable === true) parts.push("可重试");
  else if (metadata.retryable === false) parts.push("不可重试");
  if (metadata.retryable !== false && metadata.retryAfterMs !== undefined) {
    parts.push(`建议等待 ${metadata.retryAfterMs} 毫秒后重试`);
  }
  return parts.length > 0 ? `${text}；${parts.join("；")}` : text;
}

function composeReply(id: number, ok: boolean, value: unknown): object {
  if (!ok) {
    const metadata = extractSafeErrorMetadata(value);
    const error = failureText(value, metadata);
    const code = errorCode(value);
    return {
      type: "reply",
      id,
      ok: false,
      error,
      ...(code ? { code } : {}),
      ...metadata,
    };
  }
  return { type: "reply", id, ok: true, result: value === undefined ? null : value };
}

class PythonProcessRun {
  private child!: ChildProcessWithoutNullStreams;
  private settled = false;
  private started = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly stdout = new OutputBuffer();
  private readonly stderr = new OutputBuffer();
  private readonly lines = new LineBuffer();
  private readonly calls = new Map<number, AbortController>();

  constructor(
    private readonly options: PythonRunOptions,
    private readonly timeoutMs: number,
    private readonly script: string,
    private readonly resolve: (result: PythonRunResult) => void,
    private readonly reject: (error: Error) => void,
  ) {}

  start(): void {
    try {
      this.child = spawn(this.options.executable, [this.script], {
        cwd: this.options.cwd,
        env: childEnv(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this.reject(new Error(`无法启动 Python 子进程：${errorText(error)}`));
      return;
    }
    this.options.signal?.addEventListener("abort", this.onAbort, { once: true });
    this.child.once("error", this.onFailure);
    this.child.once("close", this.onClose);
    this.child.stdout.on("data", this.onStdout);
    this.child.stdout.on("error", this.onFailure);
    this.child.stderr.on("data", this.onStderr);
    this.child.stderr.on("error", this.onFailure);
    this.child.stdin.on("error", () => {});
    if (this.timeoutMs > 0) {
      const delay = Math.max(1, Math.ceil(this.timeoutMs));
      this.timer = setTimeout(() => {
        this.fail(runError(`Python 执行超时（${this.timeoutMs}ms）`, "TimeoutError"));
      }, delay);
    }
    try {
      this.child.stdin.write(
        encodeLine({ type: "init", code: this.options.code, packages: this.options.packages }),
      );
    } catch (error) {
      this.fail(new Error(`无法向 Python 发送初始化代码：${errorText(error)}`));
    }
  }

  private readonly onAbort = (): void => {
    this.fail(runError("Python 执行已取消", "AbortError"));
  };

  private readonly onFailure = (error: Error): void => {
    const prefix = this.started ? "Python 子进程错误" : "无法启动 Python 子进程";
    this.fail(new Error(`${prefix}：${errorText(error)}`));
  };

  private readonly onStdout = (chunk: Buffer): void => {
    if (this.settled) return;
    try {
      for (const line of this.lines.push(chunk)) this.handleLine(line);
    } catch (error) {
      this.fail(new Error(`Python 控制协议错误：${errorText(error)}`));
    }
  };

  private readonly onStderr = (chunk: Buffer): void => {
    this.stderr.push(chunk);
  };

  private handleLine(line: string): void {
    if (line.length === 0) return;
    const message = parseMessage(line);
    if (message.type === "ready") {
      this.started = true;
      return;
    }
    if (message.type === "out") {
      this.stdout.push(Buffer.from(message.data, "base64"));
      return;
    }
    if (message.type === "out_end") {
      this.stdout.setReportedTotals(message.totalBytes, message.totalChars);
      return;
    }
    const controller = new AbortController();
    this.calls.set(message.id, controller);
    void this.invoke(message, controller);
  }

  private async invoke(
    message: Extract<ChildMessage, { type: "call" }>,
    controller: AbortController,
  ): Promise<void> {
    try {
      const value = await this.options.call(message.method, message.params, controller.signal);
      this.reply(message.id, true, value);
    } catch (error) {
      this.reply(message.id, false, error);
    } finally {
      this.calls.delete(message.id);
    }
  }

  private reply(id: number, ok: boolean, value: unknown): void {
    if (this.settled || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(this.encodeReply(id, ok, value));
    } catch (error) {
      this.fail(new Error(`无法发送控制消息：${errorText(error)}`));
    }
  }

  private encodeReply(id: number, ok: boolean, value: unknown): string {
    try {
      return encodeLine(composeReply(id, ok, value));
    } catch (error) {
      return encodeLine({ type: "reply", id, ok: false, error: `响应无法序列化：${errorText(error)}` });
    }
  }

  private closeFailure(
    code: number | null,
    signal: NodeJS.Signals | null,
    stderr: string,
  ): Error | undefined {
    if (signal !== null) {
      return runError(
        `Python 子进程被信号终止（${signal}）${failureDetail(stderr)}`,
        "PythonSignalError",
      );
    }
    if (!this.started) {
      return runError(
        `Python 启动失败（退出码 ${code ?? "未知"}）${failureDetail(stderr)}`,
        "PythonStartupError",
      );
    }
    if (code === null) {
      return runError(`Python 子进程异常退出（无退出码）${failureDetail(stderr)}`, "PythonExitError");
    }
    return undefined;
  }

  private readonly onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (this.settled) return;
    this.settled = true;
    this.cleanup();
    const stdout = this.stdout.finish();
    const stderr = this.stderr.finish();
    const failure = this.closeFailure(code, signal, stderr.text);
    if (failure) {
      this.reject(failure);
      return;
    }
    const result: PythonRunResult = {
      exitCode: code as number,
      stdout: stdout.text,
      stderr: stderr.text,
    };
    if (stdout.truncated || stderr.truncated) {
      result.truncated = true;
      result.total_chars = stdout.totalChars + stderr.totalChars;
      result.returned_chars = stdout.returnedChars + stderr.returnedChars;
      result.stdout_truncated = stdout.truncated;
      result.stdout_total_chars = stdout.totalChars;
      result.stdout_returned_chars = stdout.returnedChars;
      result.stderr_truncated = stderr.truncated;
      result.stderr_total_chars = stderr.totalChars;
      result.stderr_returned_chars = stderr.returnedChars;
    }
    this.resolve(result);
  };

  private fail(error: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanup();
    try {
      this.child.kill("SIGKILL");
    } catch {
      // 进程可能已经退出。
    }
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.reject(error);
  }

  private cleanup(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.options.signal?.removeEventListener("abort", this.onAbort);
    for (const controller of this.calls.values()) controller.abort();
    this.calls.clear();
  }
}

/** 在指定工作目录运行一段 Python 代码，并按需转发原子函数调用。 */
export async function runPython(options: PythonRunOptions): Promise<PythonRunResult> {
  if (options.signal?.aborted) throw runError("Python 执行已取消", "AbortError");
  const timeoutMs = timeoutOf(options.timeoutMs);
  const script = bootstrapPath();
  return await new Promise<PythonRunResult>((resolve, reject) => {
    new PythonProcessRun(options, timeoutMs, script, resolve, reject).start();
  });
}
