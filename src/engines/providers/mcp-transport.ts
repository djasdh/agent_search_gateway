/**
 * 单次 MCP 调用会话：每次搜索创建独立 Client + Transport，统一期限/取消/关闭回收。
 * 传输边界只暴露脱敏后的自定义错误；HTTP 禁止跟随重定向并限制响应读取大小。
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpConnectionSettings } from "../../settings/index.js";
import { startDeadline, type DeadlineHandle } from "../../utils/timeout.js";
import { parseRetryAfter } from "../native/shared.js";

export type McpToolResult = Awaited<ReturnType<Client["callTool"]>>;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const OVERSIZE_MARKER = "MCP_RESPONSE_TOO_LARGE";
const SDK_BUFFER_OVERSIZE_MARKER = "ReadBuffer exceeded maximum size";

export class McpHttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | undefined,
  ) {
    super(`MCP HTTP status ${status}`);
    this.name = "McpHttpStatusError";
  }
}

export class McpRedirectError extends Error {
  constructor(readonly status: number) {
    super(`MCP redirect blocked (${status})`);
    this.name = "McpRedirectError";
  }
}

export class McpResponseTooLargeError extends Error {
  constructor() {
    super(OVERSIZE_MARKER);
    this.name = "McpResponseTooLargeError";
  }
}

export class McpUnsupportedError extends Error {
  constructor() {
    super("MCP tool capability unsupported");
    this.name = "McpUnsupportedError";
  }
}

interface OperationState {
  signal: AbortSignal;
  fatalError: () => unknown;
  fail: (error: unknown) => void;
  dispose: () => void;
}

export interface McpInvocationRequest {
  settings: McpConnectionSettings;
  args: Record<string, unknown>;
  signal: AbortSignal;
  timeoutMs: number;
}

export type McpInvocation =
  | { ok: true; result: McpToolResult; latencyMs: number }
  | {
      ok: false;
      error: unknown;
      canceled: boolean;
      timedOut: boolean;
      latencyMs: number;
    };

/** 传输层只复制 loader 已解析的凭据值，不再次读取或解释 process.env。 */
function copyResolvedRecord(
  record: Record<string, string> | undefined,
): Record<string, string> {
  return { ...(record ?? {}) };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // 丢弃响应体时的关闭错误不覆盖主错误。
  }
}

async function failResponse(response: Response, error: Error): Promise<never> {
  await discardBody(response);
  throw error;
}

function declaredLengthTooLarge(response: Response): boolean {
  const raw = response.headers.get("content-length");
  if (raw === null || raw.trim().length === 0) return false;
  const declared = Number(raw);
  return Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES;
}

function transformChunk(
  state: { total: number },
  chunk: Uint8Array,
  controller: TransformStreamDefaultController<Uint8Array>,
): void {
  state.total += chunk.byteLength;
  if (state.total > MAX_RESPONSE_BYTES) {
    controller.error(new McpResponseTooLargeError());
    return;
  }
  controller.enqueue(chunk);
}

function limitResponseBody(response: Response): Response {
  if (declaredLengthTooLarge(response)) {
    void discardBody(response);
    throw new McpResponseTooLargeError();
  }
  if (!response.body) return response;
  const state = { total: 0 };
  const limited = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => transformChunk(state, chunk, controller),
    }),
  );
  return new Response(limited, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

async function inspectResponse(
  response: Response,
  method: string | undefined,
): Promise<Response> {
  if (isRedirectStatus(response.status)) {
    return failResponse(response, new McpRedirectError(response.status));
  }
  if (method === "GET" && response.status === 405) return response;
  if (!response.ok) {
    const error = new McpHttpStatusError(
      response.status,
      parseRetryAfter(response.headers),
    );
    return failResponse(response, error);
  }
  return limitResponseBody(response);
}

function guardedFetch(
  operation: OperationState,
): (url: string | URL, init?: RequestInit) => Promise<Response> {
  return async (url, init) => {
    const signals = init?.signal
      ? [init.signal, operation.signal]
      : [operation.signal];
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.any(signals),
    });
    return inspectResponse(response, init?.method);
  };
}

function createOperation(deadlineSignal: AbortSignal): OperationState {
  const controller = new AbortController();
  let fatal: unknown;
  const onDeadlineAbort = (): void => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (deadlineSignal.aborted) {
    onDeadlineAbort();
  } else {
    deadlineSignal.addEventListener("abort", onDeadlineAbort, { once: true });
  }
  return {
    signal: controller.signal,
    fatalError: () => fatal,
    fail: (error) => {
      if (fatal !== undefined) return;
      fatal = error;
      if (!controller.signal.aborted) controller.abort();
    },
    dispose: () => deadlineSignal.removeEventListener("abort", onDeadlineAbort),
  };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

function fatalAuxError(error: unknown): unknown {
  if (error instanceof McpResponseTooLargeError) return error;
  if (error instanceof SyntaxError) return error;
  if (error instanceof Error && error.name === "ZodError") return error;
  const message = errorMessageOf(error);
  if (message.includes(OVERSIZE_MARKER) || message.includes(SDK_BUFFER_OVERSIZE_MARKER)) {
    return new McpResponseTooLargeError();
  }
  return undefined;
}

function attachClientErrorHandler(client: Client, operation: OperationState): void {
  client.onerror = (error) => {
    const fatal = fatalAuxError(error);
    if (fatal !== undefined) operation.fail(fatal);
  };
}

function createHttpTransport(
  settings: McpConnectionSettings,
  operation: OperationState,
): StreamableHTTPClientTransport {
  if (settings.transport.type !== "http") throw new Error("MCP transport mismatch");
  const options: StreamableHTTPClientTransportOptions = {
    fetch: guardedFetch(operation),
    requestInit: {
      headers: copyResolvedRecord(settings.transport.headers),
    },
    reconnectionOptions: {
      initialReconnectionDelay: 100,
      maxReconnectionDelay: 100,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  };
  return new StreamableHTTPClientTransport(new URL(settings.transport.url), options);
}

function createStdioTransport(settings: McpConnectionSettings): StdioClientTransport {
  if (settings.transport.type !== "stdio") throw new Error("MCP transport mismatch");
  return new StdioClientTransport({
    command: settings.transport.command,
    args: [...(settings.transport.args ?? [])],
    // 只传 loader 已解析的显式配置副本；SDK 仅叠加安全默认可继承变量，不继承宿主密钥。
    env: copyResolvedRecord(settings.transport.env),
    stderr: "ignore",
    maxBufferSize: MAX_RESPONSE_BYTES,
  });
}

function createTransport(
  settings: McpConnectionSettings,
  operation: OperationState,
): StreamableHTTPClientTransport | StdioClientTransport {
  if (settings.transport.type === "http") return createHttpTransport(settings, operation);
  return createStdioTransport(settings);
}

function createMcpClient(operation: OperationState): Client {
  const client = new Client(
    { name: "agent-search-gateway", version: "1.0.0" },
    { capabilities: {} },
  );
  attachClientErrorHandler(client, operation);
  return client;
}

function ensureToolSupport(client: Client): void {
  const capabilities = client.getServerCapabilities();
  if (!capabilities?.tools) throw new McpUnsupportedError();
}

async function closeClient(
  client: Client,
  transport: StreamableHTTPClientTransport | StdioClientTransport,
): Promise<void> {
  try {
    await client.close();
  } catch {
    // 关闭清理失败不能覆盖主结果或主错误。
  }
  try {
    await transport.close();
  } catch {
    // 连接初始化失败时 SDK 可能已并发关闭；再次等待同一关闭 Promise。
  }
}

function trackTransportClose(
  transport: StreamableHTTPClientTransport | StdioClientTransport,
): void {
  const original = transport.close.bind(transport);
  let pending: Promise<void> | undefined;
  transport.close = () => {
    pending ??= original();
    return pending;
  };
}

function requestOptions(
  deadline: DeadlineHandle,
  signal: AbortSignal,
): { signal: AbortSignal; timeout: number } {
  return {
    signal,
    timeout: Math.max(1, Math.ceil(deadline.remainingMs())),
  };
}

async function executeSession(
  settings: McpConnectionSettings,
  args: Record<string, unknown>,
  deadline: DeadlineHandle,
  operation: OperationState,
): Promise<McpToolResult> {
  const client = createMcpClient(operation);
  const transport = createTransport(settings, operation);
  trackTransportClose(transport);
  try {
    await client.connect(transport, requestOptions(deadline, operation.signal));
    ensureToolSupport(client);
    return await client.callTool(
      { name: settings.tool, arguments: args },
      undefined,
      requestOptions(deadline, operation.signal),
    );
  } finally {
    await closeClient(client, transport);
  }
}

interface InvocationFailure {
  error: unknown;
  canceled: boolean;
  timedOut: boolean;
}

function classifyInvocationFailure(
  error: unknown,
  deadline: DeadlineHandle,
  operation: OperationState,
): InvocationFailure {
  const chosen = operation.fatalError() ?? error;
  if (deadline.canceled()) return { error: chosen, canceled: true, timedOut: false };
  if (deadline.timedOut()) return { error: chosen, canceled: false, timedOut: true };
  return { error: chosen, canceled: false, timedOut: false };
}

function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

/** 执行一次独立 MCP 工具调用；结束（含失败/取消）前完成 transport/client 关闭。 */
export async function invokeMcpTool(
  request: McpInvocationRequest,
): Promise<McpInvocation> {
  const started = performance.now();
  const deadline = startDeadline(request.timeoutMs, request.signal);
  const operation = createOperation(deadline.signal);
  let failure: InvocationFailure | undefined;
  let result: McpToolResult | undefined;
  try {
    if (deadline.signal.aborted) {
      failure = { error: new Error("aborted"), canceled: deadline.canceled(), timedOut: deadline.timedOut() };
    } else {
      result = await executeSession(request.settings, request.args, deadline, operation);
    }
  } catch (error) {
    failure = classifyInvocationFailure(error, deadline, operation);
  } finally {
    deadline.dispose();
    operation.dispose();
  }
  const latencyMs = elapsedMs(started);
  if (failure) return { ok: false, ...failure, latencyMs };
  if (!result) return { ok: false, error: new Error("MCP call missing result"), canceled: false, timedOut: false, latencyMs };
  return { ok: true, result, latencyMs };
}
