import type { SourceRule } from "./types.js";

/** 非商业/不明协议/未识别来源：明确不限，支持显式逐源 quota 与耗尽反馈。 */
export const defaultRule: SourceRule = {
  vendor: "",
  unit: "requests",
  limit: -1,
  period: "daily",
  units: () => 1,
};
