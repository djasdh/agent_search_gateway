import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it } from "vitest";
import { resetExternalEngineProvidersForTests } from "../src/engines/registry.js";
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
const LEAK_GUARD_DISPLAY_NAME = "公开检索源";
const LEAK_GUARD_DESCRIPTION = "公开可展示的中文用途说明，不含任何敏感值";
const FAKE_PLUGIN_SECRET = "fake-plugin-secret-capability-marker";

const WEEKEND_DESCRIPTION = "汇总本周末的亲子展览、手作市集和户外活动";
const LATE_NIGHT_DESCRIPTION = "推荐深夜营业的夜宵摊位和粤式茶餐厅，含排队时长与招牌菜";
const LEAKED_PUBLIC_DESCRIPTION = "公开中文用途：查找社区书店";
const LEAKED_PUBLIC_EXAMPLE = "公开中文示例";
const SAFE_PUBLIC_DESCRIPTION = "公开中文用途：查找社区咖啡馆与早餐店";

interface CapabilityRow {
  sourceId: string;
  displayName: string;
  description?: string;
  category: string;
  descriptionOfCapability?: string;
  examples?: string[];
  requiresQuery: boolean;
  available: boolean;
  [key: string]: unknown;
}

interface CapabilityPayload {
  total: number;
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

interface DiscoveryFixture {
  root: string;
  mcp: McpHttpFixture;
  searx: SearxngLoopback;
  gateway: GatewayHandle;
  pluginLogPath: string;
}

const cleanups: Array<() => Promise<void> | void> = [];

function defer(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  resetExternalEngineProvidersForTests();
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

function leakGuardPluginSource(): string {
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
    "",
  ].join("\n");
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

async function setupEmptyGateway(): Promise<GatewayHandle> {
  const root = createTempRoot("asg-capability-tools-");
  defer(() => removeTempRoot(root));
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
  writeFileSync(pluginLogPath, "", "utf8");
  installCityPlugins(root, pluginLogPath);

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
  const gateway = await startGateway(loaded, plugins.engines);
  defer(() => gateway.close());
  return { root, mcp, searx, gateway, pluginLogPath };
}

async function setupLeakGuardFixture(): Promise<GatewayHandle> {
  const root = createTempRoot("asg-capability-leak-guard-");
  defer(() => removeTempRoot(root));
  writePlugin(
    root,
    "leak_guard",
    {
      id: "leak_guard",
      name: "脱敏校验插件",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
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
  const plugins = await loadExtensions(root, {
    extensionSecrets: {
      leak_guard: { access_token: FAKE_PLUGIN_SECRET },
    },
  });
  expect(plugins.errors).toEqual([]);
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

function expectRow(
  payload: CapabilityPayload,
  sourceId: string,
  category: string,
): CapabilityRow {
  const row = payload.results.find(
    (item) => item.sourceId === sourceId && item.category === category,
  );
  expect(row, `缺少能力 ${sourceId}/${category}`).toBeDefined();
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

function expectNoSensitiveKeys(results: CapabilityRow[]): void {
  const sensitive = /secret|token|password|passwd|authorization|credential|api[_-]?key|headers?|transport/i;
  const badKeys = collectKeys(results).filter((key) => sensitive.test(key));
  expect(badKeys).toEqual([]);
}

function expectCapabilityToolSchema(tool: { description?: string; inputSchema: unknown }): void {
  expect(tool.description ?? "").not.toBe("");
  const schema = tool.inputSchema as {
    type?: unknown;
    properties?: Record<string, unknown>;
    required?: string[];
  };
  expect(schema.type).toBe("object");
  expect(Object.keys(schema.properties ?? {}).sort()).toEqual(["limit", "query"]);
  expect(schema.required ?? []).not.toContain("query");
  expect(schema.required ?? []).not.toContain("limit");
  expect(schema.properties?.query).toMatchObject({ type: "string" });
  expect(schema.properties?.limit).toMatchObject({
    type: "integer",
    minimum: 1,
    maximum: 50,
  });
}

function expectSearchToolContract(tool: { description?: string; inputSchema: unknown }): void {
  const props = (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
  expect(Object.keys(props).sort()).toEqual([
    "categories",
    "engines",
    "fanout",
    "image_path",
    "language",
    "min_score",
    "num_results",
    "query",
    "recall_limit",
    "safesearch",
  ]);
  const description = tool.description ?? "";
  expect(description).toContain("search_capabilities");
  expect(description).not.toMatch(
    /searxng|baidu|exa|deepseek|tavily|firecrawl|zhihu|bilibili|weibo|cnki|google|bing|duckduckgo/i,
  );
}

describe("MCP 能力发现契约（真实 listTools / callTool）", () => {
  it("listTools 暴露 search_capabilities 并约束可选 query / limit，search 参数不变且文案指向发现工具、不硬编码平台", async () => {
    const gateway = await setupEmptyGateway();
    const listed = await gateway.client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      "fetch",
      "health",
      "search",
      "search_capabilities",
    ]);

    const capabilityTool = listed.tools.find((tool) => tool.name === "search_capabilities")!;
    expectCapabilityToolSchema(capabilityTool);
    const searchTool = listed.tools.find((tool) => tool.name === "search")!;
    expectSearchToolContract(searchTool);
  });

  it("省略或空白 query 列出全部来源，并返回 V2 manifest / 配置来源 / 动态 capability 描述与示例", async () => {
    const fixture = await setupDiscoveryFixture();
    const blank = await callCapabilities(fixture.gateway.client, { query: "   ", limit: 50 });
    const omitted = await callCapabilities(fixture.gateway.client, { limit: 50 });
    expect(blank.payload).toEqual(omitted.payload);

    const mcp = expectRow(blank.payload, MCP_SOURCE_ID, "general");
    expect(mcp).toMatchObject({
      displayName: MCP_DISPLAY_NAME,
      description: MCP_DESCRIPTION,
      requiresQuery: true,
      available: true,
    });

    const searx = expectRow(blank.payload, SEARX_SOURCE_ID, "general");
    expect(searx).toMatchObject({
      displayName: SEARX_DISPLAY_NAME,
      description: SEARX_DESCRIPTION,
      requiresQuery: true,
      available: true,
    });

    const date = expectRow(blank.payload, PLUGIN_SOURCE_ID, "couple_date");
    expect(date.displayName).toBe(PLUGIN_DISPLAY_NAME);
    expect(date.description).toBe(PLUGIN_MANIFEST_DESCRIPTION);
    expect(date.descriptionOfCapability).toBe(coupleDescription(DISTRICT));
    expect(date.examples).toEqual(coupleExamples(DISTRICT));
    expect(date).toMatchObject({ requiresQuery: true, available: true });

    const weekend = expectRow(blank.payload, PLUGIN_SOURCE_ID, "weekend_family");
    expect(weekend).toMatchObject({
      description: PLUGIN_MANIFEST_DESCRIPTION,
      descriptionOfCapability: WEEKEND_DESCRIPTION,
      examples: ["本周亲子活动有哪些"],
      requiresQuery: false,
      available: true,
    });

    for (const row of blank.payload.results) {
      expect(typeof row.sourceId).toBe("string");
      expect(row.sourceId.length).toBeGreaterThan(0);
      expect(typeof row.displayName).toBe("string");
      expect(row.displayName.length).toBeGreaterThan(0);
      expect(typeof row.category).toBe("string");
      expect(row.category.length).toBeGreaterThan(0);
      expect(typeof row.requiresQuery).toBe("boolean");
      expect(typeof row.available).toBe("boolean");
    }
    expectConciseText(blank);
  });

  it("中文用途模糊匹配：不连续词、manifest 描述、示例命中与拼写小错均可发现", async () => {
    const fixture = await setupDiscoveryFixture();
    const discontinuous = await callCapabilities(fixture.gateway.client, {
      query: "咖啡馆 营业时间",
      limit: 50,
    });
    expectRow(discontinuous.payload, MCP_SOURCE_ID, "general");
    expectRow(discontinuous.payload, PLUGIN_SOURCE_ID, "couple_date");

    const manifestPhrase = await callCapabilities(fixture.gateway.client, {
      query: "周末去处",
      limit: 50,
    });
    const manifestRows = rowsBySource(manifestPhrase.payload, PLUGIN_SOURCE_ID);
    expect(manifestRows.length).toBeGreaterThan(0);
    expect(manifestRows.every((row) => row.description === PLUGIN_MANIFEST_DESCRIPTION)).toBe(true);

    const exampleMatch = await callCapabilities(fixture.gateway.client, {
      query: "意大利",
      limit: 50,
    });
    expect(expectRow(exampleMatch.payload, PLUGIN_SOURCE_ID, "couple_date").examples).toContain(
      `${DISTRICT}适合约会的意大利餐厅`,
    );

    const typo = await callCapabilities(fixture.gateway.client, {
      query: "咖啡管",
      limit: 50,
    });
    expectRow(typo.payload, MCP_SOURCE_ID, "general");
    expectRow(typo.payload, PLUGIN_SOURCE_ID, "couple_date");

    for (const reply of [discontinuous, manifestPhrase, exampleMatch, typo]) {
      expectConciseText(reply);
    }
  });

  it("配置源 description 独特词命中时，text 同时展示不同的短源说明与能力说明", async () => {
    const fixture = await setupDiscoveryFixture();
    const reply = await callCapabilities(fixture.gateway.client, {
      query: "亲子乐园",
      limit: 50,
    });
    const row = expectRow(reply.payload, MCP_SOURCE_ID, "general");
    expect(row.description).toBe(MCP_DESCRIPTION);
    expect(row.descriptionOfCapability).toBe("通用网页搜索");
    expect(row.description).not.toBe(row.descriptionOfCapability);
    expect(row.description!.length).toBeLessThan(80);
    expect(row.descriptionOfCapability!.length).toBeLessThan(80);
    expect(reply.text).toContain(row.description!);
    expect(reply.text).toContain(row.descriptionOfCapability!);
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
      defaultLimit.payload.results.every((row) => /^service_\d{2}$/.test(row.category)),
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
    expect(new Set(all.payload.results.map((row) => row.category)).size).toBe(12);

    const repeated = await callCapabilities(fixture.gateway.client, {
      query: "便民",
      limit: 3,
    });
    expect(repeated.payload).toEqual(limited.payload);

    for (const reply of [limited, all, repeated]) expectConciseText(reply);
  });

  it("不可用来源以 available=false 列出且发现过程不调用其运行时", async () => {
    const fixture = await setupDiscoveryFixture();
    const reply = await callCapabilities(fixture.gateway.client, {
      query: "维护窗口",
      limit: 50,
    });
    const row = expectRow(reply.payload, DORMANT_SOURCE_ID, "maintenance_booking");
    expect(row).toMatchObject({
      displayName: "维护预约源",
      description: "仅在维护窗口开放的预约能力",
      descriptionOfCapability: DORMANT_DESCRIPTION,
      requiresQuery: true,
      available: false,
    });
    expect(readJsonLines<PluginCall>(fixture.pluginLogPath)).toEqual([]);
    expect(fixture.searx.requests).toEqual([]);
    expect(fixture.mcp.requests).toEqual([]);
  });

  it("发现过程零探测、零上游工具调用、不泄漏敏感字段，且返回的 sourceId/category 可实际搜索", async () => {
    const fixture = await setupDiscoveryFixture();
    expect(fixture.mcp.requests).toEqual([]);
    expect(fixture.searx.requests).toEqual([]);
    expect(readJsonLines<PluginCall>(fixture.pluginLogPath)).toEqual([]);

    const listed = await callCapabilities(fixture.gateway.client, { limit: 50 });
    expect(fixture.mcp.requests).toEqual([]);
    expect(fixture.mcp.calls).toEqual([]);
    expect(fixture.searx.requests).toEqual([]);
    expect(readJsonLines<PluginCall>(fixture.pluginLogPath)).toEqual([]);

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

    const mcpRow = expectRow(listed.payload, MCP_SOURCE_ID, "general");
    const searxRow = expectRow(listed.payload, SEARX_SOURCE_ID, "general");
    const pluginRow = expectRow(listed.payload, PLUGIN_SOURCE_ID, "couple_date");

    const mcpSearch = await callGatewaySearch(fixture.gateway.client, {
      query: "cap-mcp",
      categories: mcpRow.category,
      engines: mcpRow.sourceId,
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
      categories: searxRow.category,
      engines: searxRow.sourceId,
    });
    expect(searxSearch.isError, searxSearch.text).toBe(false);
    expect(searxSearch.text).toContain("searx summary cap-searx");
    expect(fixture.searx.searchRequests.map((item) => item.query)).toEqual(["cap-searx"]);

    const pluginSearch = await callGatewaySearch(fixture.gateway.client, {
      query: "cap-plugin",
      categories: pluginRow.category,
      engines: pluginRow.sourceId,
    });
    expect(pluginSearch.isError, pluginSearch.text).toBe(false);
    expect(pluginSearch.text).toContain("GUIDE_HIT:cap-plugin:couple_date");
    expect(readJsonLines<PluginCall>(fixture.pluginLogPath)).toEqual([
      { query: "cap-plugin", categories: ["couple_date"] },
    ]);
  });

  it("V2 插件 capabilities 回显的虚构 pluginSecrets 值不得经描述、示例、文本或 secret 查询泄漏", async () => {
    const gateway = await setupLeakGuardFixture();
    const publicLookup = await callCapabilities(gateway.client, {
      query: "社区书店",
      limit: 50,
    });
    const leakyRow = expectRow(publicLookup.payload, LEAK_GUARD_SOURCE_ID, "leaky_debug");
    expect(leakyRow.displayName).toBe(LEAK_GUARD_DISPLAY_NAME);
    expect(leakyRow.description).toBe(LEAK_GUARD_DESCRIPTION);
    expect(leakyRow.descriptionOfCapability ?? "").toContain(LEAKED_PUBLIC_DESCRIPTION);
    expect((leakyRow.examples ?? []).join(" ")).toContain(LEAKED_PUBLIC_EXAMPLE);

    const all = await callCapabilities(gateway.client, { query: "社区", limit: 50 });
    expectRow(all.payload, LEAK_GUARD_SOURCE_ID, "public_dining");
    expectRow(all.payload, LEAK_GUARD_SOURCE_ID, "leaky_debug");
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
});
