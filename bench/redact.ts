/**
 * 脱敏：配置树、错误文案、请求头与日志中不落密钥/鉴权头/查询正文。
 *
 * 与 __tests__/blackbox 基线的脱敏原则一致：报告只保留可复现字段，
 * 不保存 secrets.yaml、鉴权头、环境变量值与完整查询词。
 */

import {
  collectSecretStrings,
  redactString as redactSharedString,
} from "../src/utils/redact.js";

export { collectSecretStrings };

const URL_USERINFO_RE = /(https?:\/\/)[^/\s@]+@/gi;

/** 在共享脱敏基础上去掉所有 URL userinfo（含只有用户名/令牌的凭据形态）。 */
export function redactString(value: string, secretValues: readonly string[] = []): string {
  return redactSharedString(value, secretValues).replace(URL_USERINFO_RE, "$1[REDACTED]@");
}

const SENSITIVE_KEY_PATTERNS = [
  /^api[_-]?key$/i,
  /(^|[_.-])api[_-]?key$/i,
  /^token$/i,
  /(^|[_.-])token$/i,
  /^secret$/i,
  /(^|[_.-])secret$/i,
  /^password$/i,
  /^passwd$/i,
  /^authorization$/i,
  /^proxy[_-]?authorization$/i,
  /^cookie$/i,
  /^set-cookie$/i,
  /^credentials?$/i,
  /^private[_-]?key$/i,
  /^access[_-]?key$/i,
  /^session[_-]?id$/i,
  /^secrets$/i,
  /^args$/i,
  /^env$/i,
];

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
]);

const REDACTED = "[REDACTED]";

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((re) => re.test(key));
}

export interface RedactOptions {
  secretValues?: readonly string[];
}

function redactObject(input: Record<string, unknown>, secretValues: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [childKey, child] of Object.entries(input)) {
    if (child === undefined) continue;
    out[childKey] = walkRedact(child, secretValues, childKey);
  }
  return out;
}

function walkRedact(input: unknown, secretValues: readonly string[], key?: string): unknown {
  if (key && isSensitiveKey(key)) return REDACTED;
  if (typeof input === "string") return redactString(input, secretValues);
  if (Array.isArray(input)) return input.map((item) => walkRedact(item, secretValues));
  if (input && typeof input === "object") {
    return redactObject(input as Record<string, unknown>, secretValues);
  }
  return input;
}

export function redactValue<T>(value: T, options: RedactOptions = {}): T {
  const secretValues = options.secretValues ?? [];
  return walkRedact(value, secretValues) as T;
}

export function sanitizeHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SENSITIVE_HEADER_NAMES.has(name.toLowerCase()) ? REDACTED : value;
  }
  return out;
}

interface SecretPathEntry {
  path: string;
  configured: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function joinSecretPath(prefix: string, key: string): string {
  return prefix ? `${prefix}.${key}` : key;
}

function appendSecretPathEntry(
  key: string,
  item: unknown,
  prefix: string,
  out: SecretPathEntry[],
): void {
  const path = joinSecretPath(prefix, key);
  if (typeof item === "string") {
    out.push({ path, configured: item.trim().length > 0 });
  } else if (isPlainObject(item)) {
    out.push(...secretsConfiguredList(item, path));
  }
}

/** 列出密钥路径是否已配置（不暴露值），供清单记录依赖状态。 */
export function secretsConfiguredList(
  value: unknown,
  prefix = "",
): Array<{ path: string; configured: boolean }> {
  const out: SecretPathEntry[] = [];
  if (!isPlainObject(value)) return out;
  for (const [key, item] of Object.entries(value)) {
    appendSecretPathEntry(key, item, prefix, out);
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** 从 SearchMetrics 副本中去掉 query 正文；其余指标原样保留以兼容主线增量字段。 */
export function sanitizeMetricsForStorage(
  metrics: unknown,
  secretValues: readonly string[],
): Record<string, unknown> | undefined {
  if (!metrics || typeof metrics !== "object") return undefined;
  const copy = redactValue(metrics as Record<string, unknown>, { secretValues });
  delete copy.query;
  return copy;
}
