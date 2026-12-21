import type { SourceRule } from "./types.js";

/** https://docs.tavily.com/documentation/api-credits.md */
export const tavilyRule: SourceRule = {
  vendor: "tavily",
  unit: "credits",
  limit: 1000,
  period: "monthly",
  // Search basic 1 credit/请求；Extract basic 每 5 次成功 URL 提取 1 credit。
  units: (kind) => (kind === "fetch" ? 1 / 5 : 1),
};
