/** 百度识图引擎 provider：中文 / 国内图反查（抓网页，无官方 API）。 */

import type { EngineProvider } from "../provider.js";
import { reverseConfig, reverseRecall } from "./reverse-recall.js";
import { searchReverse } from "./reverse.js";
import { asObject, nonEmptyString, numberOr } from "../values.js";
import { searchBaiduReverse } from "../../search/baidu-reverse.js";

const DEFAULT_MAX_BYTES = 5_242_880;
const recall = reverseRecall((config) => asObject(config.baidu).max_results);

export const baiduProvider: EngineProvider = {
  id: "gateway.reverse_image:baidu",
  group: "gateway.reverse_image",
  name: "baidu",
  kind: "gateway",
  displayName: "百度识图",
  capabilities: recall.capabilities,
  available: (ctx) => {
    const reverse = reverseConfig(ctx);
    return asObject(reverse.baidu).enabled !== false;
  },
  runtime: {
    kind: "reverse_image",
    search(query, options, ctx) {
      const reverse = reverseConfig(ctx);
      const baidu = asObject(reverse.baidu);
      const maxResults = recall.maxResults(reverse, options.recallLimit);
      return searchReverse(query, ctx, (input) => searchBaiduReverse(
        {
          baseUrl: nonEmptyString(baidu.url),
          timeoutMs: numberOr(baidu.timeout_ms, 15_000),
          maxResults,
          maxBytes: numberOr(reverse.local_max_bytes, DEFAULT_MAX_BYTES),
        },
        input,
        options.signal,
      ));
    },
  },
};
