import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extensionsDir, loadExtensions } from "../../src/extensions/loader.js";

const tempRoots: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-fetch-options-"));
  tempRoots.push(dir);
  return dir;
}

function writeFetchExtension(root: string, entry: string): void {
  const dir = path.join(extensionsDir(root), "demo-fetch");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "asg-extension.json"),
    JSON.stringify({
      id: "demo-fetch",
      name: "Demo Fetch",
      version: "1.0.0",
      api_version: 2,
      provides: ["fetch"],
      entry: "index.mjs",
      backends: [{ id: "demo-api", name: "Demo API" }],
      config_schema: {
        type: "object",
        properties: {
          enabled: { type: "boolean", default: true },
          marker: { type: "string", default: "default-marker" },
        },
      },
    }),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "index.mjs"), entry, "utf8");
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("fetch 插件 V2 上下文只含自身配置/密钥/后端", () => {
  it("宿主传入完整 settings/secrets/getSecret/logger 也不会透传给插件", async () => {
    const root = tempRoot();
    writeFetchExtension(
      root,
      [
        "export const fetch = {",
        "  match: () => true,",
        "  enabled: (ctx) => ctx.pluginConfig?.enabled !== false,",
        "  available: () => true,",
        "  async fetch(url, ctx) {",
        "    const payload = {",
        "      keys: Object.keys(ctx).sort(),",
        "      config: ctx.pluginConfig ?? null,",
        "      configFrozen: ctx.pluginConfig ? Object.isFrozen(ctx.pluginConfig) : null,",
        "      secrets: ctx.pluginSecrets ?? null,",
        "      backends: ctx.pluginBackends?.ids ?? null,",
        "      hasHost: ['settings', 'secrets', 'getSecret', 'logger'].some((k) => k in ctx),",
        "    };",
        "    return { ok: true, status: 200, contentType: 'application/json', bytes: Buffer.from(JSON.stringify(payload)) };",
        "  },",
        "};",
      ].join("\n"),
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: { "demo-fetch": { config: { marker: "own-marker" } } },
      extensionSecrets: { "demo-fetch": { cookie: "own-cookie" } },
    });
    expect(loaded.errors).toEqual([]);
    const plugin = loaded.fetch[0]!;
    expect(plugin.enabled).toBeTypeOf("function");
    expect(plugin.available).toBeTypeOf("function");

    const hostCtx = {
      settings: { fetch: { timeout_ms: 1 } },
      secrets: { demo: "host-secret" },
      getSecret: () => "host-secret",
      logger: { debug: () => {} },
      pluginConfig: { enabled: false, marker: "spoof" },
      pluginSecrets: { cookie: "spoof-cookie" },
    };

    expect(plugin.enabled!(hostCtx as never)).toBe(true);
    expect(plugin.available!(hostCtx as never)).toBe(true);
    const result = await plugin.fetch(new URL("https://example.com/a"), hostCtx as never);
    expect(result.ok).toBe(true);
    const payload = JSON.parse(result.bytes!.toString("utf8")) as {
      keys: string[];
      config: Record<string, unknown>;
      configFrozen: boolean;
      secrets: Record<string, string>;
      backends: string[];
      hasHost: boolean;
    };
    expect(payload.keys).toEqual(["pluginBackends", "pluginConfig", "pluginSecrets"]);
    expect(payload.config).toEqual({ enabled: true, marker: "own-marker" });
    expect(payload.configFrozen).toBe(true);
    expect(payload.secrets).toEqual({ cookie: "own-cookie" });
    expect(payload.backends).toEqual(["demo-api"]);
    expect(payload.hasHost).toBe(false);
  });
});
