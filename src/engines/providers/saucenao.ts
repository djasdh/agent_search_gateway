/** SauceNAO 引擎 provider：插画 / 同人图出处反查（需要 api_key）。 */

import type { EngineProvider, EngineProviderContext } from "../provider.js";
import { reverseConfig, reverseRecall } from "./reverse-recall.js";
import { searchReverse } from "./reverse.js";
import { asObject, dig, nonEmptyString, numberOr } from "../values.js";
import { searchSaucenao } from "../../search/saucenao.js";

const REQUIRES = "secrets.search.reverse_image.saucenao.api_key";
const recall = reverseRecall((config) => asObject(config.saucenao).max_results);

function secret(ctx: EngineProviderContext): string {
  const value = dig(ctx.secrets, ["search", "reverse_image", "saucenao", "api_key"]);
  return nonEmptyString(value) ?? "";
}

export const saucenaoProvider: EngineProvider = {
  id: "gateway.reverse_image:saucenao",
  group: "gateway.reverse_image",
  name: "saucenao",
  kind: "gateway",
  displayName: "SauceNAO",
  capabilities: recall.capabilities,
  requires: [REQUIRES],
  available: (ctx) => secret(ctx).length > 0,
  runtime: {
    kind: "reverse_image",
    search(query, options, ctx) {
      const reverse = reverseConfig(ctx);
      const saucenao = asObject(reverse.saucenao);
      const maxResults = recall.maxResults(reverse, options.recallLimit);
      return searchReverse(query, ctx, (input) => searchSaucenao(
        {
          apiKey: secret(ctx),
          baseUrl: nonEmptyString(saucenao.url),
          timeoutMs: numberOr(saucenao.timeout_ms, 15_000),
          maxResults,
          minsim: numberOr(saucenao.minsim, 30),
        },
        input,
        options.signal,
      ));
    },
  },
};
