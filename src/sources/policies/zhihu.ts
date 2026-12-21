import type { SourceRule } from "./types.js";

/** 每日免费次数需查询 https://developer.zhihu.com/api/v1/quota，未公布固定值。 */
export const zhihuRule: SourceRule = {
  vendor: "zhihu",
  unit: "requests",
  limit: -1,
  period: "daily",
  units: () => 1,
  /** 缺省动态免费模式下按官方 APIID 隔离本地账户；显式 limit 继续共享账户预算。 */
  dynamicAccountKey(id, hasExplicitLimit) {
    if (hasExplicitLimit) return undefined;
    if (id === "gateway.search:zhihu") return "zhihu_search";
    if (id === "gateway.search:zhihu_web") return "global_search";
    return undefined;
  },
};
