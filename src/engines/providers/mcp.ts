/**
 * 供应商 MCP 搜索源适配器：每次调用创建独立 Client + Transport，
 * 按显式配置映射参数与结构化结果，并区分传输、协议、工具 isError 与非法数据。
 *
 * 仅使用官方 @modelcontextprotocol/sdk（MIT）；凭据只从已解析配置读取，不记录原始错误文本。
 */

import type { McpConnectionSettings, McpSearchSourceSettings } from "../../settings/index.js";
import type { SourceErrorCategory } from "../../search/source-error.js";
import { nonEmptyString } from "../values.js";
import type {
  EngineProvider,
  GatewaySearchError,
  GatewaySearchResult,
  SearchCandidate,
  SourceSearchOptions,
} from "../provider.js";
import {
  buildMcpArguments,
  extractMcpFailureBilling,
  mapMcpOutput,
} from "./mcp-mapping.js";
import {
  invokeMcpTool,
  McpHttpStatusError,
  McpRedirectError,
  McpResponseTooLargeError,
  McpUnsupportedError,
  type McpInvocation,
  type McpToolResult,
} from "./mcp-transport.js";

const DEFAULT_TIMEOUT_MS = 15_000;

interface FailureClass {
  category: SourceErrorCategory;
  kind: GatewaySearchError["kind"];
  status?: number;
  retryAfterMs?: number;
  retryable?: boolean;
  upstreamCode?: string;
}

export type McpErrorClassification = FailureClass;

type BaseFailureClass = Pick<FailureClass, "category" | "kind" | "retryable">;

type McpGatewayError = GatewaySearchError & {
  category?: SourceErrorCategory;
};

const UNKNOWN_BASE: BaseFailureClass = { category: "unknown", kind: "api" };

const HTTP_STATUS_CLASS: Record<number, BaseFailureClass> = {
  401: { category: "authentication", kind: "auth", retryable: false },
  403: { category: "permission_denied", kind: "auth", retryable: false },
  408: { category: "timeout", kind: "timeout", retryable: true },
  429: { category: "rate_limited", kind: "api", retryable: true },
  500: { category: "unavailable", kind: "api", retryable: true },
  502: { category: "unavailable", kind: "api", retryable: true },
  503: { category: "unavailable", kind: "api", retryable: true },
  504: { category: "timeout", kind: "timeout", retryable: true },
};

const MCP_CODE_CLASS: Record<number, BaseFailureClass> = {
  [-32001]: { category: "timeout", kind: "timeout", retryable: true },
  [-32000]: { category: "unavailable", kind: "api", retryable: true },
  [-32601]: { category: "unsupported", kind: "api", retryable: false },
  [-32700]: { category: "protocol_error", kind: "api", retryable: false },
  [-32600]: { category: "protocol_error", kind: "api", retryable: false },
};

const FAILURE_TEXT: Record<SourceErrorCategory, string> = {
  invalid_request: "请求配置无效",
  authentication: "鉴权失败",
  permission_denied: "权限不足",
  rate_limited: "上游请求限流",
  quota_exhausted: "账户额度已耗尽",
  timeout: "请求超时",
  cancelled: "请求已取消",
  network: "网络传输失败",
  unsupported: "工具或能力不受支持",
  unavailable: "上游服务暂不可用",
  protocol_error: "上游协议响应无效",
  invalid_response: "上游返回的数据不符合字段映射",
  unknown: "上游调用失败",
};

const FAILURE_HINT: Record<SourceErrorCategory, string> = {
  invalid_request: "请检查配置。",
  authentication: "请检查或更新凭据配置。",
  permission_denied: "请检查凭据权限或套餐配置。",
  rate_limited: "请稍后重试。",
  quota_exhausted: "请检查账户余额或套餐额度。",
  timeout: "请稍后重试。",
  cancelled: "请求已取消，无需重试。",
  network: "请稍后重试。",
  unsupported: "请检查工具名称或能力配置。",
  unavailable: "请稍后重试。",
  protocol_error: "请检查上游服务配置。",
  invalid_response: "请检查输出字段映射配置。",
  unknown: "请检查配置或稍后重试。",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProtocolParseError(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  return error instanceof Error && error.name === "ZodError";
}

function mcpErrorCode(error: unknown): number | undefined {
  if (!(error instanceof Error) || error.name !== "McpError") return undefined;
  const code = (error as Error & { code?: unknown }).code;
  return typeof code === "number" && Number.isInteger(code) ? code : undefined;
}

function isNodeTransportError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" && code.length > 0;
}

function tableEntry<T>(table: Record<number, T>, key: number): T | undefined {
  return Object.hasOwn(table, String(key)) ? table[key] : undefined;
}

function classifyHttpError(error: McpHttpStatusError): FailureClass {
  const base = tableEntry(HTTP_STATUS_CLASS, error.status) ?? UNKNOWN_BASE;
  const classification: FailureClass = { ...base, status: error.status };
  if (error.retryAfterMs !== undefined) classification.retryAfterMs = error.retryAfterMs;
  return classification;
}

function classifyMcpCode(code: number): FailureClass {
  const base = tableEntry(MCP_CODE_CLASS, code) ?? UNKNOWN_BASE;
  return { ...base, upstreamCode: `MCP_${code}` };
}

function classifyCustomError(error: unknown): FailureClass | undefined {
  if (error instanceof McpHttpStatusError) return classifyHttpError(error);
  if (error instanceof McpRedirectError) {
    return { category: "protocol_error", kind: "api", status: error.status, retryable: false };
  }
  if (error instanceof McpResponseTooLargeError) {
    return { category: "invalid_response", kind: "api", retryable: false };
  }
  if (error instanceof McpUnsupportedError) {
    return { category: "unsupported", kind: "api", retryable: false };
  }
  return undefined;
}

function classifySdkError(error: unknown): FailureClass | undefined {
  if (isProtocolParseError(error)) {
    return { category: "protocol_error", kind: "api", retryable: false };
  }
  const code = mcpErrorCode(error);
  if (code !== undefined) return classifyMcpCode(code);
  if (isNodeTransportError(error)) {
    return { category: "network", kind: "network", retryable: true };
  }
  if (error instanceof Error) {
    return { category: "protocol_error", kind: "api", retryable: false };
  }
  return undefined;
}

export function classifyMcpError(error: unknown): McpErrorClassification {
  return classifyCustomError(error) ?? classifySdkError(error) ?? UNKNOWN_BASE;
}

function failureMessage(
  id: string,
  category: SourceErrorCategory,
  detail: string | undefined,
): string {
  const text = detail ?? FAILURE_TEXT[category];
  return `MCP 源 ${id} ${text}（${category}）：${FAILURE_HINT[category]}`;
}

function makeFailure(
  id: string,
  latencyMs: number,
  classification: FailureClass,
  detail?: string,
): GatewaySearchResult {
  const error: McpGatewayError = {
    kind: classification.kind,
    category: classification.category,
    source: id,
    message: failureMessage(id, classification.category, detail),
  };
  const optionalKeys = ["status", "retryAfterMs", "retryable", "upstreamCode"] as const;
  for (const key of optionalKeys) {
    const value = classification[key];
    if (value !== undefined) (error as unknown as Record<string, unknown>)[key] = value;
  }
  return { ok: false, latencyMs, error };
}

function attachBilling<T extends object>(result: T, billing: unknown): T {
  if (billing === undefined) return result;
  return { ...result, billing } as T;
}

export function resolveMcpTimeoutMs(settings: McpConnectionSettings): number {
  const value = settings.timeout_ms;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return DEFAULT_TIMEOUT_MS;
}

function elapsedMs(started: number): number {
  return Math.max(0, Math.round(performance.now() - started));
}

function invocationFailure(
  id: string,
  invocation: Extract<McpInvocation, { ok: false }>,
  timeoutMs: number,
): GatewaySearchResult {
  if (invocation.canceled) {
    return makeFailure(id, invocation.latencyMs, {
      category: "cancelled",
      kind: "timeout",
      retryable: false,
    });
  }
  if (invocation.timedOut) {
    return makeFailure(
      id,
      invocation.latencyMs,
      { category: "timeout", kind: "timeout", retryable: true },
      `请求超时（>${timeoutMs}ms）`,
    );
  }
  return makeFailure(id, invocation.latencyMs, classifyMcpError(invocation.error));
}

function successResult(
  results: SearchCandidate[],
  latencyMs: number,
  billing: unknown,
): GatewaySearchResult {
  return attachBilling({ ok: true as const, results, latencyMs }, billing) as GatewaySearchResult;
}

function interpretToolResult(
  id: string,
  settings: McpSearchSourceSettings,
  result: McpToolResult,
  latencyMs: number,
): GatewaySearchResult {
  if (result.isError === true) {
    const billing = extractMcpFailureBilling(settings, result.structuredContent);
    const failure = makeFailure(id, latencyMs, {
      category: "unknown",
      kind: "api",
    });
    return attachBilling(failure, billing);
  }
  if (!isRecord(result.structuredContent)) {
    return makeFailure(
      id,
      latencyMs,
      { category: "invalid_response", kind: "api", retryable: false },
      "工具结果缺少 structuredContent 对象",
    );
  }
  const mapped = mapMcpOutput(settings, result.structuredContent);
  if (!mapped.ok) {
    const billing = extractMcpFailureBilling(settings, result.structuredContent);
    const failure = makeFailure(
      id,
      latencyMs,
      { category: "invalid_response", kind: "api", retryable: false },
      `工具结果无效：${mapped.reason}`,
    );
    return attachBilling(failure, billing);
  }
  return successResult(mapped.value.results, latencyMs, mapped.value.billing);
}

async function runMcpSearch(
  id: string,
  settings: McpSearchSourceSettings,
  query: string,
  options: SourceSearchOptions,
): Promise<GatewaySearchResult> {
  const started = performance.now();
  const args = buildMcpArguments(settings.input, query, options.recallLimit);
  if (!args) {
    return makeFailure(
      id,
      elapsedMs(started),
      { category: "unknown", kind: "api" },
      "输入字段映射路径无效",
    );
  }
  const timeoutMs = resolveMcpTimeoutMs(settings);
  const invocation = await invokeMcpTool({
    settings,
    args,
    signal: options.signal,
    timeoutMs,
  });
  if (!invocation.ok) return invocationFailure(id, invocation, timeoutMs);
  return interpretToolResult(id, settings, invocation.result, invocation.latencyMs);
}

/** 为 search.sources.<id> 中的 MCP 实例创建独立 provider。 */
export function createMcpProvider(
  id: string,
  settings: McpSearchSourceSettings,
): EngineProvider {
  const displayName = nonEmptyString(settings.display_name) ?? id;
  const description = nonEmptyString(settings.description);
  const aliases = settings.aliases?.length ? settings.aliases : undefined;
  return {
    id,
    group: "gateway.search",
    name: id,
    kind: "gateway",
    displayName,
    ...(description ? { description } : {}),
    ...(aliases ? { aliases } : {}),
    capabilities: () =>
      settings.categories.map((category) => ({
        category,
        requiresQuery: true,
        recall: { mode: "count" as const, adjustable: true },
      })),
    available: () => true,
    enabled: () => true,
    timeoutMs: () => resolveMcpTimeoutMs(settings),
    runtime: {
      kind: "search",
      search: (query, options) => runMcpSearch(id, settings, query, options),
    },
  };
}
