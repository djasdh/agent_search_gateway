import { asObject, dig } from "../../engines/values.js";
import type { SourceRule } from "./types.js";

/**
 * 官方 Search API 按每 1,000 次成功非空请求 $0.75 计费：
 * https://api-docs.deepseek.com/guides/search
 * 无固定免费额度，因此官方默认按 0（未显式配置正额度或 -1 不启用）。
 */
export const deepseekRule: SourceRule = {
  vendor: "deepseek",
  unit: "requests",
  limit: 0,
  period: "daily",
  units: () => 1,
  defaultLimit: deepseekDefaultLimit,
};

const OFFICIAL_DEEPSEEK_HOST = "api.deepseek.com";
const DEFAULT_RAW_BASE_URL = "https://api.deepseek.com/v1/tools";
const DEFAULT_HARNESS_BASE_URL = "https://api.deepseek.com/anthropic/v1";

function activeBaseUrl(deepseek: Record<string, unknown>): string {
  const harness = typeof deepseek.mode === "string" && deepseek.mode.trim().toLowerCase() === "harness";
  const section = asObject(harness ? deepseek.harness : deepseek.api);
  const configured = typeof section.base_url === "string" ? section.base_url.trim() : "";
  if (configured.length > 0) return configured;
  return harness ? DEFAULT_HARNESS_BASE_URL : DEFAULT_RAW_BASE_URL;
}

/** 仅官方 API 主机走默认 0 预算保底；自建/代理 base_url 保持普通自建来源默认不限。 */
export function deepseekDefaultLimit(config: unknown): number {
  const deepseek = asObject(dig(config, ["search", "deepseek"]));
  try {
    return new URL(activeBaseUrl(deepseek)).hostname.toLowerCase() === OFFICIAL_DEEPSEEK_HOST
      ? deepseekRule.limit
      : -1;
  } catch {
    // settings schema 已校验 URL；策略侧遇到异常值保守按官方默认 0。
    return deepseekRule.limit;
  }
}
