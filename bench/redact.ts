/**
 * 脱敏：配置树、错误文案、请求头与日志中不落密钥/鉴权头/查询正文。
 *
 * 与 __tests__/blackbox 基线的脱敏原则一致：报告只保留可复现字段，
 * 不保存 secrets.yaml、鉴权头、环境变量值与完整查询词。
 */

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

export function redactString(value: string, secretValues: readonly string[] = []): string {
  let out = value;
  for (const secret of secretValues) {
    if (secret.length >= 4 && out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    .replace(/([?&](?:api[_-]?key|token|secret|password|access[_-]?key)=)[^&#\s]+/gi, `$1${REDACTED}`)
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, `$1${REDACTED}@`)
    .replace(
      /((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&"',;]+)/gi,
      `$1${REDACTED}`,
    );
  return out;
}

export interface RedactOptions {
  secretValues?: readonly string[];
}

export function redactValue<T>(value: T, options: RedactOptions = {}): T {
  const secretValues = options.secretValues ?? [];
  const walk = (input: unknown, key?: string): unknown => {
    if (key && isSensitiveKey(key)) return REDACTED;
    if (typeof input === "string") return redactString(input, secretValues);
    if (Array.isArray(input)) return input.map((item) => walk(item));
    if (input && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const [childKey, child] of Object.entries(input as Record<string, unknown>)) {
        if (child === undefined) continue;
        out[childKey] = walk(child, childKey);
      }
      return out;
    }
    return input;
  };
  return walk(value) as T;
}

export function sanitizeHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SENSITIVE_HEADER_NAMES.has(name.toLowerCase()) ? REDACTED : value;
  }
  return out;
}

/** 递归收集字符串叶子，用于把真实密钥值从错误文本中擦除（绝不写进产物）。 */
export function collectSecretStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) out.push(trimmed);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSecretStrings(item, out);
    return out;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) collectSecretStrings(item, out);
  }
  return out;
}

/** 列出密钥路径是否已配置（不暴露值），供清单记录依赖状态。 */
export function secretsConfiguredList(value: unknown, prefix = ""): Array<{ path: string; configured: boolean }> {
  const out: Array<{ path: string; configured: boolean }> = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof item === "string") {
      out.push({ path, configured: item.trim().length > 0 });
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      out.push(...secretsConfiguredList(item, path));
    }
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
