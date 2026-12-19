import { appendFileSync } from "node:fs";

function log(ctx, entry) {
  const logPath = ctx?.pluginConfig?.logPath;
  if (typeof logPath === "string") {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  }
}

export async function resolve(address, options, ctx) {
  log(ctx, {
    stage: "resolve",
    plugin: "chain-b",
    address,
    version: options.version ?? null,
    hasSignal: options.signal instanceof AbortSignal,
  });
  if (address === "item=1") {
    return { type: "item", data: { id: "1", owner: "chain-b" }, version: "v9" };
  }
  return { type: "item", data: { address, owner: "chain-b" } };
}

export const engine = {
  id: "gateway.search:chain-b",
  group: "gateway.search",
  name: "chain-b",
  kind: "gateway",
  displayName: "Chain B Search",
  capabilities: () => [
    { category: "general", requiresQuery: true },
    { category: "chain_b_scope", own: true, requiresQuery: false },
  ],
  available: () => true,
  enabled: () => true,
  runtime: {
    kind: "search",
    async search(query, options, ctx) {
      log(ctx, {
        stage: "search",
        plugin: "chain-b",
        query,
        categories: [...options.categories],
        scope: options.scope ?? null,
        hasScope: Object.prototype.hasOwnProperty.call(options, "scope"),
        optionsKeys: Object.keys(options).sort(),
      });
      return {
        ok: true,
        latencyMs: 1,
        results: [{ ref: "chain-b@item=1", text: `HitB:${query}` }],
      };
    },
  },
};
