import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { parseAdapterBindings } from "../../src/extensions/bindings.js";
import { parseManifest, type ExtensionManifest } from "../../src/extensions/manifest.js";
import { AdapterError } from "../../src/extensions/repository/index.js";
import { loadSettingsFrom } from "../../src/settings/load.js";
import { settingsSchema } from "../../src/settings/schema.js";

const ENV_KEYS = [
  "ASG_BIND_TOKEN",
  "ASG_BIND_NEW_TOKEN",
  "ASG_BIND_OUTER_TOKEN",
  "ASG_BIND_INNER_TOKEN",
];
const tempDirs: string[] = [];

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function manifest(overrides: Record<string, unknown> = {}): ExtensionManifest {
  return parseManifest(
    JSON.stringify({
      id: "demo-adapter",
      name: "Demo Adapter",
      version: "1.0.0",
      api_version: 2,
      provides: [],
      entry: "index.mjs",
      services: ["mcp"],
      ...overrides,
    }),
  );
}

const VALID_YAML = [
  "search:",
  "  sources:",
  "    local_source:",
  "      type: mcp",
  "      adapter_only: true",
  "      tool: lookup",
  "      timeout_ms: 12000",
  "      transport:",
  "        type: stdio",
  "        command: /bin/true",
  "extensions:",
  "  demo-adapter:",
  "    mcp_sources:",
  "      - local_source",
  "",
].join("\n");

function configError(run: () => unknown): AdapterError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AdapterError);
    return error as AdapterError;
  }
  throw new Error("预期抛出配置错误");
}

describe("parseAdapterBindings", () => {
  it("解析私有来源并通过 bindings 完整替换 transport", () => {
    const parsed = parseAdapterBindings(VALID_YAML, manifest());
    expect(parsed.mcpSources).toEqual(["local_source"]);
    expect(parsed.sources.local_source).toMatchObject({
      type: "mcp",
      adapter_only: true,
      tool: "lookup",
      timeout_ms: 12000,
      transport: { type: "stdio", command: "/bin/true" },
    });

    const overridden = parseAdapterBindings(VALID_YAML, manifest(), {
      local_source: {
        transport: {
          type: "http",
          url: "https://example.test/mcp",
          headers: { Authorization: "Bearer token" },
        },
      },
    });
    expect(overridden.sources.local_source).toEqual({
      type: "mcp",
      adapter_only: true,
      tool: "lookup",
      timeout_ms: 12000,
      transport: {
        type: "http",
        url: "https://example.test/mcp",
        headers: { Authorization: "Bearer token" },
      },
    });
  });

  it("拒绝空配置、顶层未知字段与缺失 mcp 服务", () => {
    const cases: Array<[string, ExtensionManifest, string]> = [
      ["", manifest(), "非空映射"],
      ["search: {}\n", manifest(), "非空"],
      [`${VALID_YAML}extra: true\n`, manifest(), "顶层字段"],
      [VALID_YAML, manifest({ services: [] }), "mcp"],
    ];
    for (const [text, item, token] of cases) {
      const error = configError(() => parseAdapterBindings(text, item));
      expect(error.code).toBe("ADAPTER_CONFIG_INVALID");
      expect(error.message).toContain(token);
    }
  });

  it("拒绝非 adapter_only、空或非法引用 mcp_sources 与普通搜索源字段", () => {
    const badTransport = VALID_YAML.replace("adapter_only: true", "adapter_only: false");
    expect(configError(() => parseAdapterBindings(badTransport, manifest())).code).toBe(
      "ADAPTER_CONFIG_INVALID",
    );

    const withCategories = VALID_YAML.replace(
      "      tool: lookup",
      "      tool: lookup\n      categories: [general]",
    );
    expect(configError(() => parseAdapterBindings(withCategories, manifest())).message).toContain(
      "categories",
    );

    const unknownRef = VALID_YAML.replace("      - local_source", "      - missing_source");
    expect(configError(() => parseAdapterBindings(unknownRef, manifest())).message).toContain(
      "missing_source",
    );

    const duplicateRef = VALID_YAML.replace(
      "      - local_source",
      "      - local_source\n      - local_source",
    );
    expect(configError(() => parseAdapterBindings(duplicateRef, manifest())).message).toContain(
      "重复",
    );

    const emptyRef = VALID_YAML.replace(
      "    mcp_sources:\n      - local_source",
      "    mcp_sources: []",
    );
    expect(configError(() => parseAdapterBindings(emptyRef, manifest())).message).toContain(
      "mcp_sources",
    );
  });

  it("拒绝未知来源、未知覆盖字段与不完整传输覆盖", () => {
    const unknownSource = configError(() =>
      parseAdapterBindings(VALID_YAML, manifest(), {
        other_source: { transport: { type: "http", url: "https://example.test/mcp" } },
      }),
    );
    expect(unknownSource.code).toBe("ADAPTER_CONFIG_INVALID");

    const extraField = configError(() =>
      parseAdapterBindings(VALID_YAML, manifest(), {
        local_source: {
          transport: { type: "http", url: "https://example.test/mcp" },
          tool: "other",
        },
      }),
    );
    expect(extraField.message).toContain("transport");

    const partialTransport = configError(() =>
      parseAdapterBindings(VALID_YAML, manifest(), {
        local_source: { transport: { type: "stdio" } },
      }),
    );
    expect(partialTransport.code).toBe("ADAPTER_CONFIG_INVALID");
  });

  it("settings schema 接受 bindings 覆盖并拒绝未知字段", () => {
    const ok = settingsSchema.safeParse({
      extensions: {
        "demo-adapter": {
          bindings: {
            local_source: {
              transport: { type: "stdio", command: "/usr/bin/env", args: ["node"] },
            },
          },
        },
      },
    });
    expect(ok.success).toBe(true);

    const bad = settingsSchema.safeParse({
      extensions: {
        "demo-adapter": {
          bindings: {
            local_source: {
              transport: { type: "stdio", command: "/bin/true" },
              extra: true,
            },
          },
        },
      },
    });
    expect(bad.success).toBe(false);
  });

  it("解析生效 transport 的 env 占位，并记录覆盖替换前后的依赖", () => {
    process.env.ASG_BIND_TOKEN = "resolved-package-token";
    process.env.ASG_BIND_NEW_TOKEN = "resolved-override-token";
    const yaml = [
      "search:",
      "  sources:",
      "    local_source:",
      "      type: mcp",
      "      adapter_only: true",
      "      tool: lookup",
      "      transport:",
      "        type: http",
      "        url: https://old.example.test/mcp",
      "        headers:",
      "          Authorization: env:ASG_BIND_TOKEN",
      "extensions:",
      "  demo-adapter:",
      "    mcp_sources: [local_source]",
      "",
    ].join("\n");
    const declared = parseAdapterBindings(yaml, manifest());
    expect(declared.sources.local_source.transport).toMatchObject({
      type: "http",
      headers: { Authorization: "resolved-package-token" },
    });
    expect(declared.requirements).toMatchObject({
      credentials: ["ASG_BIND_TOKEN"],
      replacedCredentials: [],
    });

    const overridden = parseAdapterBindings(yaml, manifest(), {
      local_source: {
        transport: {
          type: "http",
          url: "https://new.example.test/mcp",
          headers: { "X-New": "env:ASG_BIND_NEW_TOKEN" },
        },
      },
    });
    expect(overridden.sources.local_source.transport).toEqual({
      type: "http",
      url: "https://new.example.test/mcp",
      headers: { "X-New": "resolved-override-token" },
    });
    expect(overridden.requirements).toMatchObject({
      credentials: ["ASG_BIND_NEW_TOKEN"],
      replacedCredentials: ["ASG_BIND_TOKEN"],
    });
  });

  it("settings.load 不重复解析 bindings，由 parseAdapterBindings 统一解析一次", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-bind-load-"));
    tempDirs.push(dir);
    const configPath = path.join(dir, "gateway.yaml");
    fs.writeFileSync(
      configPath,
      stringifyYaml({
        extensions: {
          "demo-adapter": {
            bindings: {
              local_source: {
                transport: {
                  type: "http",
                  url: "https://example.test/mcp",
                  headers: { Authorization: "env:ASG_BIND_OUTER_TOKEN" },
                },
              },
            },
          },
        },
      }),
      "utf8",
    );
    const env = {
      ...process.env,
      ASG_BIND_OUTER_TOKEN: "env:ASG_BIND_INNER_TOKEN",
      ASG_BIND_INNER_TOKEN: "wrong-double-resolved",
    };
    const loaded = loadSettingsFrom(configPath, path.join(dir, "secrets.yaml"), env);
    const binding = loaded.settings.extensions["demo-adapter"]?.bindings?.local_source;
    expect(binding?.transport).toMatchObject({
      type: "http",
      headers: { Authorization: "env:ASG_BIND_OUTER_TOKEN" },
    });
    const parsed = parseAdapterBindings(
      VALID_YAML,
      manifest(),
      loaded.settings.extensions["demo-adapter"]?.bindings,
      env,
    );
    expect(parsed.sources.local_source.transport).toMatchObject({
      type: "http",
      headers: { Authorization: "env:ASG_BIND_INNER_TOKEN" },
    });
  });
});
