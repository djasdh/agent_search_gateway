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
    plugin: "chain-nosearch",
    address,
    version: options.version ?? null,
    hasSignal: options.signal instanceof AbortSignal,
  });
  return { type: "item", data: { address, plugin: "chain-nosearch" } };
}
