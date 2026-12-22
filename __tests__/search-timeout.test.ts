import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeGatewayRuntime, createServer } from "../src/server.js";
import type { Settings } from "../src/settings/index.js";
import { createSilentLogger } from "./helpers/logger.js";
import { hangUntilAbort } from "./helpers/network.js";
import { deepMerge, makeSecrets, makeSettings, type DeepPartial } from "./helpers/settings.js";

const TIMEOUT_DESCRIPTION =
  "本次搜索的总时间预算（毫秒），默认使用网关配置。超时后返回已完成的结果。";

const FAST_RESULTS = Array.from({ length: 4 }, (_, index) => ({
  url: `https://fast.test/${index + 1}`,
  title: `快源${index + 1}`,
  content: `快源摘要${index + 1}`,
  engine: "fast",
  score: 0.9,
}));

let root: string;
let client: Client;
let searchCalls: Array<{ host: string; query: string }>;

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function shouldHang(host: string, query: string): boolean {
  if (query === "timeout") return true;
  return query !== "empty" && host === "slow.test";
}

function requestUrl(input: string | URL | Request): URL {
  return new URL(input instanceof Request ? input.url : String(input));
}

function searchQuery(url: URL): string {
  return url.searchParams.get("q") ?? "";
}

function abortSignalOf(init: RequestInit | undefined): AbortSignal | null {
  return init?.signal ?? null;
}

function resultsFor(query: string): unknown[] {
  return query === "empty" ? [] : FAST_RESULTS;
}

function stubFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = requestUrl(input);
  if (url.pathname === "/config") {
    return Promise.resolve(jsonResponse({ categories: ["general"], engines: [] }));
  }
  const query = searchQuery(url);
  searchCalls.push({ host: url.hostname, query });
  if (shouldHang(url.hostname, query)) {
    return hangUntilAbort(abortSignalOf(init));
  }
  return Promise.resolve(jsonResponse({ results: resultsFor(query) }));
}

function baseSettings(rootPath: string): DeepPartial<Settings> {
  return {
    ad_filter: { enabled: false, level: "off" },
    browser: { enabled: false },
    fetch: { download_dir: join(rootPath, "downloads") },
    search: {
      max_results: 5,
      max_results_cap: 50,
      request_timeout_ms: 5000,
      sources: {
        fast: { type: "searxng", url: "http://fast.test", timeout_ms: 5000 },
        slow: { type: "searxng", url: "http://slow.test", timeout_ms: 5000 },
      },
      routing: {
        categories: {
          general: { mode: "auto", resident: ["fast", "slow"], fanout: 1 },
        },
      },
    },
  };
}

async function connect(overrides: DeepPartial<Settings> = {}): Promise<void> {
  const settings = makeSettings(deepMerge(baseSettings(root), overrides));
  const server = await createServer(settings, makeSecrets(), createSilentLogger());
  client = new Client({ name: "search-timeout", version: "1" });
  const [outbound, inbound] = InMemoryTransport.createLinkedPair();
  await server.connect(inbound);
  await client.connect(outbound);
}

async function callTool(name: string, args: Record<string, unknown>) {
  const response = await client.callTool({ name, arguments: args }) as CallToolResult;
  const text = response.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  return { response, text };
}

async function callSearch(args: Record<string, unknown>) {
  return await callTool("search", args);
}

function searchIdOf(text: string): string {
  const id = text.match(/搜索 ID：`([^`]+)`/)?.[1];
  expect(id, text).toBeTruthy();
  return id!;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "asg-search-timeout-"));
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.stubEnv("ASG_PYTHON", process.env.PYTHON || "python3");
  searchCalls = [];
  vi.stubGlobal("fetch", stubFetch);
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

describe("搜索 timeout_ms 与部分完成", () => {
  it("MCP 搜索预算到期保留快源结果，翻页复用同一快照并拒绝显式页携带 timeout_ms", async () => {
    const first = await callSearch({ query: "partial", num_results: 2, timeout_ms: 120 });
    expect(first.response.isError, first.text).toBe(false);
    expect(first.text).toContain("快源1");
    expect(first.text).toContain("快源2");
    expect(first.text).not.toContain("快源3");
    expect(first.text).toContain("请求预算已耗尽，结果可能不完整。");
    expect(first.text).toContain("第 1/2 页 · 共 4 条 · 每页 2 条");
    const id = searchIdOf(first.text);
    const callsAfterFirst = [...searchCalls];

    const second = await callSearch({ query: id, page: 2 });
    expect(second.response.isError, second.text).toBe(false);
    expect(second.text).toContain("快源3");
    expect(second.text).toContain("快源4");
    expect(second.text).not.toContain("快源1");
    expect(second.text).toContain("第 2/2 页 · 共 4 条 · 每页 2 条");
    expect(second.text).toContain("请求预算已耗尽，结果可能不完整。");
    expect(searchCalls).toEqual(callsAfterFirst);

    const rejected = await callSearch({ query: id, page: 1, timeout_ms: 50 });
    expect(rejected.response.isError).toBe(true);
    expect(rejected.text).toContain("SEARCH_INVALID");
    expect(rejected.text).toContain("翻页只接受");
    expect(searchCalls).toEqual(callsAfterFirst);
    expect((await callSearch({ query: id, page: 1 })).text).toBe(first.text);
  });

  it("无可用结果且预算耗尽返回 SEARCH_TIMEOUT，正常空命中不误报超时", async () => {
    const timedOut = await callSearch({ query: "timeout", timeout_ms: 100 });
    expect(timedOut.response.isError).toBe(true);
    expect(timedOut.text).toContain("[SEARCH_TIMEOUT]");
    expect(timedOut.text).toContain("请求预算耗尽");

    const empty = await callSearch({ query: "empty", timeout_ms: 2_147_483_647 });
    expect(empty.response.isError, empty.text).toBe(false);
    expect(empty.text).toContain("没有找到结果");
    expect(empty.text).not.toContain("SEARCH_TIMEOUT");
    expect(empty.text).not.toContain("请求预算已耗尽");
  });

  it("不传 timeout_ms 时沿用 search.request_timeout_ms 配置", async () => {
    await client.close();
    await closeGatewayRuntime();
    await connect({ search: { request_timeout_ms: 120 } });

    const result = await callSearch({ query: "partial", num_results: 2 });
    expect(result.response.isError, result.text).toBe(false);
    expect(result.text).toContain("快源1");
    expect(result.text).toContain("请求预算已耗尽，结果可能不完整。");
    expect(result.text).toContain("第 1/2 页 · 共 4 条 · 每页 2 条");
  });

  it("MCP 参数校验正整数与定时器上限，非法值不触发搜索", async () => {
    const { tools } = await client.listTools();
    const search = tools.find((tool) => tool.name === "search");
    const timeoutSchema = (search?.inputSchema.properties as Record<string, { description?: string }> | undefined)
      ?.timeout_ms;
    expect(timeoutSchema?.description).toBe(TIMEOUT_DESCRIPTION);

    for (const timeout_ms of [0, -1, 1.5, 2_147_483_648, "100", null]) {
      const invalid = await callSearch({ query: "partial", timeout_ms });
      expect(invalid.response.isError, `timeout_ms=${String(timeout_ms)}`).toBe(true);
    }
    expect(searchCalls).toEqual([]);
  });

  it("Python search 映射 timeout_ms、返回 partial、翻页一致并校验参数", async () => {
    const code = [
      "from asg import search, AsgError",
      "for bad in (0, -1, 1.5, 2147483648, '100', True):",
      "    try:",
      "        search('partial', timeout_ms=bad)",
      "    except AsgError as exc:",
      "        assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', (bad, exc.code)",
      "    else:",
      "        raise AssertionError(f'非法 timeout_ms 未拒绝: {bad!r}')",
      "rows = search('partial', limit=2, timeout_ms=120)",
      "assert rows.get('partial') is True, rows",
      "assert rows['page'] == 1 and rows['total'] == 4 and rows['total_pages'] == 2, rows",
      "assert [row['ref'] for row in rows['results']] == [",
      "    'web@https://fast.test/1',",
      "    'web@https://fast.test/2',",
      "], rows",
      "second = search(rows['search_id'], page=2)",
      "assert second.get('partial') is True, second",
      "assert second['page'] == 2 and len(second) == 2, second",
      "assert [row['ref'] for row in second] == [",
      "    'web@https://fast.test/3',",
      "    'web@https://fast.test/4',",
      "], second",
      "try:",
      "    search(rows['search_id'], page=1, timeout_ms=50)",
      "except AsgError as exc:",
      "    assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', exc.code",
      "else:",
      "    raise AssertionError('显式 page 未拒绝 timeout_ms')",
      "empty = search('empty', limit=2, timeout_ms=2147483647)",
      "assert empty.get('partial') is False, empty",
      "assert empty['total'] == 0 and len(empty) == 0, empty",
      "print('python_partial_ok')",
    ].join("\n");
    const result = await callTool("python", { code });
    expect(result.response.isError, result.text).toBe(false);
    expect(String(result.response.structuredContent?.stdout)).toContain("python_partial_ok");
    expect(searchCalls.filter((call) => call.query === "partial")).toHaveLength(2);
    expect(searchCalls.filter((call) => call.query === "empty")).toHaveLength(2);
  });

  it("Python search 无可用结果且预算耗尽抛出 SEARCH_TIMEOUT", async () => {
    const code = [
      "from asg import search, AsgError",
      "try:",
      "    search('timeout', timeout_ms=100)",
      "except AsgError as exc:",
      "    assert exc.code == 'SEARCH_TIMEOUT', exc.code",
      "else:",
      "    raise AssertionError('预算耗尽未返回 SEARCH_TIMEOUT')",
      "print('python_timeout_ok')",
    ].join("\n");
    const result = await callTool("python", { code });
    expect(result.response.isError, result.text).toBe(false);
    expect(String(result.response.structuredContent?.stdout)).toContain("python_timeout_ok");
  });

  it("help(search) 与文档直接说明 timeout_ms、部分完成和翻页约束", async () => {
    const code = [
      "import contextlib, io",
      "from asg import search",
      "out = io.StringIO()",
      "with contextlib.redirect_stdout(out):",
      "    help(search)",
      "text = out.getvalue()",
      `assert ${JSON.stringify(TIMEOUT_DESCRIPTION)} in text, text`,
      "assert 'partial' in text and 'timeout_ms' in text, text",
      "assert 'page' in text, text",
      "print('help_timeout_ok')",
    ].join("\n");
    const result = await callTool("python", { code });
    expect(result.response.isError, result.text).toBe(false);
    expect(String(result.response.structuredContent?.stdout)).toContain("help_timeout_ok");

    for (const doc of ["../docs/python.md", "../docs/usage.md"]) {
      const text = readFileSync(fileURLToPath(new URL(doc, import.meta.url)), "utf8");
      expect(text).toContain(TIMEOUT_DESCRIPTION);
      expect(text).toContain("timeout_ms");
      expect(text).toContain("partial");
      expect(text).toContain("SEARCH_TIMEOUT");
    }
  });
});
