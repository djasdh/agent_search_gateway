import type { SourceRule } from "./types.js";

/** 每日免费次数需查询 https://developer.zhihu.com/api/v1/quota，未公布固定值。 */
export const zhihuRule: SourceRule = {
  vendor: "zhihu",
  unit: "requests",
  limit: -1,
  period: "daily",
  units: () => 1,
};
