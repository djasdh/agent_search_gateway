/** trace.moe 引擎 provider：动画截图出处反查（免 key）。 */

import type { EngineProvider } from "../provider.js";
import { nonEmptyString, numberOr } from "../values.js";
import { reverseConfig, reverseRecall } from "./reverse-recall.js";
import { searchReverse } from "./reverse.js";
import { searchTraceMoe, searchTraceMoeUpload } from "../../search/reverse-image.js";

const DEFAULT_URL = "https://api.trace.moe";
const DEFAULT_TIMEOUT_MS = 15_000;
const recall = reverseRecall((config) => config.tracemoe_max_results);

export const tracemoeProvider: EngineProvider = {
  id: "gateway.reverse_image:tracemoe",
  group: "gateway.reverse_image",
  name: "tracemoe",
  kind: "gateway",
  displayName: "trace.moe",
  capabilities: recall.capabilities,
  available: () => true,
  runtime: {
    kind: "reverse_image",
    search(query, options, ctx) {
      const reverse = reverseConfig(ctx);
      const baseUrl = nonEmptyString(reverse.tracemoe_url) ?? DEFAULT_URL;
      const timeoutMs = numberOr(reverse.tracemoe_timeout_ms, DEFAULT_TIMEOUT_MS);
      const maxResults = recall.maxResults(reverse, options.recallLimit);

      return searchReverse(query, ctx, (input) => input.kind === "bytes"
        ? searchTraceMoeUpload(
            baseUrl,
            timeoutMs,
            input.bytes,
            input.filename,
            input.mime,
            maxResults,
            options.signal,
          )
        : searchTraceMoe(baseUrl, timeoutMs, input.url, maxResults, options.signal));
    },
  },
};
