import type { SourceRule } from "./types.js";

/** 未核验固定免费额度，保持明确不限；仅读取用户显式 quota 覆盖。 */
export const deepseekRule: SourceRule = {
  vendor: "deepseek",
  unit: "requests",
  limit: -1,
  period: "daily",
  units: () => 1,
};
