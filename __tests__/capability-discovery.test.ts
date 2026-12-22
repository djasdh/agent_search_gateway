import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as engineRegistry from "../src/engines/registry.js";
import { loadExtensions } from "../src/extensions/loader.js";
import { closeGatewayRuntime } from "../src/server.js";
import {
  buildGatewayConfig,
  callGatewaySearch,
  createTempRoot,
  getFreeLoopbackPort,
  loadGatewayConfig,
  mcpSourceConfig,
  removeTempRoot,
  searxngSourceConfig,
  startGateway,
  type GatewayHandle,
} from "./helpers/stateless-gateway.js";
import {
  jsonSearxngReply,
  readJsonLines,
  startMcpHttpFixture,
  startSearxngLoopback,
  type McpHttpFixture,
  type SearxngLoopback,
} from "./helpers/stateless-loopback.js";

const MCP_SOURCE_ID = "local_mcp";
const MCP_DISPLAY_NAME = "街角商户通";
const MCP_DESCRIPTION =
  "查询附近餐馆、咖啡馆、健身房和亲子乐园的营业时间与评价，也支持夜宵与聚会场所";
const MCP_SECRET = "CAP_MCP_SECRET_VALUE";
const MCP_HEADER_SECRET = "CAP_HEADER_SECRET_VALUE";
const SEARX_SOURCE_ID = "local_searx";
const SEARX_DISPLAY_NAME = "通用网页检索";
const SEARX_DESCRIPTION = "检索新闻、学术论文、开源项目和技术文档，覆盖网页与图片";
const PLUGIN_SOURCE_ID = "gateway.search:cityguide";
const PLUGIN_DISPLAY_NAME = "城市指南";
const PLUGIN_MANIFEST_DESCRIPTION =
  "按城市和商圈搜索餐馆、咖啡馆、夜宵、展览市集与周末去处";
const DORMANT_SOURCE_ID = "gateway.search:dormant";
const DORMANT_DESCRIPTION = "维护窗口期间开放的特殊预约通道";
const DISTRICT = "静安寺";
const LEAK_GUARD_SOURCE_ID = "gateway.search:leakguard";
const LEAK_GUARD_ID = "leak_guard";
const LEAK_GUARD_DISPLAY_NAME = "公开检索源";
const LEAK_GUARD_DESCRIPTION = "公开可展示的中文用途说明，不含任何敏感值";
const FAKE_PLUGIN_SECRET = "fake-plugin-secret-capability-marker";
const BUILTIN_FETCH_SOURCE_ID = "builtin:web";
const FETCH_PLUGIN_ID = "dynamic_fetch";
const FETCH_PLUGIN_DISPLAY_NAME = "动态抓取扩展";
const FETCH_PLUGIN_DESCRIPTION = "按站点规则抓取论文与公告板的 V2 扩展";
const FETCH_HOST = "dynamic.example";
const FETCH_ARTICLE = "article_pdf";
const FETCH_ARTICLE_DESCRIPTION = "抓取学术论文 PDF 并提取正文";
const FETCH_ARTICLE_ALIASES = ["论文下载", "pdf全文"];
const FETCH_ARTICLE_EXAMPLES = ["https://journal.example/paper.pdf"];
const FETCH_BOARD = "live_board";
const FETCH_BOARD_DESCRIPTION = "读取实时公告板与评论";
const FETCH_BOARD_ALIASES = ["公告板"];
const FETCH_BOARD_EXAMPLES = ["https://dynamic.example/board"];
const LEAKY_FETCH_CAPABILITY = "leaky_fetch";
const PUBLIC_FETCH_CAPABILITY = "public_fetch";

const WEEKEND_DESCRIPTION = "汇总本周末的亲子展览、手作市集和户外活动";
const LATE_NIGHT_DESCRIPTION = "推荐深夜营业的夜宵摊位和粤式茶餐厅，含排队时长与招牌菜";
const COUPLE_ALIASES = ["约会餐厅", "情侣用餐"];
const LEAKED_PUBLIC_DESCRIPTION = "公开中文用途：查找社区书店";
const LEAKED_PUBLIC_EXAMPLE = "公开中文示例";
const SAFE_PUBLIC_DESCRIPTION = "公开中文用途：查找社区咖啡馆与早餐店";

interface SearchCapability {
  category: string;
  requiresQuery: boolean;
  description?: string;
  aliases?: string[];
  examples?: string[];
}

interface FetchCapability {
  name: string;
  description?: string;
  aliases?: string[];
  examples?: string[];
}

interface BaseCapabilityRow {
  tool: "search" | "fetch";
  sourceId: string;
  displayName: string;
  description?: string;
  available: boolean;
}

interface SearchCapabilityRow extends BaseCapabilityRow {
  tool: "search";
  capability: SearchCapability;
}

interface FetchCapabilityRow extends BaseCapabilityRow {
  tool: "fetch";
  capability: FetchCapability;
}

type CapabilityRow = SearchCapabilityRow | FetchCapabilityRow;

interface CapabilityPayload {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  results: CapabilityRow[];
  [key: string]: unknown;
}

interface CapabilityCall {
  raw: Awaited<ReturnType<Client["callTool"]>>;
  text: string;
  payload: CapabilityPayload;
}

interface PluginCall {
  query: string;
  categories: string[];
}

interface FetchCall {
  url: string;
}

interface DiscoveryFixture {
  root: string;
  mcp: McpHttpFixture;
  searx: SearxngLoopback;
  gateway: GatewayHandle;
  pluginLogPath: string;
  fetchLogPath: string;
}

const cleanups: Array<() => Promise<void> | void> = [];

function defer(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  engineRegistry.resetExternalEngineProvidersForTests();
  await closeGatewayRuntime();
});

function textOf(result: unknown): string {
  if (typeof result !== "object" || result === null) return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block !== "object" || block === null) return "";
      const item = block as { type?: unknown; text?: unknown };
      return item.type === "text" && typeof item.text === "string" ? item.text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

function coupleDescription(district: string): string {
  return `在${district}一带查找适合约会的餐厅与咖啡馆，可按菜系、人均预算和营业时间筛选`;
}

function coupleExamples(district: string): string[] {
  return [`${district}适合约会的意大利餐厅`, "人均两百以内的咖啡馆"];
}

function writePlugin(
  root: string,
  id: string,
  manifest: Record<string, unknown>,
  source: string,
): void {
  const dir = join(root, "data", "extensions", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify(manifest), "utf8");
  writeFileSync(join(dir, "index.mjs"), source, "utf8");
}

function cityPluginSource(logPath: string): string {
  return [
    "import { appendFileSync } from 'node:fs';",
    `const LOG = ${JSON.stringify(logPath)};`,
    "function logCall(entry) { appendFileSync(LOG, JSON.stringify(entry) + '\\n', 'utf8'); }",
    "function serviceCapabilities() {",
    "  const out = [];",
    "  for (let index = 1; index <= 12; index += 1) {",
    "    out.push({",
    "      category: 'service_' + String(index).padStart(2, '0'),",
    "      own: true,",
    "      requiresQuery: true,",
    "      description: '便民生活服务第' + index + '项：提供社区维修、家政保洁与跑腿代办，可按距离筛选',",
    "      examples: ['附近社区维修服务' + index],",
    "    });",
    "  }",
    "  return out;",
    "}",
    "export const engine = {",
    "  id: 'gateway.search:cityguide',",
    "  group: 'gateway.search',",
    "  name: 'cityguide',",
    "  kind: 'gateway',",
    "  capabilities: (ctx) => {",
    "    const config = ctx && ctx.pluginConfig ? ctx.pluginConfig : {};",
    "    const district = typeof config.district === 'string' ? config.district : '默认商圈';",
    "    return [",
    "      {",
    "        category: 'couple_date',",
    "        own: true,",
    "        requiresQuery: true,",
    `        aliases: ${JSON.stringify(COUPLE_ALIASES)},`,
    "        description: '在' + district + '一带查找适合约会的餐厅与咖啡馆，可按菜系、人均预算和营业时间筛选',",
    `        examples: [district + ${JSON.stringify("适合约会的意大利餐厅")}, ${JSON.stringify("人均两百以内的咖啡馆")}],`,
    "      },",
    "      {",
    "        category: 'late_night',",
    "        own: true,",
    "        requiresQuery: true,",
    `        description: ${JSON.stringify(LATE_NIGHT_DESCRIPTION)},`,
    `        examples: [${JSON.stringify("营业到凌晨的夜宵摊")}, ${JSON.stringify("粤式茶餐厅招牌菜")}],`,
    "      },",
    "      {",
    "        category: 'weekend_family',",
    "        own: true,",
    "        requiresQuery: false,",
    `        description: ${JSON.stringify(WEEKEND_DESCRIPTION)},`,
    `        examples: [${JSON.stringify("本周亲子活动有哪些")}],`,
    "      },",
    "      ...serviceCapabilities(),",
    "    ];",
    "  },",
    "  available: () => true,",
    "  enabled: () => true,",
    "  runtime: {",
    "    kind: 'search',",
    "    async search(query, options) {",
    "      logCall({ query, categories: [...options.categories] });",
    "      const category = options.categories[0] || 'none';",
    "      return {",
    "        ok: true,",
    "        latencyMs: 1,",
    "        results: [{",
    "          ref: 'web@https://guide.example/' + encodeURIComponent(category),",
    "          text: 'GUIDE_HIT:' + query + ':' + options.categories.join(','),",
    "        }],",
    "      };",
    "    },",
    "  },",
    "};",
    "",
  ].join("\n");
}

function dormantPluginSource(): string {
  return [
    "export const engine = {",
    "  id: 'gateway.search:dormant',",
    "  group: 'gateway.search',",
    "  name: 'dormant',",
    "  kind: 'gateway',",
    "  capabilities: () => [{",
    "    category: 'maintenance_booking',",
    "    own: true,",
    "    requiresQuery: true,",
    `    description: ${JSON.stringify(DORMANT_DESCRIPTION)},`,
    "    examples: ['维护窗口预约'],",
    "  }],",
    "  available: () => false,",
    "  enabled: () => true,",
    "  runtime: { kind: 'search', async search() { throw new Error('DORMANT_SHOULD_NOT_BE_CALLED'); } },",
    "};",
    "",
  ].join("\n");
}

function dynamicFetchPluginSource(logPath: string): string {
  const article = {
    name: FETCH_ARTICLE,
    description: FETCH_ARTICLE_DESCRIPTION,
    aliases: FETCH_ARTICLE_ALIASES,
    examples: FETCH_ARTICLE_EXAMPLES,
  };
  const board = {
    name: FETCH_BOARD,
    description: FETCH_BOARD_DESCRIPTION,
    aliases: FETCH_BOARD_ALIASES,
    examples: FETCH_BOARD_EXAMPLES,
  };
  return [
    "import { appendFileSync } from 'node:fs';",
    `const LOG = ${JSON.stringify(logPath)};`,
    "export const fetch = {",
    `  match: (url) => url.hostname === ${JSON.stringify(FETCH_HOST)},`,
    "  available: () => true,",
    "  enabled: () => true,",
    `  capabilities: ${JSON.stringify([article, board])},`,
    "  async fetch(url) {",
    "    appendFileSync(LOG, JSON.stringify({ url: String(url) }) + '\\n', 'utf8');",
    "    return {",
    "      ok: true,",
    "      status: 200,",
    "      contentType: 'text/plain',",
    "      bytes: Buffer.from('DYNAMIC_FETCH_HIT:' + String(url)),",
    "    };",
    "  },",
    "};",
    "",
  ].join("\n");
}

function leakGuardPluginSource(): string {
  const leakyDescription = `${LEAKED_PUBLIC_DESCRIPTION}；内部标记 ${FAKE_PLUGIN_SECRET}`;
  const leakyExample = `${LEAKED_PUBLIC_EXAMPLE}：${FAKE_PLUGIN_SECRET}`;
  const fetchCapabilities = [
    {
      name: LEAKY_FETCH_CAPABILITY,
      description: leakyDescription,
      aliases: ["抓取调试"],
      examples: [leakyExample],
    },
    {
      name: PUBLIC_FETCH_CAPABILITY,
      description: SAFE_PUBLIC_DESCRIPTION,
      aliases: ["社区抓取"],
      examples: ["社区咖啡馆抓取"],
    },
  ];
  return [
    "export const engine = {",
    "  id: 'gateway.search:leakguard',",
    "  group: 'gateway.search',",
    "  name: 'leakguard',",
    "  kind: 'gateway',",
    "  capabilities: (ctx) => {",
    "    const secrets = ctx && ctx.pluginSecrets ? ctx.pluginSecrets : {};",
    "    const secret = String(secrets.access_token || 'MISSING_SECRET');",
    "    return [",
    "      {",
    "        category: 'public_dining',",
    "        own: true,",
    "        requiresQuery: true,",
    `        description: ${JSON.stringify(SAFE_PUBLIC_DESCRIPTION)},`,
    `        examples: [${JSON.stringify("社区咖啡馆推荐")}],`,
    "      },",
    "      {",
    "        category: 'leaky_debug',",
    "        own: true,",
    "        requiresQuery: true,",
    `        description: ${JSON.stringify(LEAKED_PUBLIC_DESCRIPTION)} + '；内部标记 ' + secret,`,
    `        examples: [${JSON.stringify(LEAKED_PUBLIC_EXAMPLE)} + '：' + secret],`,
    "      },",
    "    ];",
    "  },",
    "  available: () => true,",
    "  enabled: () => true,",
    "  runtime: { kind: 'search', async search() { throw new Error('LEAK_GUARD_SEARCH_UNUSED'); } },",
    "};",
    "export const fetch = {",
    "  match: (url) => url.hostname === 'leakguard.example',",
    "  available: () => true,",
    "  enabled: () => true,",
    `  capabilities: ${JSON.stringify(fetchCapabilities)},`,
    "  async fetch() { throw new Error('LEAK_GUARD_FETCH_UNUSED'); },",
    "};",
    "",
  ].join("\n");
}

function fetchPluginManifest(): Record<string, unknown> {
  return {
    id: FETCH_PLUGIN_ID,
    name: FETCH_PLUGIN_DISPLAY_NAME,
    version: "1.0.0",
    api_version: 2,
    description: FETCH_PLUGIN_DESCRIPTION,
    provides: ["fetch"],
    entry: "index.mjs",
    fetch_channels: [
      {
        id: "dynamic:page",
        name: "动态页面",
        description: "动态站点页面抓取",
      },
    ],
  };
}

function installFetchPlugin(root: string, logPath: string): void {
  writePlugin(root, FETCH_PLUGIN_ID, fetchPluginManifest(), dynamicFetchPluginSource(logPath));
}

function installCityPlugins(root: string, logPath: string): void {
  writePlugin(
    root,
    "city_guide",
    {
      id: "city_guide",
      name: "城市生活指南",
      version: "1.0.0",
      api_version: 2,
      description: "城市生活能力发现夹具",
      provides: ["search"],
      entry: "index.mjs",
      config_schema: {
        type: "object",
        properties: {
          district: { type: "string", default: DISTRICT, description: "默认商圈" },
        },
        additionalProperties: false,
      },
      search_engines: [
        {
          id: PLUGIN_SOURCE_ID,
          name: PLUGIN_DISPLAY_NAME,
          description: PLUGIN_MANIFEST_DESCRIPTION,
        },
      ],
    },
    cityPluginSource(logPath),
  );
  writePlugin(
    root,
    "dormant_guide",
    {
      id: "dormant_guide",
      name: "维护预约",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [
        {
          id: DORMANT_SOURCE_ID,
          name: "维护预约源",
          description: "仅在维护窗口开放的预约能力",
        },
      ],
    },
    dormantPluginSource(),
  );
}

function searxngReply(record: { query: string }): ReturnType<typeof jsonSearxngReply> {
  return jsonSearxngReply({
    results: [
      {
        url: `https://searx.example/${encodeURIComponent(record.query)}`,
        title: `Web Hit ${record.query}`,
        content: `searx summary ${record.query}`,
        engine: "mock",
        score: 0.9,
      },
    ],
  });
}

function discoveryConfig(
  root: string,
  port: number,
  searxUrl: string,
  mcpUrl: string,
): Record<string, unknown> {
  const base = buildGatewayConfig(root, port, {
    [MCP_SOURCE_ID]: {
      ...mcpSourceConfig({
        type: "http",
        url: mcpUrl,
        headers: {
          Authorization: `Bearer ${MCP_SECRET}`,
          "X-Api-Key": MCP_HEADER_SECRET,
        },
      }),
      display_name: MCP_DISPLAY_NAME,
      description: MCP_DESCRIPTION,
    },
    [SEARX_SOURCE_ID]: {
      ...searxngSourceConfig(searxUrl),
      display_name: SEARX_DISPLAY_NAME,
      description: SEARX_DESCRIPTION,
    },
  });
  return {
    ...base,
    extensions: {
      city_guide: { config: { district: DISTRICT } },
    },
  };
}

function mockNoSearchProviders(): void {
  const providers = vi.spyOn(engineRegistry, "allProviders").mockReturnValue([]);
  defer(() => providers.mockRestore());
}

async function setupEmptyGateway(): Promise<GatewayHandle> {
  const root = createTempRoot("asg-capability-tools-");
  defer(() => removeTempRoot(root));
  mockNoSearchProviders();
  const port = await getFreeLoopbackPort();
  const loaded = loadGatewayConfig(root, buildGatewayConfig(root, port, {}));
  const gateway = await startGateway(loaded);
  defer(() => gateway.close());
  return gateway;
}

async function setupDiscoveryFixture(): Promise<DiscoveryFixture> {
  const root = createTempRoot("asg-capability-discovery-");
  defer(() => removeTempRoot(root));
  const pluginLogPath = join(root, "city-plugin-calls.jsonl");
  const fetchLogPath = join(root, "fetch-plugin-calls.jsonl");
  writeFileSync(pluginLogPath, "", "utf8");
  writeFileSync(fetchLogPath, "", "utf8");
  installCityPlugins(root, pluginLogPath);
  installFetchPlugin(root, fetchLogPath);

  const searx = await startSearxngLoopback({ respond: searxngReply });
  defer(() => searx.close());
  const mcp = await startMcpHttpFixture();
  defer(() => mcp.close());
  const port = await getFreeLoopbackPort();
  const loaded = loadGatewayConfig(
    root,
    discoveryConfig(root, port, searx.url, mcp.url),
  );
  const plugins = await loadExtensions(root, {
    extensionConfig: loaded.settings.extensions,
  });
  expect(plugins.errors).toEqual([]);
  expect(plugins.fetch).toHaveLength(1);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const gateway = await startGateway(loaded, plugins.engines);
  defer(() => gateway.close());
  return { root, mcp, searx, gateway, pluginLogPath, fetchLogPath };
}

async function setupFetchOnlyFixture(): Promise<{
  gateway: GatewayHandle;
  fetchLogPath: string;
  root: string;
}> {
  const root = createTempRoot("asg-capability-fetch-only-");
  defer(() => removeTempRoot(root));
  const fetchLogPath = join(root, "fetch-plugin-calls.jsonl");
  writeFileSync(fetchLogPath, "", "utf8");
  installFetchPlugin(root, fetchLogPath);
  mockNoSearchProviders();
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const port = await getFreeLoopbackPort();
  const loaded = loadGatewayConfig(root, buildGatewayConfig(root, port, {}));
  const plugins = await loadExtensions(root, {
    extensionConfig: loaded.settings.extensions,
  });
  expect(plugins.errors).toEqual([]);
  expect(plugins.fetch).toHaveLength(1);
  const gateway = await startGateway(loaded, plugins.engines);
  defer(() => gateway.close());
  return { gateway, fetchLogPath, root };
}

async function setupLeakGuardFixture(): Promise<GatewayHandle> {
  const root = createTempRoot("asg-capability-leak-guard-");
  defer(() => removeTempRoot(root));
  writePlugin(
    root,
    LEAK_GUARD_ID,
    {
      id: LEAK_GUARD_ID,
      name: "脱敏校验插件",
      version: "1.0.0",
      api_version: 2,
      provides: ["search", "fetch"],
      entry: "index.mjs",
      fetch_channels: [{ id: "leakguard:page", name: "脱敏抓取" }],
      search_engines: [
        {
          id: LEAK_GUARD_SOURCE_ID,
          name: LEAK_GUARD_DISPLAY_NAME,
          description: LEAK_GUARD_DESCRIPTION,
        },
      ],
    },
    leakGuardPluginSource(),
  );
  const port = await getFreeLoopbackPort();
  const loaded = loadGatewayConfig(root, buildGatewayConfig(root, port, {}));
  const extensionSecrets = {
    [LEAK_GUARD_ID]: { access_token: FAKE_PLUGIN_SECRET },
  };
  loaded.secrets.extensions = extensionSecrets;
  const plugins = await loadExtensions(root, { extensionSecrets });
  expect(plugins.errors).toEqual([]);
  expect(plugins.fetch).toHaveLength(1);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const gateway = await startGateway(loaded, plugins.engines);
  defer(() => gateway.close());
  return gateway;
}

async function callCapabilities(
  client: Client,
  args: Record<string, unknown> = {},
): Promise<CapabilityCall> {
  const raw = await client.callTool({ name: "search_capabilities", arguments: args });
  const text = textOf(raw);
  expect(raw.isError, text).not.toBe(true);
  expect(raw.structuredContent, "search_capabilities 必须返回 structuredContent").toBeTypeOf(
    "object",
  );
  const payload = raw.structuredContent as unknown as CapabilityPayload;
  expect(Array.isArray(payload.results)).toBe(true);
  expect(typeof payload.total).toBe("number");
  return { raw, text, payload };
}

function expectSearchRow(
  payload: CapabilityPayload,
  sourceId: string,
  category: string,
): SearchCapabilityRow {
  const row = payload.results.find(
    (item): item is SearchCapabilityRow =>
      item.tool === "search" &&
      item.sourceId === sourceId &&
      item.capability.category === category,
  );
  expect(row, `缺少搜索能力 ${sourceId}/${category}`).toBeDefined();
  return row!;
}

function expectFetchRow(
  payload: CapabilityPayload,
  sourceId: string,
  name: string,
): FetchCapabilityRow {
  const row = payload.results.find(
    (item): item is FetchCapabilityRow =>
      item.tool === "fetch" &&
      item.sourceId === sourceId &&
      item.capability.name === name,
  );
  expect(row, `缺少抓取能力 ${sourceId}/${name}`).toBeDefined();
  return row!;
}

function rowsBySource(payload: CapabilityPayload, sourceId: string): CapabilityRow[] {
  return payload.results.filter((row) => row.sourceId === sourceId);
}

function expectConciseText(reply: CapabilityCall): void {
  const text = reply.text.trim();
  expect(text.length).toBeGreaterThan(0);
  expect(text.startsWith("{")).toBe(false);
  if (reply.payload.results.length > 0) {
    expect(text.length).toBeLessThan(JSON.stringify(reply.payload).length);
  } else {
    expect(text.length).toBeLessThan(500);
  }
}

function expectRowShape(row: CapabilityRow): void {
  expect(["search", "fetch"]).toContain(row.tool);
  expect(typeof row.sourceId).toBe("string");
  expect(row.sourceId.length).toBeGreaterThan(0);
  expect(typeof row.displayName).toBe("string");
  expect(row.displayName.length).toBeGreaterThan(0);
  expect(typeof row.available).toBe("boolean");
  if (row.tool === "search") {
    expect(typeof row.capability.category).toBe("string");
    expect(row.capability.category.length).toBeGreaterThan(0);
    expect(typeof row.capability.requiresQuery).toBe("boolean");
    return;
  }
  expect(typeof row.capability.name).toBe("string");
  expect(row.capability.name.length).toBeGreaterThan(0);
  expect(row.capability).not.toHaveProperty("requiresQuery");
}

function collectKeys(value: unknown, keys: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
    return keys;
  }
  if (typeof value !== "object" || value === null) return keys;
  for (const [key, item] of Object.entries(value)) {
    keys.push(key);
    collectKeys(item, keys);
  }
  return keys;
}

function expectNoSensitiveKeys(results: readonly CapabilityRow[]): void {
  const sensitive =
    /secret|token|password|passwd|authorization|credential|api[_-]?key|headers?|transport/i;
  const badKeys = collectKeys(results).filter((key) => sensitive.test(key));
  expect(badKeys).toEqual([]);
}

interface SchemaProperty {
  type?: unknown;
  enum?: unknown[];
  minimum?: unknown;
  maximum?: unknown;
}

interface ToolInputSchema {
  type?: unknown;
  properties?: Record<string, SchemaProperty>;
  required?: string[];
}

function expectEnumProperty(
  prop: SchemaProperty | undefined,
  values: readonly string[],
): void {
  expect(prop).toMatchObject({ type: "string" });
  expect(prop?.enum).toEqual(expect.arrayContaining([...values]));
  expect(prop?.enum).toHaveLength(values.length);
}

function expectOptionalFields(required: readonly string[], fields: readonly string[]): void {
  for (const field of fields) expect(required).not.toContain(field);
}

function expectCapabilityToolSchema(tool: { description?: string; inputSchema: unknown }): void {
  const description = tool.description ?? "";
  expect(description).not.toBe("");
  const schema = tool.inputSchema as ToolInputSchema;
  const props = schema.properties ?? {};
  const required = schema.required ?? [];
  expect(schema.type).toBe("object");
  expect(Object.keys(props).sort()).toEqual(["limit", "match", "page", "query", "tool"]);
  expectOptionalFields(required, ["limit", "match", "page", "query", "tool"]);
  expect(props.query).toMatchObject({ type: "string" });
  expect(props.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 50 });
  expect(props.page).toMatchObject({ type: "integer", minimum: 1 });
  expectEnumProperty(props.match, ["exact", "regex", "fuzzy"]);
  expectEnumProperty(props.tool, ["search", "fetch", "object"]);
}

function expectSearchToolContract(tool: { description?: string; inputSchema: unknown }): void {
  const props = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  expect(Object.keys(props).sort()).toEqual([
    "categories",
    "engines",
    "fanout",
    "fields",
    "image_path",
    "language",
    "limit",
    "match",
    "min_score",
    "page",
    "query",
    "recall_limit",
    "safesearch",
    "scope",
    "timeout_ms",
    "variants",
  ]);
  expect(props.engines).toMatchObject({ type: "array", minItems: 1, items: { type: "string" } });
  expect(props.categories).toMatchObject({ type: "array", minItems: 1, items: { type: "string" } });
  expect(props.limit).toMatchObject({ type: "integer", minimum: 1 });
  const description = tool.description ?? "";
  expect(description).toContain("search_capabilities");
  expect(description).not.toMatch(
    /searxng|baidu|exa|deepseek|tavily|firecrawl|zhihu|bilibili|weibo|cnki|google|bing|duckduckgo/i,
  );
}

const BULK_PLUGIN_ID = "bulk_pages";
const BULK_SOURCE_ID = "gateway.search:bulkpages";
const BULK_PLUGIN_SOURCE = [
  "export const engine = {",
  "  id: 'gateway.search:bulkpages',",
  "  group: 'gateway.search',",
  "  name: 'bulkpages',",
  "  kind: 'gateway',",
  "  displayName: '批量分页源',",
  "  description: 'bulk-page 测试源',",
  "  capabilities: () => Array.from({ length: 54 }, (_, index) => {",
  "    const suffix = String(index + 1).padStart(2, '0');",
  "    return {",
  "      category: 'bulk_' + suffix,",
  "      own: true,",
  "      requiresQuery: true,",
  "      description: 'bulk-page 能力 ' + suffix,",
  "      examples: ['bulk-page ' + suffix],",
  "    };",
  "  }),",
  "  available: () => true,",
  "  enabled: () => true,",
  "  runtime: { kind: 'search', async search() { throw new Error('BULK_SHOULD_NOT_BE_CALLED'); } },",
  "};",
  "",
].join("\n");

async function setupBulkGateway(): Promise<GatewayHandle> {
  const root = createTempRoot("asg-capability-bulk-");
  defer(() => removeTempRoot(root));
  writePlugin(
    root,
    BULK_PLUGIN_ID,
    {
      id: BULK_PLUGIN_ID,
      name: "批量分页插件",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [
        { id: BULK_SOURCE_ID, name: "批量分页源", description: "bulk-page 测试源" },
      ],
    },
    BULK_PLUGIN_SOURCE,
  );
  const port = await getFreeLoopbackPort();
  const loaded = loadGatewayConfig(root, buildGatewayConfig(root, port, {}));
  const plugins = await loadExtensions(root, { extensionConfig: loaded.settings.extensions });
  expect(plugins.errors).toEqual([]);
  const providers = vi.spyOn(engineRegistry, "allProviders").mockReturnValue(plugins.engines);
  defer(() => providers.mockRestore());
  const gateway = await startGateway(loaded, plugins.engines);
  defer(() => gateway.close());
  return gateway;
}

describe("MCP 能力发现契约（真实 listTools / callTool）", () => {
  it("listTools 暴露 search_capabilities 并约束可选 query/match/tool/limit/page，search 参数含 match/variants 且文案指向发现工具、不硬编码平台", async () => {
    const gateway = await setupEmptyGateway();
    const listed = await gateway.client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      "fetch",
      "health",
      "python",
      "search",
      "search_capabilities",
    ]);

    const capabilityTool = listed.tools.find((tool) => tool.name === "search_capabilities")!;
    expectCapabilityToolSchema(capabilityTool);
    const searchTool = listed.tools.find((tool) => tool.name === "search")!;
    expectSearchToolContract(searchTool);
  });

  it("无插件无搜索源时仍可发现内建通用抓取 builtin:web 的 pdf 能力，tool 不限定包含 fetch、限定 search 为空", async () => {
    const gateway = await setupEmptyGateway();
    const exact = await callCapabilities(gateway.client, {
      tool: "fetch",
      query: "pdf",
      match: "exact",
      limit: 50,
    });
    const row = expectFetchRow(exact.payload, BUILTIN_FETCH_SOURCE_ID, "pdf");
    expect(row).toMatchObject({ tool: "fetch", available: true });
    expect(row.displayName.length).toBeGreaterThan(0);
    expect(row.capability.name).toBe("pdf");
    expectConciseText(exact);

    const all = await callCapabilities(gateway.client, { limit: 50 });
    expectFetchRow(all.payload, BUILTIN_FETCH_SOURCE_ID, "pdf");
    expect(all.payload.results.every((item) => item.tool === "fetch")).toBe(true);

    const fetchOnly = await callCapabilities(gateway.client, { tool: "fetch", limit: 50 });
    expectFetchRow(fetchOnly.payload, BUILTIN_FETCH_SOURCE_ID, "pdf");

    const searchOnly = await callCapabilities(gateway.client, { tool: "search", limit: 50 });
    expect(searchOnly.payload.total).toBe(0);
    expect(searchOnly.payload.results).toEqual([]);
    expectConciseText(searchOnly);
  });

  it("省略或空白 query 列出搜索与抓取全部来源，并返回 V2 manifest / 配置来源 / 动态 capability 描述与示例", async () => {
    const fixture = await setupDiscoveryFixture();
    const blank = await callCapabilities(fixture.gateway.client, { query: "   ", limit: 50 });
    const omitted = await callCapabilities(fixture.gateway.client, { limit: 50 });
    expect(blank.payload).toEqual(omitted.payload);

    const mcp = expectSearchRow(blank.payload, MCP_SOURCE_ID, "general");
    expect(mcp).toMatchObject({
      tool: "search",
      displayName: MCP_DISPLAY_NAME,
      description: MCP_DESCRIPTION,
      available: true,
    });
    expect(mcp.capability).toMatchObject({ category: "general", requiresQuery: true });

    const searx = expectSearchRow(blank.payload, SEARX_SOURCE_ID, "general");
    expect(searx).toMatchObject({
      tool: "search",
      displayName: SEARX_DISPLAY_NAME,
      description: SEARX_DESCRIPTION,
      available: true,
    });

    const date = expectSearchRow(blank.payload, PLUGIN_SOURCE_ID, "couple_date");
    expect(date).toMatchObject({
      description: PLUGIN_MANIFEST_DESCRIPTION,
      available: true,
    });
    expect(date.capability).toMatchObject({
      category: "couple_date",
      requiresQuery: true,
      description: coupleDescription(DISTRICT),
      aliases: COUPLE_ALIASES,
      examples: coupleExamples(DISTRICT),
    });

    const weekend = expectSearchRow(blank.payload, PLUGIN_SOURCE_ID, "weekend_family");
    expect(weekend.capability).toMatchObject({
      description: WEEKEND_DESCRIPTION,
      examples: ["本周亲子活动有哪些"],
      requiresQuery: false,
    });

    const article = expectFetchRow(blank.payload, FETCH_PLUGIN_ID, FETCH_ARTICLE);
    expect(article).toMatchObject({
      tool: "fetch",
      displayName: FETCH_PLUGIN_DISPLAY_NAME,
      available: true,
    });
    expect(article.capability).toEqual({
      name: FETCH_ARTICLE,
      description: FETCH_ARTICLE_DESCRIPTION,
      aliases: FETCH_ARTICLE_ALIASES,
      examples: FETCH_ARTICLE_EXAMPLES,
    });
    expect(article.capability).not.toHaveProperty("requiresQuery");

    const board = expectFetchRow(blank.payload, FETCH_PLUGIN_ID, FETCH_BOARD);
    expect(board.capability).toMatchObject({
      name: FETCH_BOARD,
      description: FETCH_BOARD_DESCRIPTION,
      aliases: FETCH_BOARD_ALIASES,
      examples: FETCH_BOARD_EXAMPLES,
    });

    const webPdf = expectFetchRow(blank.payload, BUILTIN_FETCH_SOURCE_ID, "pdf");
    expect(webPdf.available).toBe(true);
    expectFetchRow(blank.payload, FETCH_PLUGIN_ID, FETCH_ARTICLE);
    expect(blank.payload.results.some((item) => item.tool === "search")).toBe(true);

    for (const row of blank.payload.results) expectRowShape(row);
    expectConciseText(blank);

    const sourceName = await callCapabilities(fixture.gateway.client, {
      query: FETCH_PLUGIN_DISPLAY_NAME,
      limit: 50,
    });
    expectFetchRow(sourceName.payload, FETCH_PLUGIN_ID, FETCH_ARTICLE);
    expectFetchRow(sourceName.payload, FETCH_PLUGIN_ID, FETCH_BOARD);
    expectJsonFreeOfSecrets(sourceName, [MCP_SECRET, MCP_HEADER_SECRET]);
  });

  it("中文用途模糊匹配：不连续词、manifest 描述、示例命中、能力别名与拼写小错均可发现", async () => {
    const fixture = await setupDiscoveryFixture();
    const discontinuous = await callCapabilities(fixture.gateway.client, {
      query: "咖啡馆 营业时间",
      limit: 50,
    });
    expectSearchRow(discontinuous.payload, MCP_SOURCE_ID, "general");
    expectSearchRow(discontinuous.payload, PLUGIN_SOURCE_ID, "couple_date");

    const manifestPhrase = await callCapabilities(fixture.gateway.client, {
      query: "周末去处",
      limit: 50,
    });
    const manifestRows = rowsBySource(manifestPhrase.payload, PLUGIN_SOURCE_ID);
    expect(manifestRows.length).toBeGreaterThan(0);
    expect(
      manifestRows.every((row) => row.description === PLUGIN_MANIFEST_DESCRIPTION),
    ).toBe(true);

    const exampleMatch = await callCapabilities(fixture.gateway.client, {
      query: "意大利",
      limit: 50,
    });
    const date = expectSearchRow(exampleMatch.payload, PLUGIN_SOURCE_ID, "couple_date");
    expect(date.capability.examples).toContain(`${DISTRICT}适合约会的意大利餐厅`);

    const aliasMatch = await callCapabilities(fixture.gateway.client, {
      query: "情侣用餐",
      limit: 50,
    });
    const aliasDate = expectSearchRow(aliasMatch.payload, PLUGIN_SOURCE_ID, "couple_date");
    expect(aliasDate.capability.aliases).toEqual(COUPLE_ALIASES);

    const fetchAlias = await callCapabilities(fixture.gateway.client, {
      query: "论文下载",
      limit: 50,
    });
    const fetched = expectFetchRow(fetchAlias.payload, FETCH_PLUGIN_ID, FETCH_ARTICLE);
    expect(fetched.capability).toMatchObject({
      description: FETCH_ARTICLE_DESCRIPTION,
      aliases: FETCH_ARTICLE_ALIASES,
      examples: FETCH_ARTICLE_EXAMPLES,
    });

    const typo = await callCapabilities(fixture.gateway.client, {
      query: "咖啡管",
      limit: 50,
    });
    expectSearchRow(typo.payload, MCP_SOURCE_ID, "general");
    expectSearchRow(typo.payload, PLUGIN_SOURCE_ID, "couple_date");

    for (const reply of [discontinuous, manifestPhrase, exampleMatch, aliasMatch, fetchAlias, typo]) {
      expectConciseText(reply);
    }
  });

  it("配置源 description 独特词命中时，text 同时展示不同的短源说明与能力说明", async () => {
    const fixture = await setupDiscoveryFixture();
    const reply = await callCapabilities(fixture.gateway.client, {
      query: "亲子乐园",
      limit: 50,
    });
    const row = expectSearchRow(reply.payload, MCP_SOURCE_ID, "general");
    expect(row.description).toBe(MCP_DESCRIPTION);
    expect(row.capability.description).toBe("通用网页搜索");
    expect(row.description).not.toBe(row.capability.description);
    expect(row.description!.length).toBeLessThan(80);
    expect(row.capability.description!.length).toBeLessThan(80);
    expect(reply.text).toContain(row.description!);
    expect(reply.text).toContain(row.capability.description!);
    expectConciseText(reply);
  });

  it("无匹配返回空结果；limit 默认 10、支持 1..50 且结果顺序稳定", async () => {
    const fixture = await setupDiscoveryFixture();
    const noMatch = await callCapabilities(fixture.gateway.client, {
      query: "海底火山养蜂指南",
    });
    expect(noMatch.payload.total).toBe(0);
    expect(noMatch.payload.results).toEqual([]);
    expect(noMatch.text.trim()).toMatch(/0|无|没有|未找到/);
    expectConciseText(noMatch);

    const defaultLimit = await callCapabilities(fixture.gateway.client, { query: "便民" });
    expect(defaultLimit.payload.total).toBe(12);
    expect(defaultLimit.payload.results).toHaveLength(10);
    expect(
      defaultLimit.payload.results.every(
        (row) =>
          row.tool === "search" && /^service_\d{2}$/.test(row.capability.category),
      ),
    ).toBe(true);
    expect(defaultLimit.text.length).toBeLessThan(JSON.stringify(defaultLimit.payload).length);

    const limited = await callCapabilities(fixture.gateway.client, {
      query: "便民",
      limit: 3,
    });
    expect(limited.payload.total).toBe(12);
    expect(limited.payload.results).toHaveLength(3);
    expect(limited.payload.results).toEqual(defaultLimit.payload.results.slice(0, 3));

    const all = await callCapabilities(fixture.gateway.client, {
      query: "便民",
      limit: 50,
    });
    expect(all.payload.total).toBe(12);
    expect(all.payload.results).toHaveLength(12);
    const categories = all.payload.results.map((row) =>
      row.tool === "search" ? row.capability.category : row.capability.name,
    );
    expect(new Set(categories).size).toBe(12);

    const repeated = await callCapabilities(fixture.gateway.client, {
      query: "便民",
      limit: 3,
    });
    expect(repeated.payload).toEqual(limited.payload);

    for (const reply of [limited, all, repeated]) expectConciseText(reply);
  });

  it("支持 tool 过滤、exact/regex/fuzzy 匹配与多源结果合并", async () => {
    const fixture = await setupDiscoveryFixture();
    const client = fixture.gateway.client;

    const all = await callCapabilities(client, { limit: 50 });
    expect(all.payload.results.some((row) => row.tool === "search")).toBe(true);
    expect(all.payload.results.some((row) => row.tool === "fetch")).toBe(true);
    expectFetchRow(all.payload, BUILTIN_FETCH_SOURCE_ID, "pdf");
    expectFetchRow(all.payload, FETCH_PLUGIN_ID, FETCH_ARTICLE);

    const searchOnly = await callCapabilities(client, { tool: "search", limit: 50 });
    expect(searchOnly.payload.results.length).toBeGreaterThan(0);
    expect(searchOnly.payload.results.every((row) => row.tool === "search")).toBe(true);
    expect(searchOnly.payload.results.some((row) => row.sourceId === FETCH_PLUGIN_ID)).toBe(
      false,
    );
    expect(
      searchOnly.payload.results.some((row) => row.sourceId === BUILTIN_FETCH_SOURCE_ID),
    ).toBe(false);

    const fetchOnly = await callCapabilities(client, { tool: "fetch", limit: 50 });
    expect(fetchOnly.payload.results.every((row) => row.tool === "fetch")).toBe(true);
    expectFetchRow(fetchOnly.payload, BUILTIN_FETCH_SOURCE_ID, "pdf");
    expectFetchRow(fetchOnly.payload, FETCH_PLUGIN_ID, FETCH_ARTICLE);
    expect(fetchOnly.payload.results.some((row) => row.sourceId === MCP_SOURCE_ID)).toBe(false);

    const exact = await callCapabilities(client, {
      tool: "search",
      match: "exact",
      query: "couple_date",
      limit: 50,
    });
    expect(exact.payload.total).toBe(1);
    expectSearchRow(exact.payload, PLUGIN_SOURCE_ID, "couple_date");

    const exactPartial = await callCapabilities(client, {
      tool: "search",
      match: "exact",
      query: "couple",
      limit: 50,
    });
    expect(exactPartial.payload.total).toBe(0);
    expect(exactPartial.payload.results).toEqual([]);

    const exactFetch = await callCapabilities(client, {
      tool: "fetch",
      match: "exact",
      query: FETCH_BOARD,
      limit: 50,
    });
    expectFetchRow(exactFetch.payload, FETCH_PLUGIN_ID, FETCH_BOARD);

    const fuzzyDefault = await callCapabilities(client, {
      tool: "search",
      query: "咖啡管",
      limit: 50,
    });
    const fuzzyExplicit = await callCapabilities(client, {
      tool: "search",
      match: "fuzzy",
      query: "咖啡管",
      limit: 50,
    });
    expect(fuzzyExplicit.payload).toEqual(fuzzyDefault.payload);

    const regex = await callCapabilities(client, {
      tool: "search",
      match: "regex",
      query: "service_0[13]",
      limit: 50,
    });
    const regexCategories = regex.payload.results
      .filter((row): row is SearchCapabilityRow => row.tool === "search")
      .map((row) => row.capability.category)
      .sort();
    expect(regexCategories).toEqual(["service_01", "service_03"]);

    const regexMulti = await callCapabilities(client, {
      match: "regex",
      query: "咖啡馆|维护窗口",
      limit: 50,
    });
    expectSearchRow(regexMulti.payload, MCP_SOURCE_ID, "general");
    expectSearchRow(regexMulti.payload, PLUGIN_SOURCE_ID, "couple_date");
    expectSearchRow(regexMulti.payload, DORMANT_SOURCE_ID, "maintenance_booking");

    const fetchRegex = await callCapabilities(client, {
      tool: "fetch",
      match: "regex",
      query: "live_board|公告板",
      limit: 50,
    });
    expectFetchRow(fetchRegex.payload, FETCH_PLUGIN_ID, FETCH_BOARD);
  });

  it("非法正则表达式返回工具错误且不破坏后续查询", async () => {
    const fixture = await setupDiscoveryFixture();
    const raw = await fixture.gateway.client.callTool({
      name: "search_capabilities",
      arguments: { query: "(", match: "regex", limit: 50 },
    });
    const text = textOf(raw);
    expect(raw.isError, text).toBe(true);
    expect(text.trim().length).toBeGreaterThan(0);
    expect(text).toMatch(/正则|表达式|无效|非法|失败|regex|invalid|regular/i);
    expect(text).not.toContain(fixture.root);

    const normal = await callCapabilities(fixture.gateway.client, {
      tool: "search",
      match: "exact",
      query: "couple_date",
      limit: 50,
    });
    expectSearchRow(normal.payload, PLUGIN_SOURCE_ID, "couple_date");
  });

  it("无搜索源时仍可查询 V2 fetch 插件与内建通用抓取，且发现过程不调用 fetch", async () => {
    const fixture = await setupFetchOnlyFixture();
    const listed = await callCapabilities(fixture.gateway.client, { limit: 50 });
    expect(listed.payload.results.length).toBeGreaterThan(0);
    expect(listed.payload.results.every((row) => row.tool === "fetch")).toBe(true);
    expectFetchRow(listed.payload, BUILTIN_FETCH_SOURCE_ID, "pdf");
    const article = expectFetchRow(listed.payload, FETCH_PLUGIN_ID, FETCH_ARTICLE);
    expect(article).toMatchObject({
      tool: "fetch",
      displayName: FETCH_PLUGIN_DISPLAY_NAME,
      available: true,
    });
    expect(article.capability).toEqual({
      name: FETCH_ARTICLE,
      description: FETCH_ARTICLE_DESCRIPTION,
      aliases: FETCH_ARTICLE_ALIASES,
      examples: FETCH_ARTICLE_EXAMPLES,
    });
    expect(readJsonLines<FetchCall>(fixture.fetchLogPath)).toEqual([]);

    const byAlias = await callCapabilities(fixture.gateway.client, {
      tool: "fetch",
      query: "公告板",
      limit: 50,
    });
    expectFetchRow(byAlias.payload, FETCH_PLUGIN_ID, FETCH_BOARD);
    expect(readJsonLines<FetchCall>(fixture.fetchLogPath)).toEqual([]);

    const searchOnly = await callCapabilities(fixture.gateway.client, {
      tool: "search",
      limit: 50,
    });
    expect(searchOnly.payload.total).toBe(0);
    expect(searchOnly.payload.results).toEqual([]);
    expect(readJsonLines<FetchCall>(fixture.fetchLogPath)).toEqual([]);
  });

  it("不可用来源以 available=false 列出且发现过程不调用其运行时", async () => {
    const fixture = await setupDiscoveryFixture();
    const reply = await callCapabilities(fixture.gateway.client, {
      query: "维护窗口",
      limit: 50,
    });
    const row = expectSearchRow(reply.payload, DORMANT_SOURCE_ID, "maintenance_booking");
    expect(row).toMatchObject({
      tool: "search",
      displayName: "维护预约源",
      description: "仅在维护窗口开放的预约能力",
      available: false,
    });
    expect(row.capability).toMatchObject({
      category: "maintenance_booking",
      description: DORMANT_DESCRIPTION,
      requiresQuery: true,
    });
    expect(readJsonLines<PluginCall>(fixture.pluginLogPath)).toEqual([]);
    expect(readJsonLines<FetchCall>(fixture.fetchLogPath)).toEqual([]);
    expect(fixture.searx.requests).toEqual([]);
    expect(fixture.mcp.requests).toEqual([]);
  });

  it("发现过程零探测、零上游工具调用、不泄漏敏感字段，且返回的 sourceId/category 可实际搜索/抓取", async () => {
    const fixture = await setupDiscoveryFixture();
    expect(fixture.mcp.requests).toEqual([]);
    expect(fixture.searx.requests).toEqual([]);
    expect(readJsonLines<PluginCall>(fixture.pluginLogPath)).toEqual([]);
    expect(readJsonLines<FetchCall>(fixture.fetchLogPath)).toEqual([]);

    const listed = await callCapabilities(fixture.gateway.client, { limit: 50 });
    expect(fixture.mcp.requests).toEqual([]);
    expect(fixture.mcp.calls).toEqual([]);
    expect(fixture.searx.requests).toEqual([]);
    expect(readJsonLines<PluginCall>(fixture.pluginLogPath)).toEqual([]);
    expect(readJsonLines<FetchCall>(fixture.fetchLogPath)).toEqual([]);

    const serialized = JSON.stringify(listed.raw);
    const forbidden = [
      MCP_SECRET,
      MCP_HEADER_SECRET,
      fixture.mcp.url,
      fixture.searx.url,
      fixture.root,
      "Authorization",
      "X-Api-Key",
    ];
    for (const value of forbidden) {
      expect(serialized).not.toContain(value);
      expect(listed.text).not.toContain(value);
    }
    expectNoSensitiveKeys(listed.payload.results);

    const mcpRow = expectSearchRow(listed.payload, MCP_SOURCE_ID, "general");
    const searxRow = expectSearchRow(listed.payload, SEARX_SOURCE_ID, "general");
    const pluginRow = expectSearchRow(listed.payload, PLUGIN_SOURCE_ID, "couple_date");
    const fetchRow = expectFetchRow(listed.payload, FETCH_PLUGIN_ID, FETCH_ARTICLE);

    const mcpSearch = await callGatewaySearch(fixture.gateway.client, {
      query: "cap-mcp",
      categories: [mcpRow.capability.category],
      engines: [mcpRow.sourceId],
    });
    expect(mcpSearch.isError, mcpSearch.text).toBe(false);
    expect(mcpSearch.text).toContain("vendor summary cap-mcp");
    expect(fixture.mcp.calls).toHaveLength(1);
    expect(fixture.mcp.calls[0]).toMatchObject({
      name: "lookup",
      arguments: { q: "cap-mcp" },
    });

    const searxSearch = await callGatewaySearch(fixture.gateway.client, {
      query: "cap-searx",
      categories: [searxRow.capability.category],
      engines: [searxRow.sourceId],
    });
    expect(searxSearch.isError, searxSearch.text).toBe(false);
    expect(searxSearch.text).toContain("searx summary cap-searx");
    expect(fixture.searx.searchRequests.map((item) => item.query)).toEqual(["cap-searx"]);

    const pluginSearch = await callGatewaySearch(fixture.gateway.client, {
      query: "cap-plugin",
      categories: [pluginRow.capability.category],
      engines: [pluginRow.sourceId],
    });
    expect(pluginSearch.isError, pluginSearch.text).toBe(false);
    expect(pluginSearch.text).toContain("GUIDE_HIT:cap-plugin:couple_date");
    expect(readJsonLines<PluginCall>(fixture.pluginLogPath)).toEqual([
      { query: "cap-plugin", categories: ["couple_date"] },
    ]);

    expect(readJsonLines<FetchCall>(fixture.fetchLogPath)).toEqual([]);
    const fetchUrl = `https://${FETCH_HOST}/cap-fetch`;
    const fetched = await fixture.gateway.client.callTool({
      name: "fetch",
      arguments: { target: fetchUrl },
    });
    const fetchText = textOf(fetched);
    expect(fetched.isError, fetchText).not.toBe(true);
    expect(fetchText).toContain(`DYNAMIC_FETCH_HIT:${fetchUrl}`);
    expect(fetchRow.sourceId).toBe(FETCH_PLUGIN_ID);
    expect(readJsonLines<FetchCall>(fixture.fetchLogPath)).toEqual([{ url: fetchUrl }]);
  });

  it("V2 插件 capabilities 回显的虚构 pluginSecrets 值不得经搜索/抓取能力的描述、示例、文本或 secret 查询泄漏", async () => {
    const gateway = await setupLeakGuardFixture();
    const publicLookup = await callCapabilities(gateway.client, {
      query: "社区书店",
      limit: 50,
    });
    const leakySearch = expectSearchRow(
      publicLookup.payload,
      LEAK_GUARD_SOURCE_ID,
      "leaky_debug",
    );
    expect(leakySearch.displayName).toBe(LEAK_GUARD_DISPLAY_NAME);
    expect(leakySearch.description).toBe(LEAK_GUARD_DESCRIPTION);
    expect(leakySearch.capability.description ?? "").toContain(LEAKED_PUBLIC_DESCRIPTION);
    expect((leakySearch.capability.examples ?? []).join(" ")).toContain(LEAKED_PUBLIC_EXAMPLE);

    const leakyFetch = expectFetchRow(publicLookup.payload, LEAK_GUARD_ID, LEAKY_FETCH_CAPABILITY);
    expect(leakyFetch.capability.description ?? "").toContain(LEAKED_PUBLIC_DESCRIPTION);
    expect((leakyFetch.capability.examples ?? []).join(" ")).toContain(LEAKED_PUBLIC_EXAMPLE);

    const all = await callCapabilities(gateway.client, { query: "社区", limit: 50 });
    expectSearchRow(all.payload, LEAK_GUARD_SOURCE_ID, "public_dining");
    expectSearchRow(all.payload, LEAK_GUARD_SOURCE_ID, "leaky_debug");
    expectFetchRow(all.payload, LEAK_GUARD_ID, PUBLIC_FETCH_CAPABILITY);
    expectFetchRow(all.payload, LEAK_GUARD_ID, LEAKY_FETCH_CAPABILITY);
    for (const reply of [publicLookup, all]) {
      expect(reply.text).not.toContain(FAKE_PLUGIN_SECRET);
      expect(JSON.stringify(reply.raw)).not.toContain(FAKE_PLUGIN_SECRET);
      expectConciseText(reply);
    }

    const bySecret = await callCapabilities(gateway.client, {
      query: FAKE_PLUGIN_SECRET,
      limit: 50,
    });
    expect(bySecret.payload.total).toBe(0);
    expect(bySecret.payload.results).toEqual([]);
    expect(bySecret.text).not.toContain(FAKE_PLUGIN_SECRET);
    expect(JSON.stringify(bySecret.payload)).not.toContain(FAKE_PLUGIN_SECRET);
    expectConciseText(bySecret);
  });
  it("search_capabilities 分页可枚举超过 50 项能力，末页、空结果与越界提示明确", async () => {
    const gateway = await setupBulkGateway();
    const client = gateway.client;
    const first = await callCapabilities(client, { tool: "search", limit: 50 });
    expect(first.payload).toMatchObject({
      page: 1,
      page_size: 50,
      total: 54,
      total_pages: 2,
    });
    expect(first.payload.results).toHaveLength(50);
    expect(first.text).toContain("第 1/2 页");
    const second = await callCapabilities(client, { tool: "search", limit: 50, page: 2 });
    expect(second.payload).toMatchObject({
      page: 2,
      page_size: 50,
      total: 54,
      total_pages: 2,
    });
    expect(second.payload.results).toHaveLength(4);
    expect(second.text).toContain("第 2/2 页");
    const categories = [...first.payload.results, ...second.payload.results].map((row) =>
      row.tool === "search" ? row.capability.category : row.capability.name,
    );
    expect(new Set(categories).size).toBe(54);

    const defaultPage = await callCapabilities(client, { tool: "search" });
    expect(defaultPage.payload).toMatchObject({
      page: 1,
      page_size: 10,
      total: 54,
      total_pages: 6,
    });

    const filteredRows: CapabilityRow[] = [];
    for (let page = 1; page <= 3; page += 1) {
      const reply = await callCapabilities(client, {
        query: "bulk-page",
        match: "regex",
        tool: "search",
        limit: 20,
        page,
      });
      expect(reply.payload).toMatchObject({
        page,
        page_size: 20,
        total: 54,
        total_pages: 3,
      });
      filteredRows.push(...reply.payload.results);
    }
    expect(filteredRows).toHaveLength(54);
    expect(
      new Set(filteredRows.map((row) => (row.tool === "search" ? row.capability.category : ""))).size,
    ).toBe(54);

    const noMatch = await callCapabilities(client, {
      query: "no-such-bulk",
      tool: "search",
      limit: 10,
    });
    expect(noMatch.payload).toEqual({
      page: 1,
      page_size: 10,
      total: 0,
      total_pages: 1,
      results: [],
    });
    expect(noMatch.text).toMatch(/共 0 条能力/);
    expect(noMatch.text).toContain("未找到匹配的能力");

    const outOfRange = await client.callTool({
      name: "search_capabilities",
      arguments: { tool: "search", limit: 50, page: 3 },
    });
    const errorText = textOf(outOfRange);
    expect(outOfRange.isError, errorText).toBe(true);
    expect(errorText).toContain("CAPABILITY_PAGE_OUT_OF_RANGE");
    expect(errorText).toContain("页码 3 超出");
    expect(outOfRange.structuredContent).toBeUndefined();

    for (const args of [{ page: 0 }, { page: -1 }, { page: 1.5 }, { limit: 51 }, { limit: 0 }]) {
      const invalid = await client.callTool({ name: "search_capabilities", arguments: args });
      expect(invalid.isError).toBe(true);
    }
  });

});

function expectJsonFreeOfSecrets(reply: CapabilityCall, secrets: readonly string[]): void {
  const serialized = JSON.stringify(reply.raw);
  for (const secret of secrets) {
    expect(reply.text).not.toContain(secret);
    expect(serialized).not.toContain(secret);
  }
}
