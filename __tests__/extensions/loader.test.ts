import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EngineProvider, SourceCapability } from "../../src/engines/provider.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../../src/engines/registry.js";
import { buildSourceCatalog } from "../../src/engines/source-catalog.js";
import type { Logger } from "../../src/logger.js";
import { extensionsDir, loadExtensions } from "../../src/extensions/loader.js";
import { backendInstallDir, extensionDataDir } from "../../src/extensions/paths.js";
import { createFetchProviderRegistry } from "../../src/fetch/plugins/index.js";

const tempDirs: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-extensions-loader-"));
  tempDirs.push(dir);
  return dir;
}

function writeExtension(
  root: string,
  dirName: string,
  manifest: Record<string, unknown>,
  entryText: string,
  entryName = "index.mjs",
): string {
  const dir = path.join(extensionsDir(root), dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "asg-extension.json"), JSON.stringify(manifest), "utf8");
  fs.writeFileSync(path.join(dir, entryName), entryText, "utf8");
  return dir;
}

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "demo-fetch",
    name: "Demo Fetch",
    version: "1.0.0",
    api_version: 2,
    provides: ["fetch"],
    entry: "index.mjs",
    ...overrides,
  };
}

const FETCH_ENTRY = [
  "export const fetch = {",
  '  platform: "example",',
  '  capabilities: [{ name: "page" }],',
  "  match: (url) => url.hostname === 'example.com',",
  "  async fetch() { return { ok: true, status: 200 }; },",
  "};",
  "",
].join("\n");

const ENGINE_ENTRY = [
  "export const engine = {",
  '  id: "gateway.search:demo",',
  '  group: "gateway.search",',
  '  name: "demo",',
  '  kind: "gateway",',
  '  displayName: "Demo 搜索",',
  "  capabilities: () => [",
  "    { category: 'demo', own: true, requiresQuery: true },",
  "    { category: 'demo_hot', own: true, requiresQuery: false },",
  "  ],",
  "  available: () => true,",
  "  runtime: {",
  '    kind: "search",',
  "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
  "  },",
  "};",
  "",
].join("\n");

/** 失败消息只回传非敏感字段与私有密钥的布尔校验，不携带密钥原值。 */
const CONTEXT_PROBE_ENGINE_ENTRY = [
  "export const engine = {",
  '  id: "gateway.search:demo",',
  '  group: "gateway.search",',
  '  name: "demo",',
  '  kind: "gateway",',
  '  displayName: "Demo",',
  "  capabilities: () => [{ category: 'demo', own: true, requiresQuery: true }],",
  "  available: () => true,",
  "  runtime: {",
  '    kind: "search",',
  "    search: async (query, options, ctx) => ({",
  "      ok: false,",
  "      error: {",
  "        kind: 'api',",
  "        message: JSON.stringify({",
  "          config: ctx.pluginConfig ?? null,",
  "          configFrozen: ctx.pluginConfig ? Object.isFrozen(ctx.pluginConfig) : null,",
  "          nestedFrozen: ctx.pluginConfig?.nested",
  "            ? Object.isFrozen(ctx.pluginConfig.nested)",
  "            : null,",
  "          secretKeys: ctx.pluginSecrets ? Object.keys(ctx.pluginSecrets).sort() : null,",
  "          secretCookieMatches: ctx.pluginSecrets?.cookie === 'manifest-value',",
  "          secretsFrozen: ctx.pluginSecrets ? Object.isFrozen(ctx.pluginSecrets) : null,",
  "          hostConfig: ctx.config ?? null,",
  "          hostSecrets: ctx.secrets ?? null,",
  "          files: ctx.files",
  "            ? {",
  "                get: typeof ctx.files.get === 'function',",
  "                openReadStream: typeof ctx.files.openReadStream === 'function',",
  "              }",
  "            : null,",
  "          query,",
  "          categories: options?.categories ?? null,",
  "          recallLimit: options?.recallLimit ?? null,",
  "        }),",
  "      },",
  "      latencyMs: 0,",
  "    }),",
  "  },",
  "};",
  "",
].join("\n");

const CONFIG_FETCH_ENTRY = [
  "export const fetch = {",
  '  platform: "example",',
  '  capabilities: [{ name: "page" }],',
  "  match: (url) => url.hostname === 'example.com',",
  "  enabled: (ctx) => ctx.pluginConfig?.disabled !== true,",
  "  available: (ctx) => ctx.pluginConfig?.maintenance !== true,",
  "  async fetch(url, ctx) {",
  "    return {",
  "      ok: true,",
  "      status: 200,",
  "      finalUrl: `https://example.com/${ctx.pluginConfig?.marker ?? 'none'}/${ctx.pluginSecrets?.cookie ?? 'none'}`,",
  "    };",
  "  },",
  "};",
  "",
].join("\n");

/** 显式报告 pluginConfig 是否为 undefined；不声明 available，用于确认不会被凭空补上。 */
const ABSENCE_FETCH_ENTRY = [
  "export const fetch = {",
  '  platform: "example",',
  "  match: () => true,",
  "  enabled: (ctx) => ctx.pluginConfig === undefined,",
  "  async fetch(url, ctx) {",
  '    return { ok: true, status: 200, finalUrl: String(ctx.pluginConfig) };',
  "  },",
  "};",
  "",
].join("\n");

function fetchMetadataEntry(fields: readonly string[]): string {
  return [
    "export const fetch = {",
    '  platform: "example",',
    ...fields,
    "  match: () => true,",
    "  async fetch() { return { ok: true, status: 200 }; },",
    "};",
    "",
  ].join("\n");
}

interface ContextProbe {
  config: unknown;
  configFrozen: boolean | null;
  nestedFrozen: boolean | null;
  secretKeys: string[] | null;
  secretCookieMatches: boolean;
  secretsFrozen: boolean | null;
  hostConfig: unknown;
  hostSecrets: unknown;
  files: { get: boolean; openReadStream: boolean } | null;
  query: string;
  categories: string[] | null;
  recallLimit: number | null;
}

/** 调用被包装的 search runtime，读回宿主注入的配置/密钥与上下文隔离结果。 */
async function readContextProbe(provider: EngineProvider, query = "q"): Promise<ContextProbe> {
  const runtime = provider.runtime;
  if (runtime?.kind !== "search") throw new Error("expected search runtime");
  const files = {
    get: () => undefined,
    openReadStream: () => undefined,
  };
  const result = await runtime.search(
    query,
    { categories: ["demo"], recallLimit: 10, signal: new AbortController().signal },
    {
      config: { search: { builtin: { leak: true } } },
      secrets: { search: { leak: { api_key: "host-secret" } } },
      files,
    },
  );
  if (result.ok) throw new Error("expected probe failure");
  return JSON.parse(result.error.message) as ContextProbe;
}


function fakeLogger(warnings: string[]): Logger {
  return {
    debug: () => {},
    info: () => {},
    warn: (message: string) => warnings.push(message),
    error: () => {},
    close: () => {},
  } as unknown as Logger;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("加载 fetch 扩展", () => {
  it("读取命名导出并用 manifest 覆盖身份元数据", async () => {
    const root = tempRoot();
    writeExtension(root, "demo-fetch", manifest(), FETCH_ENTRY);

    const loaded = await loadExtensions(root);

    expect(loaded.errors).toEqual([]);
    expect(loaded.engines).toEqual([]);
    expect(loaded.fetch).toHaveLength(1);
    const plugin = loaded.fetch[0]!;
    expect(plugin).toMatchObject({
      id: "demo-fetch",
      name: "demo-fetch",
      displayName: "Demo Fetch",
      platform: "example",
      capabilities: [{ name: "page" }],
    });
    expect(plugin.match(new URL("https://example.com/a"))).toBe(true);
    expect(plugin.match(new URL("https://other.com/a"))).toBe(false);
    await expect(plugin.fetch(new URL("https://example.com/a"), {} as never)).resolves.toMatchObject({
      ok: true,
    });
  });

  it("platform 缺省回落到 manifest.id", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-fetch",
      manifest(),
      ["export const fetch = {", "  match: () => true,", "  async fetch() { return { ok: true }; },", "};"].join(
        "\n",
      ),
    );

    const loaded = await loadExtensions(root);
    expect(loaded.fetch[0]!.platform).toBe("demo-fetch");
    expect(loaded.fetch[0]!.capabilities).toEqual([]);
  });
});

describe("加载 search 扩展", () => {
  it("读取 engine 导出并用于引擎注册表", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      ENGINE_ENTRY,
    );

    const loaded = await loadExtensions(root);

    expect(loaded.errors).toEqual([]);
    expect(loaded.fetch).toEqual([]);
    expect(loaded.engines).toHaveLength(1);
    expect(loaded.engines[0]).toMatchObject({
      id: "gateway.search:demo",
      group: "gateway.search",
      name: "demo",
      kind: "gateway",
      displayName: "Demo 搜索",
    });
    expect(loaded.engines[0]!.runtime?.kind).toBe("search");
  });

  it("search provider 的 pluginId 固定为 manifest id，不被入口导出覆盖", async () => {
    const root = tempRoot();
    const entry = ENGINE_ENTRY.replace(
      '  group: "gateway.search",',
      '  pluginId: "forged-id",\n  group: "gateway.search",',
    );
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      entry,
    );

    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    expect(loaded.engines[0]!.pluginId).toBe("demo-search");
  });

  it("同一插件可同时提供 fetch 与 search", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-both",
      manifest({ id: "demo-both", name: "Demo Both", provides: ["search", "fetch"] }),
      `${FETCH_ENTRY}\n${ENGINE_ENTRY}`,
    );

    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    expect(loaded.fetch.map((plugin) => plugin.id)).toEqual(["demo-both"]);
    expect(loaded.engines.map((engine) => engine.id)).toEqual(["gateway.search:demo"]);
  });
});

describe("坏包隔离与校验", () => {
  it("单个插件失败只记录 error，不影响其它插件", async () => {
    const root = tempRoot();
    writeExtension(root, "good-fetch", manifest({ id: "good-fetch" }), FETCH_ENTRY);
    writeExtension(root, "broken", manifest({ id: "broken" }), "export const fetch = {};\n");

    const warnings: string[] = [];
    const loaded = await loadExtensions(root, { logger: fakeLogger(warnings) });

    expect(loaded.fetch.map((plugin) => plugin.id)).toEqual(["good-fetch"]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]).toMatchObject({
      id: "broken",
      error: expect.stringContaining("match / fetch"),
    });
    expect(warnings[0]).toContain("broken");
  });

  it("目录名与 manifest.id 不一致时跳过", async () => {
    const root = tempRoot();
    writeExtension(root, "wrong-dir", manifest({ id: "demo-fetch" }), FETCH_ENTRY);

    const loaded = await loadExtensions(root);
    expect(loaded.fetch).toEqual([]);
    expect(loaded.errors[0]).toMatchObject({
      id: "wrong-dir",
      error: expect.stringContaining("目录名"),
    });
  });

  it("asg-extension.json 的 api_version 不是 2 时跳过并记录 error", async () => {
    for (const apiVersion of [1, 3]) {
      const root = tempRoot();
      writeExtension(root, "demo-fetch", manifest({ api_version: apiVersion }), FETCH_ENTRY);

      const loaded = await loadExtensions(root);
      expect(loaded.fetch).toEqual([]);
      expect(loaded.errors[0]).toMatchObject({
        id: "demo-fetch",
        error: expect.stringContaining("api_version: 2"),
      });
      expect(loaded.errors[0]!.error).toContain("asg-extension.json");
    }
  });

  it("多个 V2 扩展同时加载", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-v2",
      manifest({
        id: "demo-v2",
        backends: [
          {
            id: "demo-api",
            name: "Demo API",
            description: "示例后端",
            aliases: ["demo_old"],
          },
        ],
      }),
      FETCH_ENTRY,
    );
    writeExtension(root, "demo-v1", manifest({ id: "demo-v1" }), FETCH_ENTRY);

    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    expect(loaded.fetch.map((plugin) => plugin.id)).toEqual(["demo-v1", "demo-v2"]);
  });

  it("只有 asg-plugin.json 时产生可操作的升级错误", async () => {
    const root = tempRoot();
    const dir = path.join(extensionsDir(root), "demo-v1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "asg-plugin.json"),
      JSON.stringify({ ...manifest(), api_version: 1 }),
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "index.mjs"), FETCH_ENTRY, "utf8");

    const loaded = await loadExtensions(root);
    expect(loaded.fetch).toEqual([]);
    expect(loaded.errors).toEqual([
      {
        id: "demo-v1",
        error: expect.stringContaining("未找到 asg-extension.json"),
      },
    ]);
    expect(loaded.errors[0]!.error).toContain("请执行 asg extensions install");
  });

  it("缺少 manifest / 条目导入失败时只记录对应错误", async () => {
    const root = tempRoot();
    const missing = path.join(extensionsDir(root), "no-manifest");
    fs.mkdirSync(missing, { recursive: true });
    writeExtension(root, "import-fails", manifest({ id: "import-fails" }), FETCH_ENTRY);

    const warnings: string[] = [];
    const loaded = await loadExtensions(root, {
      logger: fakeLogger(warnings),
      importModule: async (url) => {
        if (url.includes("import-fails")) throw new Error("boom");
        return import(url);
      },
    });

    expect(loaded.fetch).toEqual([]);
    expect(loaded.errors).toEqual([
      { id: "import-fails", error: expect.stringContaining("boom") },
      { id: "no-manifest", error: expect.stringContaining("asg-extension.json") },
    ]);
    expect(warnings).toHaveLength(2);
  });

  it("search 导出缺少 runtime 时跳过", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "bad-engine",
      manifest({ id: "bad-engine", provides: ["search"] }),
      [
        "export const engine = {",
        '  id: "gateway.search:bad",',
        '  group: "gateway.search",',
        '  name: "bad",',
        "};",
      ].join("\n"),
    );

    const loaded = await loadExtensions(root);
    expect(loaded.engines).toEqual([]);
    expect(loaded.errors[0]!.error).toContain("runtime");
  });

  it("扩展目录不存在时返回空结果", async () => {
    const loaded = await loadExtensions(tempRoot());
    expect(loaded).toEqual({ fetch: [], engines: [], objects: new Map(), errors: [] });
  });
});

describe("V2 外部依赖与 engine.id 边界", () => {
  it("search 引擎的 requiresV2 只接受私有 secret 与自有 config 路径", async () => {
    const root = tempRoot();
    const badRequirements = [
      "secrets.search.deepseek.api_key",
      "searxng.engines.mojeek.api_key",
      "config:search.weibo.enabled",
      "config:extensions.other.config.enabled",
      "config:extensions.demo-search.search.enabled",
      "secret:",
      "secret:bad.name",
    ];
    writeExtension(root, "good-fetch", manifest({ id: "good-fetch" }), FETCH_ENTRY);
    for (const [index, requirement] of badRequirements.entries()) {
      const id = `bad-engine-${index}`;
      const entry = ENGINE_ENTRY.replace(
        '  kind: "gateway",',
        `  kind: "gateway",\n  requiresV2: [${JSON.stringify(requirement)}],`,
      );
      writeExtension(root, id, manifest({ id, name: "Bad", provides: ["search"] }), entry);
    }

    const loaded = await loadExtensions(root);
    expect(loaded.fetch.map((plugin) => plugin.id)).toEqual(["good-fetch"]);
    expect(loaded.engines).toEqual([]);
    expect(loaded.errors).toHaveLength(badRequirements.length);
    for (const [index, requirement] of badRequirements.entries()) {
      expect(loaded.errors.find((item) => item.id === `bad-engine-${index}`)?.error).toContain(
        requirement,
      );
    }
  });

  it("接受带点号 manifest id 的自有 config: 依赖与私有 secret: 依赖", async () => {
    const root = tempRoot();
    const entry = ENGINE_ENTRY.replace(
      '  kind: "gateway",',
      [
        '  kind: "gateway",',
        '  requiresV2: ["secret:cookie", "config:extensions.demo.plugin.config.ready"],',
      ].join("\n"),
    );
    writeExtension(
      root,
      "demo.plugin",
      manifest({ id: "demo.plugin", name: "Demo", provides: ["search"] }),
      entry,
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: { "demo.plugin": { config: { ready: true } } },
      extensionSecrets: { "demo.plugin": { cookie: "secret-value" } },
    });
    expect(loaded.errors).toEqual([]);
    expect(loaded.engines[0]!.requires).toEqual([
      "secret:cookie",
      "config:extensions.demo.plugin.config.ready",
    ]);
    expect(loaded.engines[0]!.available({ config: {}, secrets: {} })).toBe(true);
  });

  it("engine.id 必须等于 group:name，不能用其它组或后缀绕过限定", async () => {
    const root = tempRoot();
    const wrongGroup = ENGINE_ENTRY.replace(
      '  id: "gateway.search:demo",',
      '  id: "gateway.reverse_image:demo",',
    );
    const wrongName = ENGINE_ENTRY.replace(
      '  id: "gateway.search:demo",',
      '  id: "gateway.search:other",',
    );
    writeExtension(
      root,
      "bad-id-group",
      manifest({ id: "bad-id-group", provides: ["search"] }),
      wrongGroup,
    );
    writeExtension(
      root,
      "bad-id-name",
      manifest({ id: "bad-id-name", provides: ["search"] }),
      wrongName,
    );

    const loaded = await loadExtensions(root);
    expect(loaded.engines).toEqual([]);
    expect(loaded.errors).toHaveLength(2);
    for (const item of loaded.errors) {
      expect(item.error).toContain("engine.id");
      expect(item.error).toContain("group:name");
    }
  });
});

describe("外部插件注册", () => {
  it("加载官方 id 后注册到 fetch 注册表", async () => {
    const root = tempRoot();
    writeExtension(root, "bilibili", manifest({ id: "bilibili", name: "外部 B 站" }), FETCH_ENTRY);

    const loaded = await loadExtensions(root);
    expect(loaded.fetch.map((plugin) => plugin.id)).toEqual(["bilibili"]);

    const registry = createFetchProviderRegistry(loaded.fetch);
    expect(registry.list().map((plugin) => plugin.id)).toEqual(["bilibili"]);
    const matched = registry.find(new URL("https://example.com/a"), {} as never);
    expect(matched?.id).toBe("bilibili");
    expect(matched?.displayName).toBe("外部 B 站");
  });
});

describe("扩展配置覆盖（类别重绑定 / 上下文隔离 / secret）", () => {
  const ctx = { config: {}, secrets: {} } as const;

  it("图片路由覆盖进入共享原生类别，热榜仍为自有类别", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", provides: ["search"] }),
      ENGINE_ENTRY,
    );
    const id = "gateway.search:demo";
    const loaded = await loadExtensions(root, {
      extensionConfig: { [id]: { routing: { category: "images", hot_category: "demo_hot" } } },
    });
    setExternalEngineProviders(loaded.engines);
    try {
      const catalog = buildSourceCatalog(ctx);
      expect(catalog.byId.get(id)?.capabilities).toMatchObject([
        { category: "images", own: false, requiresQuery: true },
        { category: "demo_hot", own: true, requiresQuery: false },
      ]);
      expect(catalog.conflicts.filter((item) => item.sources.includes(id))).toEqual([]);
    } finally {
      resetExternalEngineProvidersForTests();
    }
  });

  it("路由覆盖不凭空生成未声明能力", async () => {
    const root = tempRoot();
    const entry = [
      "export const engine = {",
      '  id: "gateway.search:demo",',
      '  group: "gateway.search",',
      '  name: "demo",',
      '  kind: "gateway",',
      '  displayName: "Demo",',
      "  capabilities: () => [{ category: 'demo', own: true, requiresQuery: true }],",
      "  available: () => true,",
      "  runtime: {",
      '    kind: "search",',
      "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
      "  },",
      "};",
      "",
    ].join("\n");
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      entry,
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "gateway.search:demo": { routing: { category: "news", hot_category: "news_hot" } },
      },
    });
    const capabilities = loaded.engines[0]!.capabilities!(ctx);
    expect(capabilities).toEqual([
      { category: "news", own: undefined, requiresQuery: true },
    ]);
  });

  it("pluginSecrets 注入到插件 capabilities / search", async () => {
    const root = tempRoot();
    const entry = [
      "export const engine = {",
      '  id: "gateway.search:demo",',
      '  group: "gateway.search",',
      '  name: "demo",',
      '  kind: "gateway",',
      '  displayName: "Demo",',
      "  capabilities: (ctx) => [{",
      "    category: 'demo', own: true, requiresQuery: true,",
      "    recall: { mode: 'count', defaultLimit: ctx.pluginSecrets?.cookie ? 7 : 1 },",
      "  }],",
      "  available: () => true,",
      "  runtime: {",
      '    kind: "search",',
      "    search: async (query, options, ctx) => ({",
      "      ok: false,",
      "      error: { kind: 'api', message: ctx.pluginSecrets?.cookie ? 'yes' : 'no' },",
      "      latencyMs: 0,",
      "    }),",
      "  },",
      "};",
      "",
    ].join("\n");
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      entry,
    );

    const loaded = await loadExtensions(root, {
      extensionSecrets: { "demo-search": { cookie: "env:DEMO_COOKIE" } },
      env: { DEMO_COOKIE: "cookie-value" },
    });
    expect(loaded.engines[0]!.capabilities!(ctx)[0]!.recall).toEqual({
      mode: "count",
      defaultLimit: 7,
    });
    const runtime = loaded.engines[0]!.runtime!;
    if (runtime.kind !== "search") throw new Error("expected search runtime");
    const result = await runtime.search(
      "q",
      { categories: [], signal: new AbortController().signal },
      ctx,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toBe("yes");

    const missing = await loadExtensions(root, {
      extensionSecrets: { "demo-search": { cookie: "env:DEMO_COOKIE" } },
      env: {},
    });
    expect(missing.engines[0]!.capabilities!(ctx)[0]!.recall).toEqual({
      mode: "count",
      defaultLimit: 1,
    });
  });

  it("secret: 依赖缺失时 available=false，含 env: 解析", async () => {
    const root = tempRoot();
    const entry = [
      "export const engine = {",
      '  id: "gateway.search:demo",',
      '  group: "gateway.search",',
      '  name: "demo",',
      '  kind: "gateway",',
      '  displayName: "Demo",',
      "  capabilities: () => [{ category: 'demo', own: true, requiresQuery: true }],",
      "  available: () => true,",
      '  requiresV2: ["secret:cookie"],',
      "  runtime: {",
      '    kind: "search",',
      "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
      "  },",
      "};",
      "",
    ].join("\n");
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      entry,
    );

    const missing = await loadExtensions(root);
    expect(missing.engines[0]!.available(ctx)).toBe(false);

    const unresolved = await loadExtensions(root, {
      extensionSecrets: { "demo-search": { cookie: "env:DEMO_COOKIE" } },
      env: {},
    });
    expect(unresolved.engines[0]!.available(ctx)).toBe(false);

    const satisfied = await loadExtensions(root, {
      extensionSecrets: { "demo-search": { cookie: "env:DEMO_COOKIE" } },
      env: { DEMO_COOKIE: "cookie-value" },
    });
    expect(satisfied.engines[0]!.available(ctx)).toBe(true);
  });

  it("未配置扩展时不改变插件默认行为，不依赖旧 routing / plan", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      ENGINE_ENTRY,
    );

    const loaded = await loadExtensions(root);
    const provider = loaded.engines[0]!;
    expect(provider.capabilities(ctx).map((cap) => cap.category)).toEqual(["demo", "demo_hot"]);
    expect("routing" in provider).toBe(false);
    const runtime = provider.runtime!;
    if (runtime.kind !== "search") throw new Error("expected search runtime");
    expect("plan" in runtime).toBe(false);
    await expect(
      runtime.search(
        "q",
        { categories: [], signal: new AbortController().signal },
        ctx,
      ),
    ).resolves.toMatchObject({ ok: false });
  });

  it("普通文本搜索只透传请求 options，不泄漏宿主 config / secrets / files", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      CONTEXT_PROBE_ENGINE_ENTRY,
    );

    const loaded = await loadExtensions(root);
    const probe = await readContextProbe(loaded.engines[0]!);
    expect(probe.hostConfig).toEqual({});
    expect(probe.hostSecrets).toEqual({});
    expect(probe.files).toBeNull();
    expect(probe.query).toBe("q");
    expect(probe.categories).toEqual(["demo"]);
    expect(probe.recallLimit).toBe(10);
  });

  it("普通搜索查询形如 file@ 引用时也不获得临时文件读取权", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      CONTEXT_PROBE_ENGINE_ENTRY,
    );

    const loaded = await loadExtensions(root);
    const probe = await readContextProbe(loaded.engines[0]!, "file@abcdef");
    expect(probe.files).toBeNull();
    expect(probe.query).toBe("file@abcdef");
  });

  it("反图 URL 查询不注入额外文件视图，也不泄漏宿主引用内容", async () => {
    const root = tempRoot();
    const entry = CONTEXT_PROBE_ENGINE_ENTRY
      .replaceAll("gateway.search", "gateway.reverse_image")
      .replace('runtime: {\n    kind: "search",', 'runtime: {\n    kind: "reverse_image",');
    writeExtension(
      root,
      "demo-image",
      manifest({ id: "demo-image", name: "Demo 图搜", provides: ["search"] }),
      entry,
    );

    const loaded = await loadExtensions(root);
    const provider = loaded.engines[0]!;
    expect(provider.runtime!.kind).toBe("reverse_image");
    const runtime = provider.runtime!;
    const result = await runtime.search(
      "https://example.com/a.jpg",
      { categories: ["demo"], signal: new AbortController().signal },
      { config: {}, secrets: {}, files: { get: () => undefined, openReadStream: () => undefined } },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const probe = JSON.parse(result.error.message) as ContextProbe;
    expect(probe.files).toBeNull();
    expect(probe.hostConfig).toEqual({});
  });

  it("反图 file@ 输入获得仅授权当前引用的只读文件视图", async () => {
    const root = tempRoot();
    const entry = CONTEXT_PROBE_ENGINE_ENTRY
      .replaceAll("gateway.search", "gateway.reverse_image")
      .replace('runtime: {\n    kind: "search",', 'runtime: {\n    kind: "reverse_image",');
    writeExtension(
      root,
      "demo-image",
      manifest({ id: "demo-image", name: "Demo 图搜", provides: ["search"] }),
      entry,
    );

    const loaded = await loadExtensions(root);
    const runtime = loaded.engines[0]!.runtime!;
    const result = await runtime.search(
      "file@abcdef",
      { categories: ["demo"], signal: new AbortController().signal },
      { config: {}, secrets: {}, files: { get: () => undefined, openReadStream: () => undefined } },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const probe = JSON.parse(result.error.message) as ContextProbe;
    expect(probe.files).toEqual({ get: true, openReadStream: true });
    expect(probe.hostConfig).toEqual({});
  });

  it("防御性忽略非对象的扩展配置", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      ENGINE_ENTRY,
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: { "gateway.search:demo": "not-an-object" } as never,
      extensionSecrets: { "gateway.search:demo": ["nope"] } as never,
    });
    expect(loaded.engines[0]!.capabilities(ctx).map((cap) => cap.category)).toEqual([
      "demo",
      "demo_hot",
    ]);
  });

  it("图搜源的 capabilities 不受 extensions.routing 影响", async () => {
    const root = tempRoot();
    const entry = [
      "export const engine = {",
      '  id: "gateway.reverse_image:demo",',
      '  group: "gateway.reverse_image",',
      '  name: "demo",',
      '  kind: "gateway",',
      '  displayName: "Demo 图搜",',
      "  capabilities: () => [{ category: 'search_by_image', own: false, requiresQuery: false }],",
      "  available: () => true,",
      "  runtime: {",
      '    kind: "reverse_image",',
      "    search: async () => ({ ok: true, results: [], latencyMs: 0 }),",
      "  },",
      "};",
      "",
    ].join("\n");
    writeExtension(
      root,
      "demo-image",
      manifest({ id: "demo-image", name: "Demo 图搜", provides: ["search"] }),
      entry,
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "gateway.reverse_image:demo": { routing: { category: "news" } },
      },
    });
    expect(loaded.engines[0]!.capabilities(ctx).map((cap) => cap.category)).toEqual([
      "search_by_image",
    ]);
  });
});

describe("扩展私有配置（manifest.config_schema）", () => {
  const ctx = { config: {}, secrets: {} } as const;

  const SEARCH_SCHEMA = {
    type: "object",
    properties: {
      limit: { type: "integer", default: 5 },
      label: { type: "string", default: "default" },
    },
  };

  function writeSearchPlugin(
    root: string,
    schema?: Record<string, unknown>,
    entry = CONTEXT_PROBE_ENGINE_ENTRY,
  ): void {
    writeExtension(
      root,
      "demo-search",
      manifest({
        id: "demo-search",
        name: "Demo 搜索",
        provides: ["search"],
        ...(schema === undefined ? {} : { config_schema: schema }),
      }),
      entry,
    );
  }

  it("未配置 config 时注入补齐默认值的 pluginConfig", async () => {
    const root = tempRoot();
    writeSearchPlugin(root, SEARCH_SCHEMA);

    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);

    const probe = await readContextProbe(loaded.engines[0]!);
    expect(probe.config).toEqual({ limit: 5, label: "default" });
    expect(probe.configFrozen).toBe(true);
    expect(loaded.engines[0]!.runtime!.kind).toBe("search");
  });

  it("用户配置覆盖 schema 默认值", async () => {
    const root = tempRoot();
    writeSearchPlugin(root, SEARCH_SCHEMA);

    const loaded = await loadExtensions(root, {
      extensionConfig: { "demo-search": { config: { limit: 9 } } },
    });

    const probe = await readContextProbe(loaded.engines[0]!);
    expect(probe.config).toEqual({ limit: 9, label: "default" });
  });

  it("配置非法时跳过插件并记录字段名", async () => {
    const root = tempRoot();
    writeSearchPlugin(root, SEARCH_SCHEMA);

    let imported = false;
    const loaded = await loadExtensions(root, {
      extensionConfig: { "demo-search": { config: { limit: "not-a-number" } } },
      importModule: async (url) => {
        imported = true;
        return import(url);
      },
    });

    expect(imported).toBe(false);
    expect(loaded.engines).toEqual([]);
    expect(loaded.fetch).toEqual([]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]).toMatchObject({
      id: "demo-search",
      error: expect.stringContaining("插件配置无效"),
    });
    expect(loaded.errors[0]!.error).toContain("limit");
  });

  it("未声明 schema 但有 config 时原样透传", async () => {
    const root = tempRoot();
    writeSearchPlugin(root);

    const raw = { nested: { a: 1 }, list: [1, 2, 3] };
    const loaded = await loadExtensions(root, {
      extensionConfig: { "demo-search": { config: raw } },
    });

    const probe = await readContextProbe(loaded.engines[0]!);
    expect(probe.config).toEqual(raw);
    expect(probe.configFrozen).toBe(true);
    expect(probe.nestedFrozen).toBe(true);
  });

  it("只在 engineId 下写 config 时插件拿不到", async () => {
    const root = tempRoot();
    writeSearchPlugin(root);

    const loaded = await loadExtensions(root, {
      extensionConfig: { "gateway.search:demo": { config: { marker: "x" } } },
    });

    const probe = await readContextProbe(loaded.engines[0]!);
    expect(probe.config).toBeNull();
    // 仍可正常提供能力与运行时。
    expect(loaded.engines[0]!.capabilities(ctx)[0]!.category).toBe("demo");
  });

  it("未声明 schema 且 config 为空对象时不注入 pluginConfig（settings 风格）", async () => {
    const root = tempRoot();
    writeSearchPlugin(root);

    const loaded = await loadExtensions(root, {
      // settings 经 zod 后 config 默认是 {}；空对象不应触发包装。
      extensionConfig: { "demo-search": { routing: {}, config: {} } },
    });

    const provider = loaded.engines[0]!;
    expect(provider.capabilities(ctx)[0]!.category).toBe("demo");
    const runtime = provider.runtime!;
    if (runtime.kind !== "search") throw new Error("expected search runtime");
    await expect(
      runtime.search("q", { categories: [], signal: new AbortController().signal }, ctx),
    ).resolves.toMatchObject({ ok: false });
    const probe = await readContextProbe(provider);
    expect(probe.config).toBeNull();
    expect(probe.configFrozen).toBeNull();
  });
});

describe("fetch 插件的配置与密钥注入", () => {
  it("enabled 与 fetch 都能读到 pluginConfig", async () => {
    const root = tempRoot();
    writeExtension(root, "demo-fetch", manifest(), CONFIG_FETCH_ENTRY);

    const loaded = await loadExtensions(root, {
      extensionConfig: { "demo-fetch": { config: { marker: "m1", disabled: false } } },
    });

    const plugin = loaded.fetch[0]!;
    expect(plugin.enabled!({} as never)).toBe(true);
    await expect(plugin.fetch(new URL("https://example.com/a"), {} as never)).resolves.toMatchObject({
      ok: true,
      finalUrl: "https://example.com/m1/none",
    });

    const off = await loadExtensions(root, {
      extensionConfig: { "demo-fetch": { config: { disabled: true } } },
    });
    expect(off.fetch[0]!.enabled!({} as never)).toBe(false);
  });

  it("match 不受配置影响", async () => {
    const root = tempRoot();
    writeExtension(root, "demo-fetch", manifest(), CONFIG_FETCH_ENTRY);

    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "demo-fetch": {
          config: { disabled: true, marker: "https://other.com/", hostname: 42 },
        },
      },
    });

    const plugin = loaded.fetch[0]!;
    expect(plugin.match(new URL("https://example.com/a"))).toBe(true);
    expect(plugin.match(new URL("https://other.com/a"))).toBe(false);
    // 同一个坏配置确实被注入到了 enabled，说明包装生效但 match 未参与。
    expect(plugin.enabled!({} as never)).toBe(false);
  });

  it("插件能拿到 pluginSecrets（manifest id 键）", async () => {
    const root = tempRoot();
    writeExtension(root, "demo-fetch", manifest(), CONFIG_FETCH_ENTRY);

    const loaded = await loadExtensions(root, {
      extensionSecrets: { "demo-fetch": { cookie: "manifest-cookie" } },
    });

    await expect(loaded.fetch[0]!.fetch(new URL("https://example.com/a"), {} as never)).resolves
      .toMatchObject({ finalUrl: "https://example.com/none/manifest-cookie" });
  });

  it("未声明 schema 且 config 为空对象时不注入 pluginConfig（settings 风格）", async () => {
    const root = tempRoot();
    writeExtension(root, "demo-fetch", manifest(), ABSENCE_FETCH_ENTRY);

    const loaded = await loadExtensions(root, {
      // settings 经 zod 后 config 默认是 {}；空对象不应触发包装或注入。
      extensionConfig: { "demo-fetch": { routing: {}, config: {} } },
    });

    const plugin = loaded.fetch[0]!;
    expect(plugin.enabled!({} as never)).toBe(true);
    // 原本没有 available，也不能凭空补一个。
    expect(plugin.available).toBeUndefined();
    const result = await plugin.fetch(new URL("https://example.com/a"), {} as never);
    expect(result.finalUrl).toBe("undefined");
  });

  it("未声明 schema 但 config 非空时原样注入", async () => {
    const root = tempRoot();
    writeExtension(root, "demo-fetch", manifest(), CONFIG_FETCH_ENTRY);

    const loaded = await loadExtensions(root, {
      extensionConfig: { "demo-fetch": { config: { marker: "m2" } } },
    });

    await expect(loaded.fetch[0]!.fetch(new URL("https://example.com/a"), {} as never)).resolves
      .toMatchObject({ finalUrl: "https://example.com/m2/none" });
  });
});

describe("密钥只认 manifest id", () => {
  it("旧的 engineId 键不再注入，只认 extensions.<manifest id>.<name>", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      CONTEXT_PROBE_ENGINE_ENTRY,
    );

    const legacy = await loadExtensions(root, {
      extensionSecrets: { "gateway.search:demo": { cookie: "legacy-value" } },
    });
    const legacyProbe = await readContextProbe(legacy.engines[0]!);
    expect(legacyProbe.secretKeys).toBeNull();
    expect(legacyProbe.secretCookieMatches).toBe(false);

    const current = await loadExtensions(root, {
      extensionSecrets: {
        "gateway.search:demo": { cookie: "legacy-value", token: "legacy-token" },
        "demo-search": { cookie: "manifest-value" },
      },
    });
    const currentProbe = await readContextProbe(current.engines[0]!);
    expect(currentProbe.secretKeys).toEqual(["cookie"]);
    expect(currentProbe.secretCookieMatches).toBe(true);
    expect(currentProbe.secretsFrozen).toBe(true);
  });

  it("search 的 secret: 依赖只看 manifest id 密钥", async () => {
    const root = tempRoot();
    const entry = CONTEXT_PROBE_ENGINE_ENTRY.replace(
      '  available: () => true,',
      '  available: () => true,\n  requiresV2: ["secret:cookie"],',
    );
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", name: "Demo 搜索", provides: ["search"] }),
      entry,
    );

    const ctx = { config: {}, secrets: {} } as const;
    const none = await loadExtensions(root);
    expect(none.engines[0]!.available(ctx)).toBe(false);

    const viaManifest = await loadExtensions(root, {
      extensionSecrets: { "demo-search": { cookie: "manifest-cookie" } },
    });
    expect(viaManifest.engines[0]!.available(ctx)).toBe(true);

    const viaLegacy = await loadExtensions(root, {
      extensionSecrets: { "gateway.search:demo": { cookie: "legacy-cookie" } },
    });
    expect(viaLegacy.engines[0]!.available(ctx)).toBe(false);
  });
});

describe("V2 runtime", () => {
  it("V2 fetch 从 fetch_channels 前缀派生 platform", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-v2",
      manifest({
        id: "demo-v2",
        api_version: 2,
        fetch_channels: [{ id: "example:cli" }, { id: "example:http" }],
      }),
      [
        "export const fetch = {",
        "  match: () => true,",
        "  async fetch() { return { ok: true }; },",
        "};",
      ].join("\n"),
    );

    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    expect(loaded.fetch[0]!.platform).toBe("example");
  });

  it("入口 platform 优先于 fetch_channels 前缀", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-v2",
      manifest({
        id: "demo-v2",
        api_version: 2,
        fetch_channels: [{ id: "example:cli" }],
      }),
      FETCH_ENTRY,
    );

    const loaded = await loadExtensions(root);
    expect(loaded.fetch[0]!.platform).toBe("example");
  });

  it("V2 search 用 search_engines 补 displayName", async () => {
    const root = tempRoot();
    const entry = ENGINE_ENTRY.replace('  displayName: "Demo 搜索",\n', "");
    writeExtension(
      root,
      "demo-search",
      manifest({
        id: "demo-search",
        name: "Manifest 名称",
        api_version: 2,
        provides: ["search"],
        search_engines: [{ id: "gateway.search:demo", name: "Manifest 搜索" }],
      }),
      entry,
    );

    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    expect(loaded.engines[0]!.displayName).toBe("Manifest 搜索");
  });

  it("V2 backends 注入 pluginBackends（ids / dir / state）", async () => {
    const root = tempRoot();
    const entry = [
      "export const fetch = {",
      "  match: () => true,",
      "  async fetch(url, ctx) {",
      "    const backends = ctx.pluginBackends;",
      "    return {",
      "      ok: true,",
      "      finalUrl: JSON.stringify({",
      "        ids: backends?.ids ?? null,",
      "        dir: backends?.dir('demo-api') ?? null,",
      "        state: backends?.state('demo-api') ?? null,",
      "      }),",
      "    };",
      "  },",
      "};",
    ].join("\n");
    writeExtension(
      root,
      "demo-v2",
      manifest({
        id: "demo-v2",
        api_version: 2,
        backends: [{ id: "demo-api", name: "Demo API" }],
      }),
      entry,
    );

    const dataDir = extensionDataDir(root, "demo-v2");
    fs.mkdirSync(path.join(dataDir, "backends", "demo-api"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "backends.json"),
      JSON.stringify({
        "demo-api": { installed: true, enabled: true, version: "1.2.3" },
      }),
      "utf8",
    );

    const loaded = await loadExtensions(root);
    const result = await loaded.fetch[0]!.fetch(new URL("https://example.com/a"), {} as never);
    const info = JSON.parse(result.finalUrl!);

    expect(info.ids).toEqual(["demo-api"]);
    expect(info.dir).toBe(backendInstallDir(root, "demo-v2", "demo-api"));
    expect(info.state).toEqual({
      installed: true,
      enabled: true,
      version: "1.2.3",
      path: backendInstallDir(root, "demo-v2", "demo-api"),
    });
  });

  it("V2 search 的 available 能读 pluginBackends 状态", async () => {
    const root = tempRoot();
    const entry = [
      "export const engine = {",
      '  id: "gateway.search:demo",',
      '  group: "gateway.search",',
      '  name: "demo",',
      "  capabilities: () => [{ category: 'demo', own: true }],",
      '  available: (ctx) => ctx.pluginBackends?.state("demo-api")?.installed === true,',
      "  runtime: {",
      '    kind: "search",',
      "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
      "  },",
      "};",
    ].join("\n");
    writeExtension(
      root,
      "demo-search",
      manifest({
        id: "demo-search",
        api_version: 2,
        provides: ["search"],
        backends: [{ id: "demo-api", name: "Demo API" }],
      }),
      entry,
    );

    const ctx = { config: {}, secrets: {} } as const;
    const missing = await loadExtensions(root);
    expect(missing.engines[0]!.available(ctx)).toBe(false);

    const dataDir = extensionDataDir(root, "demo-search");
    fs.mkdirSync(path.join(dataDir, "backends", "demo-api"), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "backends.json"),
      JSON.stringify({ "demo-api": { installed: true, enabled: true } }),
      "utf8",
    );

    const installed = await loadExtensions(root);
    expect(installed.engines[0]!.available(ctx)).toBe(true);
  });

  it("没有 backends 时不注入 pluginBackends", async () => {
    const root = tempRoot();
    writeExtension(root, "demo-fetch", manifest(), [
      "export const fetch = {",
      "  match: () => true,",
      "  async fetch(url, ctx) {",
      "    return { ok: true, finalUrl: String(ctx.pluginBackends === undefined) };",
      "  },",
      "};",
    ].join("\n"));

    const loaded = await loadExtensions(root);
    const result = await loaded.fetch[0]!.fetch(new URL("https://example.com/a"), {} as never);
    expect(result.finalUrl).toBe("true");
  });
});

describe("配置路由重绑定与召回声明", () => {
  const ctx = { config: {}, secrets: {} } as const;

  function writeCapsPlugin(root: string, entry: string, schema?: Record<string, unknown>): void {
    writeExtension(
      root,
      "demo-search",
      manifest({
        id: "demo-search",
        provides: ["search"],
        ...(schema === undefined ? {} : { config_schema: schema }),
      }),
      entry,
    );
  }

  it("config_schema 默认值与调整值经 capabilities(ctx) 生效", async () => {
    const root = tempRoot();
    writeCapsPlugin(
      root,
      [
        "export const engine = {",
        '  id: "gateway.search:demo",',
        '  group: "gateway.search",',
        '  name: "demo",',
        '  kind: "gateway",',
        "  capabilities: (ctx) => [{",
        "    category: ctx.pluginConfig?.category ?? 'fallback',",
        "    own: true,",
        "    requiresQuery: true,",
        "    recall: { mode: 'count', defaultLimit: ctx.pluginConfig?.recall_limit ?? 1 },",
        "  }],",
        "  available: () => true,",
        "  runtime: {",
        '    kind: "search",',
        "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
        "  },",
        "};",
      ].join("\n"),
      {
        type: "object",
        properties: {
          category: { type: "string", default: "demo" },
          recall_limit: { type: "integer", default: 12 },
        },
      },
    );

    const defaults = await loadExtensions(root);
    expect(defaults.errors).toEqual([]);
    expect(defaults.engines[0]!.capabilities!(ctx)).toEqual([
      {
        category: "demo",
        own: true,
        requiresQuery: true,
        recall: { mode: "count", defaultLimit: 12 },
      },
    ]);

    const adjusted = await loadExtensions(root, {
      extensionConfig: {
        "demo-search": { config: { category: "news", recall_limit: 7 } },
      },
    });
    expect(adjusted.errors).toEqual([]);
    expect(adjusted.engines[0]!.capabilities!(ctx)).toEqual([
      {
        category: "news",
        own: true,
        requiresQuery: true,
        recall: { mode: "count", defaultLimit: 7 },
      },
    ]);
  });

  it("重绑定普通与热榜类别时分别保留原类别召回声明，不跨类别借用", async () => {
    const root = tempRoot();
    writeCapsPlugin(
      root,
      [
        "export const engine = {",
        '  id: "gateway.search:demo",',
        '  group: "gateway.search",',
        '  name: "demo",',
        '  kind: "gateway",',
        "  capabilities: () => [",
        "    { category: 'demo', own: true, requiresQuery: true, recall: { mode: 'count', defaultLimit: 20, maxLimit: 50 } },",
        "    { category: 'demo_hot', own: true, requiresQuery: false, recall: { mode: 'page' } },",
        "  ],",
        "  available: () => true,",
        "  runtime: {",
        '    kind: "search",',
        "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
        "  },",
        "};",
      ].join("\n"),
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "gateway.search:demo": { routing: { category: "news", hot_category: "news_hot" } },
      },
    });
    const capabilities = loaded.engines[0]!.capabilities!(ctx);
    expect(capabilities).toHaveLength(2);
    expect(capabilities[0]).toMatchObject({
      category: "news",
      requiresQuery: true,
      recall: { mode: "count", defaultLimit: 20, maxLimit: 50 },
    });
    expect(capabilities[1]).toMatchObject({
      category: "news_hot",
      requiresQuery: false,
      recall: { mode: "page" },
    });
  });

  it("runtime.search 收到插件声明类别，网关侧能力仍展示重绑定类别", async () => {
    const root = tempRoot();
    const signal = new AbortController().signal;
    const seen: Array<Record<string, unknown>> = [];
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", provides: ["search"] }),
      "",
    );
    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "gateway.search:demo": { routing: { category: "news", hot_category: "news_hot" } },
      },
      importModule: async () => ({
        engine: {
          id: "gateway.search:demo",
          group: "gateway.search",
          name: "demo",
          kind: "gateway",
          capabilities: () => [
            { category: "demo", own: true, requiresQuery: true },
            { category: "demo_hot", own: true, requiresQuery: false },
          ],
          available: () => true,
          runtime: {
            kind: "search",
            search: async (
              query: string,
              options: { categories: readonly string[]; recallLimit?: number; signal: AbortSignal },
            ) => {
              seen.push({
                query,
                categories: options.categories,
                recallLimit: options.recallLimit,
                signalSame: options.signal === signal,
                hotMatched: options.categories.some(
                  (item: string) => item.trim().toLowerCase() === "demo_hot",
                ),
              });
              return { ok: true, results: [], latencyMs: 0 };
            },
          },
        },
      }),
    });
    expect(loaded.errors).toEqual([]);
    const provider = loaded.engines[0]!;
    expect(provider.capabilities!(ctx).map((cap) => cap.category)).toEqual(["news", "news_hot"]);
    const runtime = provider.runtime!;
    if (runtime.kind !== "search") throw new Error("expected search runtime");

    for (const [gatewayCategories, expectedCategories, hotMatched] of [
      [["news"], ["demo"], false],
      [["news_hot"], ["demo_hot"], true],
    ] as const) {
      const options = { categories: [...gatewayCategories], recallLimit: 7, signal };
      await expect(runtime.search("原始 query", options, ctx)).resolves.toEqual({
        ok: true,
        results: [],
        latencyMs: 0,
      });
      expect(seen.at(-1)).toEqual({
        query: "原始 query",
        categories: expectedCategories,
        recallLimit: 7,
        signalSame: true,
        hotMatched,
      });
      // 不修改调用方传入的 categories 数组。
      expect(options.categories).toEqual([...gatewayCategories]);
    }
    expect(seen).toHaveLength(2);
  });

  it("路由覆盖下声明失效或无法唯一映射时直接拒绝，不调用插件 runtime", async () => {
    const cases = [
      {
        name: "声明失效",
        routing: { category: "news" },
        capabilities: () => "invalid",
        categories: ["news"],
      },
      {
        name: "映射不唯一",
        routing: { category: "news", hot_category: "news" },
        capabilities: () => [
          { category: "demo", own: true, requiresQuery: true },
          { category: "demo_hot", own: true, requiresQuery: false },
        ],
        categories: ["news"],
      },
      {
        name: "无对应绑定",
        routing: { category: "news" },
        capabilities: () => [
          { category: "demo_a", own: true, requiresQuery: true },
          { category: "demo_b", own: true, requiresQuery: true },
        ],
        categories: ["news"],
      },
    ];
    for (const item of cases) {
      const root = tempRoot();
      writeExtension(
        root,
        "demo-search",
        manifest({ id: "demo-search", provides: ["search"] }),
        "",
      );
      let calls = 0;
      const loaded = await loadExtensions(root, {
        extensionConfig: { "gateway.search:demo": { routing: item.routing } },
        importModule: async () => ({
          engine: {
            id: "gateway.search:demo",
            group: "gateway.search",
            name: "demo",
            kind: "gateway",
            capabilities: item.capabilities,
            available: () => true,
            runtime: {
              kind: "search",
              search: async () => {
                calls += 1;
                return { ok: true, results: [], latencyMs: 0 };
              },
            },
          },
        }),
      });
      expect(loaded.errors).toEqual([]);
      const runtime = loaded.engines[0]!.runtime!;
      if (runtime.kind !== "search") throw new Error("expected search runtime");
      const options = { categories: [...item.categories], signal: new AbortController().signal };
      const result = await runtime.search("q", options, ctx);
      expect(result).toMatchObject({ ok: false, error: { kind: "invalid" }, latencyMs: 0 });
      expect(calls).toBe(0);
      expect(options.categories).toEqual([...item.categories]);
    }
  });

  it("同角色有多个类别时重绑定不猜测，也不凭空生成普通类别", async () => {
    const root = tempRoot();
    writeCapsPlugin(
      root,
      [
        "export const engine = {",
        '  id: "gateway.search:demo",',
        '  group: "gateway.search",',
        '  name: "demo",',
        '  kind: "gateway",',
        "  capabilities: () => [",
        "    { category: 'demo_a', own: true, requiresQuery: true, recall: { mode: 'count', defaultLimit: 20 } },",
        "    { category: 'demo_b', own: true, requiresQuery: true, recall: { mode: 'count', defaultLimit: 30 } },",
        "    { category: 'demo_hot', own: true, requiresQuery: false, recall: { mode: 'page' } },",
        "  ],",
        "  available: () => true,",
        "  runtime: {",
        '    kind: "search",',
        "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
        "  },",
        "};",
      ].join("\n"),
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "gateway.search:demo": { routing: { category: "news", hot_category: "news_hot" } },
      },
    });
    const capabilities = loaded.engines[0]!.capabilities!(ctx);
    expect(capabilities).toHaveLength(1);
    expect(capabilities[0]).toMatchObject({
      category: "news_hot",
      requiresQuery: false,
      recall: { mode: "page" },
    });
  });

  it("重绑定到同角色已声明类别名时按名称保留对应声明", async () => {
    const root = tempRoot();
    writeCapsPlugin(
      root,
      [
        "export const engine = {",
        '  id: "gateway.search:demo",',
        '  group: "gateway.search",',
        '  name: "demo",',
        '  kind: "gateway",',
        "  capabilities: () => [",
        "    { category: 'demo_a', own: true, recall: { mode: 'count', defaultLimit: 20 } },",
        "    { category: 'demo_b', own: true, recall: { mode: 'count', defaultLimit: 30 } },",
        "  ],",
        "  available: () => true,",
        "  runtime: {",
        '    kind: "search",',
        "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
        "  },",
        "};",
      ].join("\n"),
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "gateway.search:demo": { routing: { category: "demo_b" } },
      },
    });
    const capabilities = loaded.engines[0]!.capabilities!(ctx);
    expect(capabilities).toEqual([
      {
        category: "demo_b",
        own: undefined,
        requiresQuery: true,
        recall: { mode: "count", defaultLimit: 30 },
      },
    ]);
  });

  it("只声明普通类别时不为热榜类别凭空生成能力", async () => {
    const root = tempRoot();
    writeCapsPlugin(
      root,
      [
        "export const engine = {",
        '  id: "gateway.search:demo",',
        '  group: "gateway.search",',
        '  name: "demo",',
        '  kind: "gateway",',
        "  capabilities: () => [",
        "    { category: 'demo', own: true, requiresQuery: true, recall: { mode: 'count', defaultLimit: 20 } },",
        "  ],",
        "  available: () => true,",
        "  runtime: {",
        '    kind: "search",',
        "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
        "  },",
        "};",
      ].join("\n"),
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "gateway.search:demo": { routing: { category: "images", hot_category: "demo_hot" } },
      },
    });
    const capabilities = loaded.engines[0]!.capabilities!(ctx);
    expect(capabilities).toHaveLength(1);
    expect(capabilities[0]).toMatchObject({
      category: "images",
      requiresQuery: true,
      recall: { mode: "count", defaultLimit: 20 },
    });
  });

  it("未声明 capabilities 的插件不被路由覆盖凭空生成类别", async () => {
    const root = tempRoot();
    const entry = [
      "export const engine = {",
      '  id: "gateway.search:demo",',
      '  group: "gateway.search",',
      '  name: "demo",',
      '  kind: "gateway",',
      '  displayName: "Demo",',
      "  available: () => true,",
      "  runtime: {",
      '    kind: "search",',
      "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
      "  },",
      "};",
      "",
    ].join("\n");
    writeCapsPlugin(root, entry);

    const loaded = await loadExtensions(root, {
      extensionConfig: {
        "gateway.search:demo": { routing: { category: "news", hot_category: "news_hot" } },
      },
    });
    expect(loaded.engines).toHaveLength(0);
    expect(loaded.errors).toEqual([{ id: "demo-search", error: expect.stringContaining("capabilities") }]);
  });
});

describe("反图扩展配置包装", () => {
  const ctx = { config: {}, secrets: {} } as const;

  it("统一签名透传 query/options（召回/取消）并注入 pluginConfig", async () => {
    const root = tempRoot();
    const seenKey = "__asgReverseImageSeen";
    writeExtension(
      root,
      "demo-image",
      manifest({
        id: "demo-image",
        provides: ["search"],
        config_schema: {
          type: "object",
          properties: { marker: { type: "string", default: "default-marker" } },
        },
      }),
      [
        "export const engine = {",
        '  id: "gateway.reverse_image:demo",',
        '  group: "gateway.reverse_image",',
        '  name: "demo",',
        '  kind: "gateway",',
        "  capabilities: () => [{ category: 'search_by_image', own: false, requiresQuery: false }],",
        "  available: () => true,",
        "  runtime: {",
        '    kind: "reverse_image",',
        "    search: async (query, options, ctx) => {",
        `      globalThis[${JSON.stringify(seenKey)}] = {`,
        "        query, options,",
        "        config: ctx.pluginConfig ?? null,",
        "        hostConfig: ctx.config,",
        "        hostSecrets: ctx.secrets,",
        "      };",
        "      return { ok: true, results: [], latencyMs: 0 };",
        "    },",
        "  },",
        "};",
      ].join("\n"),
    );

    const signal = new AbortController().signal;
    const options = { categories: [], recallLimit: 9, signal };
    try {
      const busy = await loadExtensions(root, {
        extensionConfig: { "demo-image": { config: { marker: "custom-marker" } } },
      });
      expect(busy.errors).toEqual([]);
      const runtime = busy.engines[0]!.runtime!;
      if (runtime.kind !== "reverse_image") throw new Error("expected reverse image runtime");
      await expect(
        runtime.search("https://example.com/a.jpg", options, ctx),
      ).resolves.toMatchObject({ ok: true });
      const seen = (globalThis as Record<string, unknown>)[seenKey] as {
        query: unknown;
        options: unknown;
        config: unknown;
        hostConfig: unknown;
        hostSecrets: unknown;
      };
      expect(seen.query).toBe("https://example.com/a.jpg");
      expect(seen.options).toBe(options);
      expect(seen.options).toEqual({ categories: [], recallLimit: 9, signal });
      expect(seen.config).toEqual({ marker: "custom-marker" });
      expect(seen.hostConfig).toEqual({});
      expect(seen.hostSecrets).toEqual({});

      const defaults = await loadExtensions(root);
      expect(defaults.errors).toEqual([]);
      const defaultRuntime = defaults.engines[0]!.runtime!;
      if (defaultRuntime.kind !== "reverse_image") throw new Error("expected reverse image runtime");
      await expect(
        defaultRuntime.search("https://example.com/a.jpg", options, ctx),
      ).resolves.toMatchObject({ ok: true });
      const seenDefault = (globalThis as Record<string, unknown>)[seenKey] as {
        config: unknown;
      };
      expect(seenDefault.config).toEqual({ marker: "default-marker" });
    } finally {
      delete (globalThis as Record<string, unknown>)[seenKey];
    }
  });
});

describe("能力元数据契约（SourceCapability / FetchProvider）", () => {
  const ctx = { config: {}, secrets: {} } as const;

  it("SourceCapability 保留 aliases，仅脱敏 description 与 examples", async () => {
    const root = tempRoot();
    const secret = "source-capability-secret";
    const capabilities: readonly SourceCapability[] = [
      {
        category: "demo",
        aliases: ["文章", "article"],
        description: `能力说明 ${secret} 保留`,
        examples: [`示例 ${secret} 保留`, "普通示例"],
      },
    ];
    writeExtension(
      root,
      "demo-search",
      manifest({ id: "demo-search", provides: ["search"] }),
      "",
    );
    const loaded = await loadExtensions(root, {
      extensionSecrets: { "demo-search": { token: secret } },
      importModule: async () => ({
        engine: {
          id: "gateway.search:demo",
          group: "gateway.search",
          name: "demo",
          kind: "gateway",
          capabilities: () => capabilities,
          available: () => true,
          runtime: {
            kind: "search",
            search: async () => ({ ok: true, results: [], latencyMs: 0 }),
          },
        },
      }),
    });
    expect(loaded.errors).toEqual([]);
    expect(loaded.engines[0]!.capabilities(ctx)).toEqual([
      {
        category: "demo",
        aliases: ["文章", "article"],
        description: "能力说明 [REDACTED] 保留",
        examples: ["示例 [REDACTED] 保留", "普通示例"],
      },
    ]);
  });

  it("FetchProvider 未声明 capabilities 时默认为空数组", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-fetch",
      manifest(),
      fetchMetadataEntry(['  description: "公开抓取说明",']),
    );
    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    expect(loaded.fetch[0]!.description).toBe("公开抓取说明");
    expect(loaded.fetch[0]!.capabilities).toEqual([]);
  });

  it("FetchProvider 接受结构化 capabilities，并脱敏 description 与 examples", async () => {
    const root = tempRoot();
    const secret = "fetch-metadata-secret";
    writeExtension(
      root,
      "demo-fetch",
      manifest(),
      fetchMetadataEntry([
        `  description: ${JSON.stringify(`抓取说明 ${secret} 保留`)},`,
        "  capabilities: [",
        "    {",
        '      name: "page",',
        `      description: ${JSON.stringify(`页面抓取 ${secret} 保留`)},`,
        '      aliases: ["页面", "article"],',
        `      examples: [${JSON.stringify(`抓取 ${secret} 示例`)}, "普通示例"],`,
        "    },",
        '    { name: "binary" },',
        "  ],",
      ]),
    );
    const loaded = await loadExtensions(root, {
      extensionSecrets: { "demo-fetch": { token: secret } },
    });
    expect(loaded.errors).toEqual([]);
    expect(loaded.fetch).toHaveLength(1);
    const plugin = loaded.fetch[0]!;
    expect(plugin.description).toBe("抓取说明 [REDACTED] 保留");
    expect(plugin.capabilities).toEqual([
      {
        name: "page",
        description: "页面抓取 [REDACTED] 保留",
        aliases: ["页面", "article"],
        examples: ["抓取 [REDACTED] 示例", "普通示例"],
      },
      { name: "binary" },
    ]);
  });

  it("拒绝 capabilities 旧的非空字符串数组", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-fetch",
      manifest(),
      fetchMetadataEntry(['  capabilities: ["page"],']),
    );
    const loaded = await loadExtensions(root);
    expect(loaded.fetch).toEqual([]);
    expect(loaded.errors).toEqual([
      { id: "demo-fetch", error: expect.stringContaining("capabilities") },
    ]);
  });

  it.each([
    ["capabilities 不是数组", '  capabilities: "page",', "capabilities"],
    ["capabilities 条目不是对象", "  capabilities: [null],", "capabilities"],
    ["旧字符串与对象混合", '  capabilities: ["page", { name: "binary" }],', "capabilities"],
    ["capability 缺少 name", "  capabilities: [{ description: 'x' }],", "capabilities"],
    ["capability name 为空白", "  capabilities: [{ name: '   ' }],", "capabilities"],
    ["capability description 非字符串", "  capabilities: [{ name: 'page', description: 1 }],", "capabilities"],
    ["capability aliases 非数组", "  capabilities: [{ name: 'page', aliases: 'page' }],", "capabilities"],
    ["capability aliases 含非字符串", "  capabilities: [{ name: 'page', aliases: [1] }],", "capabilities"],
    ["capability examples 非数组", "  capabilities: [{ name: 'page', examples: 'x' }],", "capabilities"],
    ["capability examples 含非字符串", "  capabilities: [{ name: 'page', examples: [1] }],", "capabilities"],
    ["provider description 非字符串", "  description: 1,", "description"],
  ] as const)("拒绝非法元数据：%s", async (_label, field, token) => {
    const root = tempRoot();
    writeExtension(root, "demo-fetch", manifest(), fetchMetadataEntry([field]));
    const loaded = await loadExtensions(root);
    expect(loaded.fetch).toEqual([]);
    expect(loaded.errors).toHaveLength(1);
    expect(loaded.errors[0]!.id).toBe("demo-fetch");
    expect(loaded.errors[0]!.error).toContain(token);
  });
});
