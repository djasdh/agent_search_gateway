import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings, loadSettings } from "../src/settings/index.js";
import { settingsSchema } from "../src/settings/schema.js";

const ROOT = process.cwd();
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("插件缓存与账户别名设置", () => {
  it("plugin_cache 默认值、合法边界与严格校验", () => {
    expect(defaultSettings().plugin_cache).toEqual({ enabled: true, max_bytes: 67108864, max_entries: 10000 });
    expect(settingsSchema.parse({
      plugin_cache: { enabled: false, max_bytes: 1, max_entries: Number.MAX_SAFE_INTEGER },
    }).plugin_cache).toEqual({ enabled: false, max_bytes: 1, max_entries: Number.MAX_SAFE_INTEGER });
    const invalid: unknown[] = [
      null, [], "x", { bogus: 1 }, { enabled: "true" }, { max_bytes: 0 }, { max_bytes: 1.5 },
      { max_bytes: "1024" }, { max_bytes: Number.MAX_SAFE_INTEGER + 1 },
      { max_entries: -1 }, { max_entries: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const plugin_cache of invalid) {
      expect(settingsSchema.safeParse({ plugin_cache }).success, JSON.stringify(plugin_cache)).toBe(false);
    }
  });

  it("storage_account 接受 manifest id 项并拒绝非法值与 engineId 项", () => {
    const parsed = settingsSchema.parse({
      extensions: {
        "gateway.search:demo": { routing: { category: "news" } },
        "demo-fetch": { storage_account: "a".repeat(256), config: { enabled: true } },
        "one-plugin": { storage_account: "账户-A_1.2" },
      },
    });
    expect(parsed.extensions["demo-fetch"]).toMatchObject({
      storage_account: "a".repeat(256), config: { enabled: true },
    });
    expect(parsed.extensions["demo-fetch"]!.config).not.toHaveProperty("storage_account");
    expect(parsed.extensions["gateway.search:demo"]!.routing.category).toBe("news");

    const invalid: unknown[] = [
      "", " ", " leading", "trailing ", "a b", "a\tb", "a\0b", "a".repeat(257), 1, true, null, [],
    ];
    for (const storage_account of invalid) {
      expect(settingsSchema.safeParse({ extensions: { "demo-fetch": { storage_account } } }).success,
        JSON.stringify(storage_account)).toBe(false);
    }
    const engine = settingsSchema.safeParse({
      extensions: { "gateway.search:demo": { storage_account: "account-a" } },
    });
    expect(engine.success).toBe(false);
    expect(engine.error?.issues[0]?.path).toEqual(["extensions", "gateway.search:demo", "storage_account"]);
  });

  it("plugin_index 默认关闭、独立严格校验并复用 embedding 配置", () => {
    expect(defaultSettings().plugin_index).toEqual({ enabled: false });
    expect(settingsSchema.parse({}).plugin_index).toEqual({ enabled: false });
    const enabled = settingsSchema.parse({
      plugin_index: { enabled: true },
      embedding: { enabled: false, provider: "ollama", base_url: "http://127.0.0.1:11434/v1" },
      plugin_cache: { enabled: false },
    });
    expect(enabled.plugin_index).toEqual({ enabled: true });
    expect(enabled.plugin_cache.enabled).toBe(false);
    expect(enabled.embedding.provider).toBe("ollama");

    const invalid: unknown[] = [
      null, [], "x", true, { bogus: 1 }, { enabled: "true" }, { enabled: 1 },
      { enabled: true, max_bytes: 1 }, { enabled: false, bogus: true },
    ];
    for (const plugin_index of invalid) {
      expect(settingsSchema.safeParse({ plugin_index }).success, JSON.stringify(plugin_index)).toBe(false);
    }
  });

  it("gateway.yaml.example 可直接加载且 plugin_cache、plugin_index 为默认值", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "asg-plugin-cache-settings-"));
    dirs.push(dir);
    const configPath = path.join(dir, "gateway.yaml");
    copyFileSync(path.join(ROOT, "gateway.yaml.example"), configPath);
    const loaded = loadSettings({ configPath, secretsPath: path.join(dir, "secrets.yaml"), env: {} });
    expect(loaded.settings.plugin_cache).toEqual({ enabled: true, max_bytes: 67108864, max_entries: 10000 });
    expect(loaded.settings.plugin_index).toEqual({ enabled: false });
    expect(loaded.settings.embedding.provider).toBe("openai");
  });
});
