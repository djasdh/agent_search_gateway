/**
 * 共享脱敏工具：从配置/密钥树收集真实密钥值，并在文本中擦除密钥与常见凭据形态。
 *
 * 真实密钥只用字面量扫描（含 URL 变体），不动态编译正则；短值仅匹配独立 token。
 * bench/redact.ts 从原路径再导出，保持基线测试与脚本语义不变。
 */

const REDACTED = "[REDACTED]";
const MIN_LONG_SECRET_LENGTH = 4;
const WORD_CHAR_RE = /[A-Za-z0-9_]/;

const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const QUERY_SECRET_RE = /([?&](?:api[_-]?key|token|secret|password|access[_-]?key)=)[^&#\s]+/gi;
const URL_CREDENTIAL_RE = /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const KEY_VALUE_SECRET_RE =
  /((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&"',;]+)/gi;

interface SecretVariant {
  text: string;
  short: boolean;
}

function collectTrimmedSecret(value: string, out: string[]): void {
  const trimmed = value.trim();
  if (trimmed.length > 0) out.push(trimmed);
}

function collectObjectSecretStrings(value: object, out: string[]): void {
  for (const item of Object.values(value as Record<string, unknown>)) {
    collectSecretStrings(item, out);
  }
}

/** 递归收集字符串叶子，用于把真实密钥值从错误文本中擦除（绝不写进产物）。 */
export function collectSecretStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    collectTrimmedSecret(value, out);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSecretStrings(item, out);
    return out;
  }
  if (value && typeof value === "object") collectObjectSecretStrings(value, out);
  return out;
}

function safeEncodedVariants(secret: string): string[] {
  try {
    const component = encodeURIComponent(secret);
    return [component, encodeURI(secret), component.replaceAll("%20", "+")];
  } catch {
    return [];
  }
}

function addSecretVariant(
  seen: Map<string, boolean>,
  text: string,
  short: boolean,
): void {
  if (text.length === 0 || seen.has(text)) return;
  seen.set(text, short);
}

function secretVariants(secretValues: readonly string[]): SecretVariant[] {
  const seen = new Map<string, boolean>();
  for (const secret of secretValues) {
    if (secret.trim().length === 0) continue;
    const short = secret.length < MIN_LONG_SECRET_LENGTH;
    addSecretVariant(seen, secret, short);
    for (const encoded of safeEncodedVariants(secret)) addSecretVariant(seen, encoded, short);
  }
  const variants: SecretVariant[] = [];
  for (const [text, short] of seen) variants.push({ text, short });
  variants.sort((a, b) => b.text.length - a.text.length);
  return variants;
}

function isTokenWordChar(value: string, index: number): boolean {
  if (index < 0 || index >= value.length) return false;
  return WORD_CHAR_RE.test(value.charAt(index));
}

function matchesSecretAt(value: string, index: number, variant: SecretVariant): boolean {
  if (!value.startsWith(variant.text, index)) return false;
  if (!variant.short) return true;
  return (
    !isTokenWordChar(value, index - 1) &&
    !isTokenWordChar(value, index + variant.text.length)
  );
}

function findSecretVariant(
  value: string,
  index: number,
  variants: readonly SecretVariant[],
): SecretVariant | undefined {
  for (const variant of variants) {
    if (matchesSecretAt(value, index, variant)) return variant;
  }
  return undefined;
}

function replaceSecretVariants(value: string, variants: readonly SecretVariant[]): string {
  if (variants.length === 0) return value;
  const parts: string[] = [];
  let cursor = 0;
  let plainStart = 0;
  while (cursor < value.length) {
    const match = findSecretVariant(value, cursor, variants);
    if (!match) {
      cursor += 1;
      continue;
    }
    if (plainStart < cursor) parts.push(value.slice(plainStart, cursor));
    parts.push(REDACTED);
    cursor += match.text.length;
    plainStart = cursor;
  }
  if (plainStart < value.length) parts.push(value.slice(plainStart));
  return parts.join("");
}

export function redactString(value: string, secretValues: readonly string[] = []): string {
  const out = replaceSecretVariants(value, secretVariants(secretValues));
  return out
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(QUERY_SECRET_RE, `$1${REDACTED}`)
    .replace(URL_CREDENTIAL_RE, `$1${REDACTED}@`)
    .replace(KEY_VALUE_SECRET_RE, `$1${REDACTED}`);
}
