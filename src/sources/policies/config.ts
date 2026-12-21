/** 额度覆盖、有效召回与账户哈希的共享实现（settings 已校验，只读已声明类型）。 */
import { createHash } from "node:crypto";
import { asObject, dig, nonEmptyString, numberOr } from "../../engines/values.js";
import { resolveSecretValue } from "../../settings/secret-ref.js";
import { secretEnvNameForPath } from "../../settings/secrets.js";
import type { SourcePolicy } from "../state.js";

export const DEFAULT_RETRY_MS = 86_400_000;

export type Override = Partial<Pick<SourcePolicy, "limit" | "period">> & { retryMs?: number };
type RawQuota = { limit?: number; period?: SourcePolicy["period"]; retry_interval?: number };

export function quotaAt(config: unknown, path: readonly string[]): Override {
  const quota = asObject(dig(config, path)) as RawQuota;
  const out: Override = {};
  if (quota.limit !== undefined) out.limit = quota.limit;
  if (quota.period !== undefined) out.period = quota.period;
  if (quota.retry_interval !== undefined) out.retryMs = quota.retry_interval * 1000;
  return out;
}

/** 按优先级逐字段合并；?? 只回填 undefined，显式 0 / -1 保留。 */
export function pickOverride(overrides: readonly Override[]): Override {
  return overrides.reduce<Override>((out, item) => ({
    limit: out.limit ?? item.limit,
    period: out.period ?? item.period,
    retryMs: out.retryMs ?? item.retryMs,
  }), {});
}

/** 非原生/反图等独立密钥路径解析（支持 env:NAME 与标准环境变量）。 */
export function secretAt(secrets: unknown, path: readonly string[]): string {
  const resolved = resolveSecretValue(nonEmptyString(dig(secrets, path)) ?? "").trim();
  if (resolved) return resolved;
  const env = secretEnvNameForPath(path);
  return env ? (process.env[env] ?? "").trim() : "";
}

export function accountFor(vendor: string, secret: string): string {
  const digest = createHash("sha256").update(`${vendor}\0${secret}`).digest("hex");
  return `${vendor}:${digest}`;
}

/** 有效召回量不超过配置 limit（缺省 10，上限 100）。 */
export function effectiveRecall(config: unknown, vendor: string, requested: number | undefined): number {
  const configured = numberOr(dig(config, ["search", vendor, "limit"]), 10);
  const ceiling = Math.max(1, Math.min(100, Math.floor(configured)));
  if (typeof requested !== "number" || !Number.isFinite(requested)) return ceiling;
  return Math.max(1, Math.min(Math.floor(requested), ceiling));
}
