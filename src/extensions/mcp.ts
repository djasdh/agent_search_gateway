/** 插件内部 MCP 调用服务：按 manifest 声明与管理员白名单调用已配置的单工具源。 */

import {
  classifyMcpError,
  resolveMcpTimeoutMs,
  type McpErrorClassification,
} from "../engines/providers/mcp.js";
import {
  invokeMcpTool,
  type McpInvocation,
  type McpToolResult,
} from "../engines/providers/mcp-transport.js";
import type { SourceErrorCategory } from "../search/source-error.js";
import type { McpConnectionSettings, Settings } from "../settings/index.js";
import { currentSignal, type ServiceSignal } from "./service-signal.js";

export type { McpToolResult };

export interface PluginMcp {
  call(sourceId: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

export interface McpServiceHost {
  bind(allowedSources: ReadonlySet<string>, signal: ServiceSignal): PluginMcp;
}

interface McpServiceErrorOptions {
  name?: string;
  category?: SourceErrorCategory;
  status?: number;
  retryable?: boolean;
  retryAfterMs?: number;
  upstreamCode?: string;
  networkStage?: string;
}

/** 内部 MCP 服务稳定错误：保留可选分类事实，消息不携带上游原文或凭据。 */
export class McpServiceError extends Error {
  readonly code: string;
  readonly category?: SourceErrorCategory;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly upstreamCode?: string;
  readonly networkStage?: string;

  constructor(code: string, message: string, options: McpServiceErrorOptions = {}) {
    super(message);
    this.name = options.name ?? "McpServiceError";
    this.code = code;
    this.category = options.category;
    this.status = options.status;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.upstreamCode = options.upstreamCode;
    this.networkStage = options.networkStage;
  }
}

function deniedError(): McpServiceError {
  return new McpServiceError("MCP_SOURCE_DENIED", "MCP 来源未在管理员白名单中授权");
}

function unavailableError(): McpServiceError {
  return new McpServiceError("MCP_SOURCE_UNAVAILABLE", "MCP 来源未配置或不是可用的 MCP 工具源");
}

function abortedError(): McpServiceError {
  return new McpServiceError("MCP_ABORTED", "MCP 调用已取消", { name: "AbortError" });
}

function timeoutError(timeoutMs: number): McpServiceError {
  return new McpServiceError("MCP_TIMEOUT", `MCP 调用超时（>${timeoutMs}ms）；可重试`, {
    name: "TimeoutError",
    category: "timeout",
    retryable: true,
  });
}

function retrySuffix(classification: McpErrorClassification): string {
  const parts: string[] = [];
  if (classification.networkStage !== undefined) {
    parts.push(`阶段：${classification.networkStage}`);
  }
  if (classification.retryable === true) {
    parts.push("可重试");
  } else if (classification.retryable === false) {
    parts.push("不可重试");
  }
  if (classification.retryable !== false && classification.retryAfterMs !== undefined) {
    parts.push(`建议等待 ${classification.retryAfterMs} 毫秒后重试`);
  }
  return parts.length > 0 ? `；${parts.join("；")}` : "";
}

function upstreamError(classification: McpErrorClassification): McpServiceError {
  return new McpServiceError(
    "MCP_UPSTREAM",
    `MCP 上游调用失败（${classification.category}）${retrySuffix(classification)}`,
    {
      category: classification.category,
      status: classification.status,
      retryable: classification.retryable,
      retryAfterMs: classification.retryAfterMs,
      upstreamCode: classification.upstreamCode,
      networkStage: classification.networkStage,
    },
  );
}

export type McpSourceCatalog = Settings["search"]["sources"];

function assertSourceAllowed(
  sourceId: unknown,
  allowed: ReadonlySet<string>,
): asserts sourceId is string {
  if (typeof sourceId !== "string" || !allowed.has(sourceId)) throw deniedError();
}

function configuredSource(
  sources: McpSourceCatalog,
  sourceId: string,
): McpConnectionSettings {
  const source = Object.hasOwn(sources, sourceId) ? sources[sourceId] : undefined;
  if (!source || source.type !== "mcp") throw unavailableError();
  return source;
}

function failureFromInvocation(
  invocation: Extract<McpInvocation, { ok: false }>,
  timeoutMs: number,
): McpServiceError {
  if (invocation.canceled) return abortedError();
  if (invocation.timedOut) return timeoutError(timeoutMs);
  return upstreamError(classifyMcpError(invocation.error));
}

async function callSource(
  sources: McpSourceCatalog,
  allowed: ReadonlySet<string>,
  source: ServiceSignal,
  sourceId: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const signal = currentSignal(source);
  if (signal.aborted) throw abortedError();
  assertSourceAllowed(sourceId, allowed);
  const settings = configuredSource(sources, sourceId);
  const timeoutMs = resolveMcpTimeoutMs(settings);
  const invocation = await invokeMcpTool({ settings, args, signal, timeoutMs });
  if (!invocation.ok) throw failureFromInvocation(invocation, timeoutMs);
  return invocation.result;
}

/** 使用显式来源表构造 MCP 服务；适配器私有来源只在自身作用域内使用。 */
export function createMcpSourceService(sources: McpSourceCatalog): McpServiceHost {
  return {
    bind: (allowedSources, signal) => ({
      call: (sourceId, args) => callSource(sources, allowedSources, signal, sourceId, args),
    }),
  };
}

/** 构造不发起任何网络的进程级服务；只在本插件白名单与已配置来源交叉匹配后调用单工具。 */
export function createMcpService(settings: Settings): McpServiceHost {
  return createMcpSourceService(settings.search.sources);
}
