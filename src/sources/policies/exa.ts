import type { SourceRule } from "./types.js";

/** https://exa.ai/docs/admin/pricing.md */
export const exaRule: SourceRule = {
  vendor: "exa",
  unit: "usd",
  limit: 10,
  period: "monthly",
  // type=auto 基础 $7/1k 请求（含前 10 条）+ 超出每条 $1/1k；highlights 不加价。
  units: (_kind, recallLimit) => (7 + Math.max(0, recallLimit - 10)) / 1000,
};
