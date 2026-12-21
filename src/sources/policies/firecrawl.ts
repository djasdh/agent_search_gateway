import type { SourceRule } from "./types.js";

/** https://docs.firecrawl.dev/billing.md */
export const firecrawlRule: SourceRule = {
  vendor: "firecrawl",
  unit: "credits",
  limit: 1000,
  period: "monthly",
  // Scrape 1 credit/页；Search 每 10 条结果 2 credits，向上取整。
  units: (kind, recallLimit) => (kind === "fetch" ? 1 : 2 * Math.ceil(recallLimit / 10)),
};
