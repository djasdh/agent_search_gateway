/**
 * 原生厂商 API Key 解析：secrets.search.<vendor>.api_key（支持 env:NAME 引用）
 * 为空时回退到标准环境变量（如 TAVILY_API_KEY / FIRECRAWL_API_KEY）。
 */

import { dig, nonEmptyString } from "../engines/values.js";
import { resolveSecretValue } from "../settings/secret-ref.js";
import { secretEnvNameForPath } from "../settings/secrets.js";

export function nativeApiKey(secrets: unknown, vendor: string): string {
  const raw = dig(secrets, ["search", vendor, "api_key"]);
  const resolved = resolveSecretValue(nonEmptyString(raw) ?? "").trim();
  if (resolved.length > 0) return resolved;
  const envName = secretEnvNameForPath(["search", vendor, "api_key"]);
  return envName === undefined ? "" : (process.env[envName] ?? "").trim();
}
