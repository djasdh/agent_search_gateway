import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeGatewayRuntime, createServer } from "../src/server.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";
import { createSilentLogger } from "./helpers/logger.js";

let root: string;
let client: Client;
const queries: string[] = [];

async function connect() {
  const settings = makeSettings({
    ad_filter: { enabled: false, level: "off" },
    browser: { enabled: false },
    fetch: { download_dir: join(root, "downloads") },
    search: { sources: { local: { type: "searxng", url: "http://fixture.test", timeout_ms: 3000 } } },
  });
  const server = await createServer(settings, makeSecrets(), createSilentLogger());
  client = new Client({ name: "pagination", version: "1" });
  const [outbound, inbound] = InMemoryTransport.createLinkedPair();
  await server.connect(inbound);
  await client.connect(outbound);
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "asg-pages-"));
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.stubEnv("ASG_PYTHON", process.env.PYTHON || "python3");
  queries.length = 0;
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/config") return Response.json({ categories: ["general"], engines: [] });
    const query = url.searchParams.get("q") ?? "";
    queries.push(query);
    const count = query === "empty" ? 0 : query === "many" ? 12 : 7;
    const results = Array.from({ length: count }, (_, i) => ({
      url: `https://fixture.test/${i}`, title: `条目${i}`, content: `摘要${i}`, engine: "fixture",
    }));
    const metadata = query === "meta"
      ? {
        answers: [
          "直接回答",
          { answer: "带链接回答", url: "https://answer.example/doc", template: "不得透传" },
        ],
        corrections: ["量子 纠错"],
        suggestions: ["量子 建议"],
        infoboxes: [{
          infobox: "量子信息框",
          content: "信息框正文",
          urls: [{ title: "参考链接", url: "https://info.example/ref", extra: "不得透传" }],
          extra: "不得透传",
        }],
        unresponsive_engines: [["fixture", "不得透传"]],
      }
      : {};
    return Response.json({ results, ...metadata });
  });
  await connect();
});

afterEach(async () => {
  await client.close();
  await closeGatewayRuntime();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function search(args: Record<string, unknown>, error = false) {
  const response = await client.callTool({ name: "search", arguments: args }) as CallToolResult;
  const text = response.content.map((b) => b.type === "text" ? b.text : "").join("");
  expect(Boolean(response.isError), text).toBe(error);
  return text;
}

function searchId(text: string) {
  const id = text.match(/搜索 ID：`([^`]+)`/)?.[1];
  expect(id, text).toBeTruthy();
  return id!;
}

it("MCP 通过显式页码跨重启读取固定结果，Python 复用其 ID，无页码的 ID 是新查询", async () => {
  const first = await search({ query: "sample", engines: ["local"], limit: 3 });
  const query = searchId(first);
  expect(first).toContain("第 1/3 页 · 共 7 条 · 每页 3 条");
  expect(first).not.toContain("条目3");
  await client.close();
  await closeGatewayRuntime();
  await connect();
  const last = await search({ query, page: 3 });
  expect(last).toContain("第 3/3 页 · 共 7 条 · 每页 3 条");
  expect(last).toContain("7. [条目6]");
  expect(last).not.toContain("条目5");
  const pythonPage = await client.callTool({
    name: "python",
    arguments: {
      code: `import json
rows = search(${JSON.stringify(query)}, page=3)
print(json.dumps({"refs": [row["ref"] for row in rows], "page": rows["page"], "total_pages": rows["total_pages"]}))`,
    },
  }) as CallToolResult;
  expect(pythonPage.isError, JSON.stringify(pythonPage.content)).not.toBe(true);
  expect(pythonPage.structuredContent?.exit_code).toBe(0);
  expect(JSON.parse(String(pythonPage.structuredContent?.stdout).trim())).toEqual({
    refs: ["web@https://fixture.test/6"],
    page: 3,
    total_pages: 3,
  });
  expect(await search({ query, page: 1 })).toBe(first);
  const second = await search({ query, page: 2 });
  expect(second).toContain("第 2/3 页 · 共 7 条 · 每页 3 条");
  expect(second).toContain("4. [条目3]");
  expect(second).not.toContain("条目6");
  expect(await search({ query, page: 4 }, true)).toContain("SEARCH_PAGE_OUT_OF_RANGE");
  expect(await search({ query, page: 2, limit: 4 }, true)).toContain("SEARCH_INVALID");
  const oldParam = await search({ query, page: 2, num_results: 4 }, true);
  expect(oldParam).toContain("num_results");
  expect(oldParam).toContain("limit");
  expect(await search({ query: "missing", page: 1 }, true)).toContain("SEARCH_PAGE_NOT_FOUND");
  expect(queries).toEqual(["sample"]);
  expect(searchId(await search({ query, engines: ["local"] }))).not.toBe(query);
  expect(queries).toEqual(["sample", query]);
});

it("Agent 可从工具说明找到分页示例，Python 按需遍历，MCP 可复用其 ID", async () => {
  const { tools } = await client.listTools();
  const searchTool = tools.find((tool) => tool.name === "search");
  const pythonTool = tools.find((tool) => tool.name === "python");
  expect(searchTool?.description).toContain('"page":2');
  expect(searchTool?.description).toContain("不传 page 始终执行新搜索");
  expect(pythonTool?.description).toContain('for row in search("关键词", limit=5)');
  expect(pythonTool?.description).toContain("break");
  const code = `
rows = search('sample', engines=['local'], limit=3)
assert len(rows['results']) == 3 and rows['total'] == 7
assert [r['ref'] for r in rows] == ['web@https://fixture.test/' + str(i) for i in range(7)]
assert [r['ref'] for r in search(rows['search_id'], page=3)] == ['web@https://fixture.test/6']
print(rows['search_id'])`;
  const result = await client.callTool({ name: "python", arguments: { code } }) as CallToolResult;
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  const query = String(result.structuredContent?.stdout).trim();
  expect(await search({ query, page: 2 })).toContain("第 2/3 页");
  expect(queries).toEqual(["sample"]);
});

it("Python 在页边界 break 不预读下一页，完整遍历只执行一次新搜索", async () => {
  const code = `
seen = []
for row in search('break-sample', engines=['local'], limit=2):
    seen.append(row['ref'])
    if len(seen) == 2:
        break
assert seen == ['web@https://fixture.test/0', 'web@https://fixture.test/1'], seen
rows = search('all-sample', engines=['local'], limit=2)
assert [row['ref'] for row in rows] == ['web@https://fixture.test/' + str(i) for i in range(7)]
print('ok')`;
  const result = await client.callTool({ name: "python", arguments: { code } }) as CallToolResult;
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  expect(String(result.structuredContent?.stdout).trim()).toBe("ok");
  expect(queries).toEqual(["break-sample", "all-sample"]);
});

it("每页 5 条时连续两页拼出同一冻结结果集的前十条且不重新请求上游", async () => {
  const resultIndexes = (text: string) =>
    [...text.matchAll(/^\d+\. \[条目(\d+)\]/gm)].map((match) => Number(match[1]));
  const first = await search({ query: "many", engines: ["local"], limit: 5 });
  const query = searchId(first);
  expect(first).toContain("第 1/3 页 · 共 12 条 · 每页 5 条");
  expect(resultIndexes(first)).toEqual([0, 1, 2, 3, 4]);
  const second = await search({ query, page: 2 });
  expect(second).toContain("第 2/3 页 · 共 12 条 · 每页 5 条");
  expect(resultIndexes(second)).toEqual([5, 6, 7, 8, 9]);
  expect([...resultIndexes(first), ...resultIndexes(second)]).toEqual(
    Array.from({ length: 10 }, (_, i) => i),
  );
  expect(resultIndexes(await search({ query, page: 3 }))).toEqual([10, 11]);
  expect(queries).toEqual(["many"]);
});

it("空结果也有唯一 ID，可重读第一页", async () => {
  const first = await search({ query: "empty", engines: ["local"] });
  expect(first).toContain("第 1/1 页 · 共 0 条");
  expect(await search({ query: searchId(first), page: 1 })).toBe(first);
  expect(queries).toEqual(["empty"]);
});


it("Python 第一页顶层与 MCP 展示同一份已校验元数据，跨重启重读有效且后续页为空数组", async () => {
  const first = await search({ query: "meta", engines: ["local"], limit: 3 });
  const query = searchId(first);
  for (const fragment of [
    "## 直接回答", "- 直接回答", "- 带链接回答", "  - 来源: https://answer.example/doc",
    "## 拼写纠正", "- 你是不是想搜「量子 纠错」?", "## 建议", "- 量子 建议",
    "## 量子信息框", "信息框正文", "- [参考链接](https://info.example/ref)",
  ]) {
    expect(first).toContain(fragment);
  }
  expect(first).not.toContain("不得透传");

  const pageScript = `
import json
first = search("meta", engines=["local"], limit=3)
second = search(first["search_id"], page=2)
third = search(first["search_id"], page=3)
keys = ("answers", "corrections", "suggestions", "infoboxes")
print(json.dumps({
    "first": {key: first[key] for key in keys},
    "second": {key: second[key] for key in keys},
    "third": {key: third[key] for key in keys},
    "page": first["page"],
    "refs": [row["ref"] for row in first["results"]],
    "forbidden": [key for key in ("items", "display", "diagnostics", "origins") if key in first],
    "serialized_ok": all(
        json.loads(json.dumps(first))[key] == first[key]
        for key in (*keys, "search_id", "page", "results")
    ),
}, ensure_ascii=False))`;
  const pythonFirst = await client.callTool({ name: "python", arguments: { code: pageScript } }) as CallToolResult;
  expect(pythonFirst.isError, JSON.stringify(pythonFirst.content)).not.toBe(true);
  const parsedFirst = JSON.parse(String(pythonFirst.structuredContent?.stdout).trim());
  const expectedExtras = {
    answers: ["直接回答", { answer: "带链接回答", url: "https://answer.example/doc" }],
    corrections: ["量子 纠错"],
    suggestions: ["量子 建议"],
    infoboxes: [{
      infobox: "量子信息框",
      content: "信息框正文",
      urls: [{ title: "参考链接", url: "https://info.example/ref" }],
    }],
  };
  const emptyExtras = { answers: [], corrections: [], suggestions: [], infoboxes: [] };
  expect(parsedFirst).toEqual({
    first: expectedExtras,
    second: emptyExtras,
    third: emptyExtras,
    page: 1,
    refs: ["web@https://fixture.test/0", "web@https://fixture.test/1", "web@https://fixture.test/2"],
    forbidden: [],
    serialized_ok: true,
  });

  await client.close();
  await closeGatewayRuntime();
  await connect();

  expect(await search({ query, page: 1 })).toBe(first);
  const secondPage = await search({ query, page: 2 });
  expect(secondPage).not.toContain("直接回答");
  expect(secondPage).not.toContain("量子 纠错");
  expect(secondPage).not.toContain("量子信息框");

  const reread = await client.callTool({
    name: "python",
    arguments: {
      code: `import json
page = search(${JSON.stringify(query)}, page=1)
second = search(${JSON.stringify(query)}, page=2)
keys = ("answers", "corrections", "suggestions", "infoboxes")
print(json.dumps({
    "first": {key: page[key] for key in keys},
    "second": {key: second[key] for key in keys},
}, ensure_ascii=False))`,
    },
  }) as CallToolResult;
  expect(reread.isError, JSON.stringify(reread.content)).not.toBe(true);
  expect(JSON.parse(String(reread.structuredContent?.stdout).trim())).toEqual({
    first: expectedExtras,
    second: emptyExtras,
  });
  expect(queries).toEqual(["meta", "meta"]);
});

it("第一页没有展示元数据时 Python 四项为空数组且可重读", async () => {
  const result = await client.callTool({
    name: "python",
    arguments: {
      code: `import json
rows = search("empty", engines=["local"])
keys = ("answers", "corrections", "suggestions", "infoboxes")
again = search(rows["search_id"], page=1)
print(json.dumps({
    "first": {key: rows[key] for key in keys},
    "again": {key: again[key] for key in keys},
}, ensure_ascii=False))`,
    },
  }) as CallToolResult;
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  const empty = { answers: [], corrections: [], suggestions: [], infoboxes: [] };
  expect(JSON.parse(String(result.structuredContent?.stdout).trim())).toEqual({
    first: empty,
    again: empty,
  });
  expect(queries).toEqual(["empty"]);
});
