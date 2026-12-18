/**
 * 搜索源错误公共分类端口：适配器只提取事实，这里统一给出标准类别、公开码与
 * 可安全交付的诊断字段。不复制原始响应体、凭据、路径或堆栈。
 */

import type { GatewaySearchError } from "../engines/provider.js";
import { redactString } from "../utils/redact.js";

export type SourceErrorCategory =
  | "invalid_request"
  | "authentication"
  | "permission_denied"
  | "rate_limited"
  | "quota_exhausted"
  | "timeout"
  | "cancelled"
  | "network"
  | "unsupported"
  | "unavailable"
  | "protocol_error"
  | "invalid_response"
  | "unknown";

export type PublicSearchCode =
  | "SEARCH_INVALID"
  | "SEARCH_AUTH_REQUIRED"
  | "SEARCH_TIMEOUT"
  | "SEARCH_UPSTREAM";

export interface SourceErrorFacts {
  sourceId?: string;
  status?: number;
  evidence?: SourceErrorCategory;
  networkStage?: string;
  upstreamCode?: string;
  retryAfterMs?: number;
  retryable?: boolean;
  cancelled?: boolean;
  deadlineReached?: boolean;
}

export interface SourceErrorNonTerminal {
  terminal: false;
  status: number;
}

export interface SourceErrorTerminal {
  terminal: true;
  category: SourceErrorCategory;
  publicCode: PublicSearchCode | undefined;
  sourceId?: string;
  status?: number;
  upstreamCode?: string;
  networkStage?: string;
  retryAfterMs?: number;
  retryable?: boolean;
}

export type SourceErrorClassification = SourceErrorNonTerminal | SourceErrorTerminal;

const ALL_CATEGORIES: readonly SourceErrorCategory[] = [
  "invalid_request",
  "authentication",
  "permission_denied",
  "rate_limited",
  "quota_exhausted",
  "timeout",
  "cancelled",
  "network",
  "unsupported",
  "unavailable",
  "protocol_error",
  "invalid_response",
  "unknown",
];

const CATEGORY_SET = new Set<string>(ALL_CATEGORIES);

const CATEGORY_PUBLIC_CODE: Record<SourceErrorCategory, PublicSearchCode | undefined> = {
  invalid_request: "SEARCH_INVALID",
  authentication: "SEARCH_AUTH_REQUIRED",
  permission_denied: "SEARCH_AUTH_REQUIRED",
  rate_limited: "SEARCH_UPSTREAM",
  quota_exhausted: "SEARCH_UPSTREAM",
  timeout: "SEARCH_TIMEOUT",
  cancelled: undefined,
  network: "SEARCH_UPSTREAM",
  unsupported: "SEARCH_UPSTREAM",
  unavailable: "SEARCH_UPSTREAM",
  protocol_error: "SEARCH_UPSTREAM",
  invalid_response: "SEARCH_UPSTREAM",
  unknown: "SEARCH_UPSTREAM",
};

const STATUS_CATEGORY: Record<number, SourceErrorCategory> = {
  401: "authentication",
  403: "permission_denied",
  408: "timeout",
  429: "rate_limited",
  500: "unavailable",
  502: "unavailable",
  503: "unavailable",
  504: "timeout",
};

const UPSTREAM_CODE_RE = /^[A-Za-z0-9._:\-\[\]]{1,64}$/;
const NETWORK_STAGE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g;
const STACK_LINE_RE = /^\s*at\s+/;
const UNSAFE_PATH_RE = /(^|[\s("'`=:])(?:\/(?:[^\s)"'`]+)|[A-Za-z]:\\[^\s)"'`]+)/g;
const MAX_MESSAGE_LENGTH = 500;

export function publicCodeForCategory(
  category: SourceErrorCategory,
): PublicSearchCode | undefined {
  return CATEGORY_PUBLIC_CODE[category];
}

export function isSourceErrorCategory(value: unknown): value is SourceErrorCategory {
  return typeof value === "string" && CATEGORY_SET.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validStatus(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  return value >= 100 && value <= 599 ? value : undefined;
}

function validRetryAfter(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > Number.MAX_SAFE_INTEGER) return undefined;
  return value;
}

function validRetryable(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function validSourceId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return undefined;
  return trimmed;
}

function validUpstreamCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return UPSTREAM_CODE_RE.test(trimmed) ? trimmed : undefined;
}

function validNetworkStage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return NETWORK_STAGE_RE.test(trimmed) ? trimmed : undefined;
}

function validEvidence(value: unknown): SourceErrorCategory | undefined {
  return isSourceErrorCategory(value) ? value : undefined;
}

function optionalFact<T>(target: Record<string, unknown>, key: string, value: T | undefined): void {
  if (value !== undefined) target[key] = value;
}

function terminalResult(
  category: SourceErrorCategory,
  facts: Record<string, unknown>,
  status: number | undefined,
): SourceErrorTerminal {
  const result: SourceErrorTerminal = {
    terminal: true,
    category,
    publicCode: publicCodeForCategory(category),
  };
  optionalFact(result as unknown as Record<string, unknown>, "sourceId", validSourceId(facts.sourceId));
  optionalFact(result as unknown as Record<string, unknown>, "status", status);
  optionalFact(result as unknown as Record<string, unknown>, "upstreamCode", validUpstreamCode(facts.upstreamCode));
  optionalFact(result as unknown as Record<string, unknown>, "retryAfterMs", validRetryAfter(facts.retryAfterMs));
  optionalFact(result as unknown as Record<string, unknown>, "retryable", validRetryable(facts.retryable));
  if (category === "network") {
    optionalFact(
      result as unknown as Record<string, unknown>,
      "networkStage",
      validNetworkStage(facts.networkStage),
    );
  }
  return result;
}

function terminalFromEvidence(
  category: SourceErrorCategory,
  facts: Record<string, unknown>,
  status: number | undefined,
): SourceErrorTerminal {
  return terminalResult(category, facts, status);
}

function localTerminalCategory(
  facts: Record<string, unknown>,
): SourceErrorCategory | undefined {
  if (facts.cancelled === true) return "cancelled";
  if (facts.deadlineReached === true) return "timeout";
  return validEvidence(facts.evidence);
}

function categoryForStatus(status: number | undefined): SourceErrorCategory {
  return status === undefined ? "unknown" : (STATUS_CATEGORY[status] ?? "unknown");
}

function classifyRecord(facts: Record<string, unknown>): SourceErrorClassification {
  const status = validStatus(facts.status);
  const terminalCategory = localTerminalCategory(facts);
  if (terminalCategory !== undefined) {
    return terminalFromEvidence(terminalCategory, facts, status);
  }
  if (status !== undefined && status < 400) return { terminal: false, status };
  return terminalFromEvidence(categoryForStatus(status), facts, status);
}

/** 分类任意事实对象；非法输入安全兜底为 unknown，绝不抛错。 */
export function classifySourceError(facts: unknown): SourceErrorClassification {
  if (!isRecord(facts)) return terminalFromEvidence("unknown", {}, undefined);
  return classifyRecord(facts);
}

function sanitizedMessage(value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  const withoutStack = raw
    .split(/\r?\n/)
    .filter((line) => !STACK_LINE_RE.test(line))
    .join(" ");
  const cleaned = redactString(withoutStack, [])
    .replace(CONTROL_CHARS_RE, " ")
    .replace(UNSAFE_PATH_RE, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return "搜索源调用失败";
  return cleaned.length > MAX_MESSAGE_LENGTH
    ? `${cleaned.slice(0, MAX_MESSAGE_LENGTH)}…`
    : cleaned;
}

function kindEvidence(error: GatewaySearchError): SourceErrorCategory | undefined {
  if (error.quotaExhausted === true) return "quota_exhausted";
  switch (error.kind) {
    case "timeout":
      return "timeout";
    case "network":
      return "network";
    case "auth":
      return error.status === 403 ? "permission_denied" : "authentication";
    case "invalid":
      return "invalid_response";
    default:
      return undefined;
  }
}

function sourceEvidence(error: GatewaySearchError): SourceErrorCategory | undefined {
  if (isSourceErrorCategory(error.category)) {
    if (error.category === "invalid_request") return "invalid_response";
    return error.category;
  }
  return kindEvidence(error);
}

function normalizedFacts(
  error: GatewaySearchError,
  sourceId: string,
  evidence: SourceErrorCategory | undefined,
): Record<string, unknown> {
  const raw = error as unknown as Record<string, unknown>;
  return {
    sourceId,
    status: error.status,
    evidence,
    networkStage: error.networkStage,
    upstreamCode: typeof error.upstreamCode === "string"
      ? redactString(error.upstreamCode, [])
      : error.upstreamCode,
    retryAfterMs: error.retryAfterMs,
    retryable: error.retryable,
    cancelled: raw.cancelled === true,
    deadlineReached: raw.deadlineReached === true,
  };
}

function terminalClassification(
  error: GatewaySearchError,
  sourceId: string,
  evidence: SourceErrorCategory | undefined,
): SourceErrorTerminal {
  const facts = normalizedFacts(error, sourceId, evidence);
  const classified = classifySourceError(facts);
  if (classified.terminal) return classified;
  return classifySourceError({ ...facts, evidence: "unknown" }) as SourceErrorTerminal;
}

const FALLBACK_KIND: Record<SourceErrorCategory, GatewaySearchError["kind"]> = {
  invalid_request: "api",
  authentication: "auth",
  permission_denied: "auth",
  rate_limited: "api",
  quota_exhausted: "api",
  timeout: "timeout",
  cancelled: "timeout",
  network: "network",
  unsupported: "api",
  unavailable: "api",
  protocol_error: "invalid",
  invalid_response: "invalid",
  unknown: "api",
};

function fallbackKind(category: SourceErrorCategory): GatewaySearchError["kind"] {
  return FALLBACK_KIND[category];
}

function normalizedKind(
  kind: unknown,
  category: SourceErrorCategory,
): GatewaySearchError["kind"] {
  if (kind === "timeout" || kind === "network" || kind === "api" || kind === "auth" || kind === "invalid") {
    return kind;
  }
  return fallbackKind(category);
}

/**
 * 将源返回的原始错误按公共事实归一化：固定可信来源、安全脱敏、补齐 category，
 * 并阻止源方冒充调用者级非法输入。
 */
export function normalizeSourceError(
  error: GatewaySearchError,
  sourceId: string,
): GatewaySearchError {
  const evidence = sourceEvidence(error);
  const classification = terminalClassification(error, sourceId, evidence);
  const normalized: GatewaySearchError = {
    kind: normalizedKind(error.kind, classification.category),
    message: sanitizedMessage(error.message),
    category: classification.category,
  };
  if (classification.sourceId !== undefined) normalized.source = classification.sourceId;
  optionalFact(normalized as unknown as Record<string, unknown>, "status", classification.status);
  optionalFact(
    normalized as unknown as Record<string, unknown>,
    "upstreamCode",
    classification.upstreamCode,
  );
  optionalFact(
    normalized as unknown as Record<string, unknown>,
    "retryAfterMs",
    classification.retryAfterMs,
  );
  optionalFact(
    normalized as unknown as Record<string, unknown>,
    "retryable",
    classification.retryable,
  );
  if (classification.category === "network" && classification.networkStage !== undefined) {
    normalized.networkStage = classification.networkStage;
  }
  if (classification.category === "quota_exhausted" || error.quotaExhausted === true) {
    normalized.quotaExhausted = true;
  }
  return normalized;
}
