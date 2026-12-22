import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeGatewayRuntime, createServer } from "../src/server.js";
import { createSilentLogger } from "./helpers/logger.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";

const SEARCH_FIELDS = [
  "ref",
  "title",
  "url",
  "text",
  "sources",
  "engines",
  "score",
  "published_at",
  "range",
  "version",
  "key",
  "image_url",
  "thumbnail_url",
  "resolution",
  "image_format",
  "image_source",
] as const;

let root: string;
let client: Client;
const requests: string[] = [];

async function connect() {
  const settings = makeSettings({
    ad_filter: { enabled: false, level: "off" },
    browser: { enabled: false },
    fetch: { download_dir: join(root, "downloads") },
    search: { sources: { local: { type: "searxng", url: "http://fixture.test", timeout_ms: 3000 } } },
  });
  const server = await createServer(settings, makeSecrets(), createSilentLogger());
  client = new Client({ name: "mcp-search-fields", version: "1" });
  const [outbound, inbound] = InMemoryTransport.createLinkedPair();
  await server.connect(inbound);
  await client.connect(outbound);
}

function fixtureHits(query: string): Array<Record<string, unknown>> {
  if (query.startsWith("empty")) return [];
  const count = query.startsWith("many") ? 12 : 7;
  return Array.from({ length: count }, (_, index) => ({
    url: `https://fixture.test/item-${index}?token=Delta${index}`,
    title: `HeadlineAlpha${index}`,
    content: `SnippetBeta${index}`,
    engine: `EngineGamma${index}`,
    publishedDate: "2026-01-02T03:04:05.000Z",
    score: 0.5,
  }));
}

function stubUpstream(): void {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/config") return Response.json({ categories: ["general"], engines: [] });
    const query = url.searchParams.get("q") ?? "";
    requests.push(query);
    if (query.startsWith("fail")) return new Response("upstream failure", { status: 500 });
    return Response.json({ results: fixtureHits(query) });
  });
}

async function callSearch(args: Record<string, unknown>): Promise<CallToolResult> {
  return await client.callTool({ name: "search", arguments: args }) as CallToolResult;
}

function textOf(result: CallToolResult): string {
  return result.content.map((block) => block.type === "text" ? block.text : "").join("");
}

async function searchOk(args: Record<string, unknown>): Promise<string> {
  const result = await callSearch(args);
  const text = textOf(result);
  expect(result.isError, text).not.toBe(true);
  return text;
}

function searchIdOf(text: string): string {
  const id = text.match(/搜索 ID：`([^`]+)`/)?.[1];
  if (!id) throw new Error(text);
  return id;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "asg-mcp-fields-"));
  vi.spyOn(process, "cwd").mockReturnValue(root);
  requests.length = 0;
  stubUpstream();
  await connect();
});

afterEach(async () => {
  await client.close();
  await closeGatewayRuntime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it("search schema 将 fields 声明为可选非空枚举数组", async () => {
  const { tools } = await client.listTools();
  const tool = tools.find((item) => item.name === "search");
  expect(tool).toBeTruthy();
  const schema = tool!.inputSchema as unknown as {
    properties: { fields: { type: string; minItems: number; items: { enum: string[] } } };
    required?: string[];
  };
  const fields = schema.properties.fields;
  expect(schema.required ?? []).not.toContain("fields");
  expect(fields.type).toBe("array");
  expect(fields.minItems).toBe(1);
  expect(fields.items.enum).toEqual([...SEARCH_FIELDS]);
  expect(tool!.description).toContain("fields");
});

it("search schema 使用 limit 与非空字符串数组 engines/categories，不保留旧字段", async () => {
  const { tools } = await client.listTools();
  const tool = tools.find((item) => item.name === "search");
  expect(tool).toBeTruthy();
  const schema = tool!.inputSchema as unknown as {
    properties: Record<string, { type?: string; minItems?: number; items?: { type?: string } }>;
    additionalProperties?: boolean;
  };
  expect(Object.keys(schema.properties).sort()).toEqual([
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
  expect(schema.properties).not.toHaveProperty("num_results");
  expect(schema.additionalProperties).toBe(false);
  for (const field of ["engines", "categories"] as const) {
    expect(schema.properties[field]).toMatchObject({
      type: "array",
      minItems: 1,
      items: { type: "string" },
    });
  }
  expect(schema.properties.limit).toMatchObject({ type: "integer", minimum: 1 });
});

it("旧搜索参数与非法数组元素在参数校验阶段被明确拒绝", async () => {
  const cases: Array<Record<string, unknown>> = [
    { num_results: 3 },
    { engines: "local" },
    { categories: "general" },
    { engines: [] },
    { categories: [] },
    { engines: ["local", "exa,news"] },
    { categories: ["general", "  "] },
  ];
  for (const args of cases) {
    const result = await callSearch({ query: "invalid-params", ...args });
    const text = textOf(result);
    expect(result.isError, JSON.stringify(args)).toBe(true);
    expect(text, JSON.stringify(args)).toContain("Input validation error");
  }
  const renamed = await callSearch({ query: "old-limit", num_results: 3 });
  expect(textOf(renamed)).toContain("num_results");
  expect(textOf(renamed)).toContain("limit");
  const oldEngines = await callSearch({ query: "old-engines", engines: "local" });
  expect(textOf(oldEngines)).toContain('["exa"]');
  const oldCategories = await callSearch({ query: "old-categories", categories: "general" });
  expect(textOf(oldCategories)).toContain('["general"]');
  const comma = await callSearch({ query: "comma", engines: ["local,web"] });
  expect(textOf(comma)).toContain("不能包含逗号");
  const blank = await callSearch({ query: "blank", categories: ["   "] });
  expect(textOf(blank)).toContain("不能为空");
  expect(requests).toEqual([]);
});

it("新查询未传 fields 保持默认 Markdown，指定 fields 只展示所选字段与分页信息", async () => {
  const plain = await searchOk({ query: "plain", engines: ["local"], limit: 3 });
  expect(plain).toContain("# Search: plain");
  expect(plain).toContain("## 结果");
  expect(plain).toContain("1. [HeadlineAlpha0](https://fixture.test/item-0?token=Delta0)");
  expect(plain).toContain("SnippetBeta0");
  expect(plain).toContain("第 1/3 页 · 共 7 条 · 每页 3 条");

  const selected = await searchOk({
    query: "selected",
    engines: ["local"],
    limit: 3,
    fields: ["title"],
  });
  expect(selected).toContain("HeadlineAlpha0");
  expect(selected).toContain("HeadlineAlpha2");
  expect(selected).toContain("搜索 ID：");
  expect(selected).toContain("第 1/3 页 · 共 7 条 · 每页 3 条");
  expect(selected).toContain("有效期 7 天");
  expect(selected).not.toContain("SnippetBeta0");
  expect(selected).not.toContain("EngineGamma0");
  expect(selected).not.toContain("fixture.test/item-0");
  expect(selected).not.toContain("HeadlineAlpha3");
});

it("fields 可与显式 page 组合读取快照，不重新请求上游", async () => {
  const first = await searchOk({ query: "paged", engines: ["local"], limit: 3 });
  const id = searchIdOf(first);
  expect(requests).toEqual(["paged"]);

  const second = await searchOk({ query: id, page: 2, fields: ["title"] });
  expect(second).toContain("HeadlineAlpha3");
  expect(second).toContain("HeadlineAlpha5");
  expect(second).not.toContain("HeadlineAlpha0");
  expect(second).not.toContain("SnippetBeta3");
  expect(second).toContain("第 2/3 页 · 共 7 条 · 每页 3 条");

  const third = await searchOk({ query: id, page: 3, fields: ["title"] });
  expect(third).toContain("HeadlineAlpha6");
  expect(third).not.toContain("HeadlineAlpha3");
  expect(requests).toEqual(["paged"]);

  const fieldsFirst = await searchOk({
    query: "paged-fields",
    engines: ["local"],
    limit: 3,
    fields: ["title"],
  });
  const fieldsId = searchIdOf(fieldsFirst);
  expect(fieldsFirst).not.toContain("SnippetBeta0");
  const defaultSecond = await searchOk({ query: fieldsId, page: 2 });
  expect(defaultSecond).toContain("# Search: paged-fields");
  expect(defaultSecond).toContain("4. [HeadlineAlpha3](https://fixture.test/item-3?token=Delta3)");
  expect(defaultSecond).toContain("SnippetBeta3");
  expect(defaultSecond).toContain("第 2/3 页 · 共 7 条 · 每页 3 条");
  expect(requests).toEqual(["paged", "paged-fields"]);

  const empty = await searchOk({ query: "empty", engines: ["local"], fields: ["title"] });
  expect(empty).toContain("第 1/1 页 · 共 0 条");
});

it("非法 fields 在参数校验阶段被拒绝且不访问上游", async () => {
  const invalidValues: unknown[] = [[], ["ref", "bogus"], ["bogus"], "ref", [1]];
  for (const fields of invalidValues) {
    const result = await callSearch({
      query: "invalid-fields",
      engines: ["local"],
      fields,
    });
    const text = textOf(result);
    expect(result.isError, `${JSON.stringify(fields)}: ${text}`).toBe(true);
    expect(text).toContain("Input validation error");
    expect(text).toContain("fields");
  }
  expect(requests).toEqual([]);
});

it("失败页保持原错误，不被 fields 渲染替换", async () => {
  const plain = await callSearch({ query: "fail", engines: ["local"] });
  const withFields = await callSearch({ query: "fail", engines: ["local"], fields: ["ref"] });
  expect(plain.isError).toBe(true);
  expect(withFields.isError).toBe(true);
  expect(textOf(withFields)).toBe(textOf(plain));
  expect(textOf(withFields)).not.toContain("有效期 7 天");

  const missing = await callSearch({ query: "missing-id", page: 1, fields: ["ref"] });
  expect(missing.isError).toBe(true);
  expect(textOf(missing)).toContain("SEARCH_PAGE_NOT_FOUND");
});

it("指定 fields 时保留必要警告", async () => {
  const text = await searchOk({
    query: "site-sample site:fixture.test",
    engines: ["local"],
    limit: 3,
    fields: ["title"],
  });
  expect(text).toContain("HeadlineAlpha0");
  expect(text).toContain("已执行 site: 主机名约束（fixture.test）。");
  expect(text).toContain("第 1/3 页");
  expect(text).not.toContain("SnippetBeta0");

  const page = await searchOk({
    query: searchIdOf(text),
    page: 2,
    fields: ["title"],
  });
  expect(page).toContain("HeadlineAlpha3");
  expect(page).toContain("已执行 site: 主机名约束（fixture.test）。");
  expect(page).toContain("第 2/3 页");
});
