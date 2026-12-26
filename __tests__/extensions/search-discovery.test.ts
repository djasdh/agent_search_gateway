import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { searchCapabilityCatalog } from "../../src/capabilities/tool.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../../src/engines/registry.js";
import { buildSourceCatalog, lookupSource } from "../../src/engines/source-catalog.js";
import { extensionsDir, loadExtensions } from "../../src/extensions/loader.js";
import { defaultSecrets, defaultSettings } from "../../src/settings/index.js";
import { createSilentLogger } from "../helpers/logger.js";

const tempDirs: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-search-discovery-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetExternalEngineProvidersForTests();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeExtension(
  root: string,
  id: string,
  manifest: Record<string, unknown>,
  entry: string,
): void {
  const dir = path.join(extensionsDir(root), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "asg-extension.json"),
    JSON.stringify({
      id,
      name: "搜索发现测试扩展",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      ...manifest,
    }),
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "index.mjs"), entry, "utf8");
}

function engineEntry(capabilities: string): string {
  return [
    "export const engine = {",
    '  id: "gateway.search:demo",',
    '  group: "gateway.search",',
    '  name: "demo",',
    '  kind: "gateway",',
    '  aliases: ["入口源别名"],',
    `  capabilities: () => [${capabilities}],`,
    "  available: () => true,",
    "  runtime: {",
    '    kind: "search",',
    "    search: async () => ({ ok: true, latencyMs: 0, results: [] }),",
    "  },",
    "};",
    "",
  ].join("\n");
}

const CONTEXT = { config: {}, secrets: {} } as const;

describe("search_engines[].discovery 的运行时展示/发现", () => {
  it("单类别：只覆盖能力的 description/aliases，不进入源别名校验与路由", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      {
        search_engines: [
          {
            id: "gateway.search:demo",
            name: "演示搜索源",
            description: "源级说明",
            discovery: {
              description: "按关键词检索演示内容",
              aliases: ["演示能力", "demo discovery"],
            },
          },
        ],
      },
      engineEntry(`{
    category: "general",
    own: false,
    requiresQuery: true,
    multiCategory: false,
    description: "入口能力说明",
    aliases: ["入口能力别名"],
    examples: ["示例查询"],
    recall: { mode: "count", defaultLimit: 10, maxLimit: 20 },
  }`),
    );

    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    const engine = loaded.engines[0]!;
    expect(engine.description).toBe("源级说明");
    expect(engine.aliases).toEqual(["入口源别名"]);

    const capabilities = engine.capabilities(CONTEXT);
    expect(capabilities).toEqual([
      {
        category: "general",
        own: false,
        requiresQuery: true,
        multiCategory: false,
        description: "按关键词检索演示内容",
        aliases: ["演示能力", "demo discovery"],
        examples: ["示例查询"],
        recall: { mode: "count", defaultLimit: 10, maxLimit: 20 },
      },
    ]);

    setExternalEngineProviders(loaded.engines);
    const catalog = buildSourceCatalog(CONTEXT);
    const source = catalog.byId.get("gateway.search:demo");
    expect(source?.description).toBe("源级说明");
    expect(source?.aliases).toEqual(["入口源别名"]);
    expect(source?.capabilities[0]).toMatchObject({
      category: "general",
      description: "按关键词检索演示内容",
      aliases: ["演示能力", "demo discovery"],
    });
    // discovery 别名只用于能力目录发现，不参与源标识解析与选源。
    expect(lookupSource(catalog, "演示能力")).toEqual({
      ok: false,
      reason: "unknown",
      matches: [],
    });
    expect(lookupSource(catalog, "入口源别名")).toMatchObject({
      ok: true,
      source: { id: "gateway.search:demo" },
    });

    const common = {
      settings: defaultSettings(),
      secrets: defaultSecrets(),
      logger: createSilentLogger(),
      tool: "search" as const,
      match: "exact" as const,
      limit: 20,
    };
    const found = await searchCapabilityCatalog({ ...common, query: "演示能力" });
    expect(found.structuredContent.results).toMatchObject([
      {
        tool: "search",
        sourceId: "gateway.search:demo",
        capability: {
          category: "general",
          description: "按关键词检索演示内容",
          aliases: ["演示能力", "demo discovery"],
        },
      },
    ]);
    const oldAlias = await searchCapabilityCatalog({ ...common, query: "入口能力别名" });
    expect(oldAlias.structuredContent.results).toEqual([]);
  });

  it("discovery 只提供部分字段时保留能力原有字段", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      {
        search_engines: [
          {
            id: "gateway.search:demo",
            discovery: { aliases: ["新能力别名"] },
          },
        ],
      },
      engineEntry(`{
    category: "general",
    requiresQuery: true,
    description: "入口能力说明",
    aliases: ["旧能力别名"],
  }`),
    );

    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    expect(loaded.engines[0]!.capabilities(CONTEXT)[0]).toMatchObject({
      category: "general",
      requiresQuery: true,
      description: "入口能力说明",
      aliases: ["新能力别名"],
    });
  });

  it("多类别：忽略 discovery，不覆盖各类别独立说明、别名与类别路由", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-search",
      {
        search_engines: [
          {
            id: "gateway.search:demo",
            description: "源级说明",
            discovery: {
              description: "不应覆盖多类别",
              aliases: ["歧义发现别名"],
            },
          },
        ],
      },
      engineEntry(
        `{
    category: "general",
    own: false,
    requiresQuery: true,
    multiCategory: true,
    description: "通用能力说明",
    aliases: ["通用别名"],
    examples: ["通用示例"],
  },
  {
    category: "news",
    own: false,
    requiresQuery: true,
    multiCategory: true,
    description: "新闻能力说明",
    aliases: ["新闻别名"],
    examples: ["新闻示例"],
  }`,
      ),
    );

    const loaded = await loadExtensions(root);
    expect(loaded.errors).toEqual([]);
    const engine = loaded.engines[0]!;
    expect(engine.aliases).toEqual(["入口源别名"]);
    expect(engine.capabilities(CONTEXT)).toEqual([
      {
        category: "general",
        own: false,
        requiresQuery: true,
        multiCategory: true,
        description: "通用能力说明",
        aliases: ["通用别名"],
        examples: ["通用示例"],
      },
      {
        category: "news",
        own: false,
        requiresQuery: true,
        multiCategory: true,
        description: "新闻能力说明",
        aliases: ["新闻别名"],
        examples: ["新闻示例"],
      },
    ]);

    setExternalEngineProviders(loaded.engines);
    const catalog = buildSourceCatalog(CONTEXT);
    const source = catalog.byId.get("gateway.search:demo");
    expect(source?.description).toBe("源级说明");
    expect(source?.aliases).toEqual(["入口源别名"]);
    expect(source?.capabilities).toMatchObject([
      { category: "general", description: "通用能力说明", aliases: ["通用别名"] },
      { category: "news", description: "新闻能力说明", aliases: ["新闻别名"] },
    ]);
    expect(lookupSource(catalog, "歧义发现别名")).toEqual({
      ok: false,
      reason: "unknown",
      matches: [],
    });

    const common = {
      settings: defaultSettings(),
      secrets: defaultSecrets(),
      logger: createSilentLogger(),
      tool: "search" as const,
      match: "exact" as const,
      limit: 20,
    };
    const news = await searchCapabilityCatalog({ ...common, query: "新闻别名" });
    expect(news.structuredContent.results).toMatchObject([
      {
        sourceId: "gateway.search:demo",
        capability: {
          category: "news",
          description: "新闻能力说明",
          aliases: ["新闻别名"],
        },
      },
    ]);
    const ambiguous = await searchCapabilityCatalog({ ...common, query: "歧义发现别名" });
    expect(ambiguous.structuredContent.results).toEqual([]);
  });
});
