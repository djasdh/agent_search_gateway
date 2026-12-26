/**
 * 黑盒基线测试：通过真实外部入口（网关 HTTP/MCP 进程 + asg CLI 进程）和
 * V2 插件夹具记录原始协议行为。
 *
 * 默认模式与 committed `baseline.json` 对比；设置 BLACKBOX_UPDATE_BASELINE=1
 * 时重写基线（仅在实现前基线采集时使用）。基线只保存脱敏后的协议字段。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  mcpCall,
  readBaselineFile,
  runCli,
  sanitizeValue,
  startBlackboxGateway,
  writeBaselineFile,
  type BlackboxEnv,
} from "./helpers.js";

const UPDATE = process.env.BLACKBOX_UPDATE_BASELINE === "1";
const observed: Record<string, unknown> = {};

function record(name: string, value: unknown, env: BlackboxEnv): void {
  const clean = sanitizeValue(value, env);
  observed[name] = clean;
  if (!UPDATE) {
    const baseline = readBaselineFile();
    expect(baseline[name], `baseline key ${name}`).toBeDefined();
    expect(clean, `blackbox baseline mismatch: ${name}`).toEqual(baseline[name]);
  }
}

let env: BlackboxEnv;

beforeAll(async () => {
  env = await startBlackboxGateway();
}, 30_000);

afterAll(async () => {
  if (env && UPDATE) {
    const sorted = Object.fromEntries(
      Object.keys(observed)
        .sort()
        .map((key) => [key, observed[key]]),
    );
    writeBaselineFile(sorted);
  }
  await env?.close();
});

describe("原始黑盒基线（真实外部入口 + 插件夹具）", () => {
  it("MCP general 搜索经 searxng 返回稳定结果", async () => {
    const before = env.searxngRequests.length;
    const res = await mcpCall(env.baseUrl, "search", {
      query: "baseline general",
      language: "en",
      limit: 3,
    });
    expect(res.status).toBe(200);
    expect(res.isError).toBe(false);
    expect(res.text).toContain("Baseline General Hit: baseline general");
    const calls = env.searxngRequests.slice(before);
    expect(calls.some((c) => c.path === "/search")).toBe(true);
    record("mcp.general", { isError: res.isError, text: res.text, searxng: calls }, env);
  });

  it("插件类别经类别路由直连插件，不探测 searxng", async () => {
    const before = env.searxngRequests.length;
    const res = await mcpCall(env.baseUrl, "search", {
      query: "baseline plugin",
      categories: ["bbdemo"],
      limit: 4,
      // 按历史源入参重放；现在需要单独指定召回量。
      recall_limit: 4,
    });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("cfg 结果");
    expect(res.text).toContain("query=baseline plugin");
    expect(res.text).toContain("hot=false");
    expect(res.text).toContain("limit=4");
    expect(res.text).toContain("prefix=cfg");
    expect(res.text).toContain("secret=present");
    expect(env.searxngRequests.length).toBe(before);
    record("mcp.plugin.category", { text: res.text, searxngDelta: env.searxngRequests.length - before }, env);
  });

  it("插件热榜类别无需关键词（hot=true）", async () => {
    const before = env.searxngRequests.length;
    const res = await mcpCall(env.baseUrl, "search", {
      query: "",
      categories: ["bbdemo_hot"],
      recall_limit: 5,
    });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("cfg 热榜");
    expect(res.text).toContain("hot=true");
    expect(env.searxngRequests.length).toBe(before);
    record("mcp.plugin.hot", { text: res.text, searxngDelta: env.searxngRequests.length - before }, env);
  });

  it("未声明召回能力的 V2 插件也使用独立默认值，每次请求独立解析召回量", async () => {
    // 夹具的 max_results 是 5；未声明召回能力时按网关独立默认量 10。
    for (const [num_results, recall_limit, expected] of [
      [4, undefined, 10], [4, 17, 17], [2, 17, 17], [2, undefined, 10],
    ] as const) {
      const res = await mcpCall(env.baseUrl, "search", {
        query: "baseline plugin", categories: ["bbdemo"], limit: num_results, recall_limit,
      });
      expect(res.isError).toBe(false);
      expect(res.text).toContain(`limit=${expected} prefix=cfg`);
    }
    const hot = await mcpCall(env.baseUrl, "search", { query: "", categories: ["bbdemo_hot"] });
    expect(hot.text).toContain("hot=true limit=10 prefix=cfg");
  });

  it("历史快照中的商业引擎不再经 SearXNG 调用", async () => {
    const before = env.searxngRequests.length;
    const res = await mcpCall(env.baseUrl, "search", {
      query: "baseline images",
      categories: ["images"],
      engines: ["exaapi"],
      limit: 2,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^\[SEARCH_INVALID\]/);
    expect(env.searxngRequests.slice(before)).toEqual([]);
  });

  it("显式具名 searxng:mock-images 仍能搜索图片并返回图片元数据", async () => {
    const before = env.searxngRequests.length;
    const res = await mcpCall(env.baseUrl, "search", {
      query: "baseline images", categories: ["images"], engines: ["searxng:mock-images"], limit: 2,
    });
    expect(res.isError).toBe(false);
    const calls = env.searxngRequests.slice(before);
    const searchCalls = calls.filter((c) => c.path === "/search");
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]).toMatchObject({
      method: "GET",
      path: "/search",
      q: "baseline images",
      engines: "mock-images",
    });
    expect(searchCalls[0]).not.toHaveProperty("categories");
    expect(res.text).not.toContain("Baseline General Hit");
    expect(res.text).toContain("![Baseline Image](https://img.example/one.jpg)");
    expect(res.text).toContain("800 x 600 · jpg · example");
  });

  it("未知裸引擎名返回 SEARCH_INVALID 且不隐式转投 SearXNG", async () => {
    const before = env.searxngRequests.length;
    const res = await mcpCall(env.baseUrl, "search", {
      query: "baseline images", categories: ["images"], engines: ["mock-images"], limit: 2,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^\[SEARCH_INVALID\]/);
    expect(env.searxngRequests.slice(before)).toEqual([]);
  });

  it("未知类别保持提示语义而非参数错误", async () => {
    const before = env.searxngRequests.length;
    const res = await mcpCall(env.baseUrl, "search", {
      query: "baseline mystery",
      categories: ["mystery"],
    });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("mystery");
    const calls = env.searxngRequests.slice(before);
    record("mcp.unknown.category", { text: res.text, searxng: calls }, env);
  });

  it("旧 MCP 搜索参数在生产入口被明确拒绝且不出站", async () => {
    const before = env.searxngRequests.length;
    const renamed = await mcpCall(env.baseUrl, "search", { query: "old-limit", num_results: 2 });
    expect(renamed.status).toBe(200);
    expect(renamed.isError).toBe(true);
    expect(renamed.text).toContain("num_results");
    expect(renamed.text).toContain("limit");

    const oldEngines = await mcpCall(env.baseUrl, "search", { query: "old-engines", engines: "mock" });
    expect(oldEngines.isError).toBe(true);
    expect(oldEngines.text).toContain('["exa"]');

    const oldCategories = await mcpCall(env.baseUrl, "search", { query: "old-categories", categories: "general" });
    expect(oldCategories.isError).toBe(true);
    expect(oldCategories.text).toContain('["general"]');
    expect(env.searxngRequests.length).toBe(before);
  });

  it("CLI engines list 从插件加载并展示路由/依赖", () => {
    const res = runCli(env.root, ["engines", "list"]);
    expect(res.status).toBe(0);
    expect(res.json?.ok).toBe(true);
    const engines = (res.json?.data?.engines ?? []) as Array<Record<string, unknown>>;
    const plugin = engines.find((item) => item.id === "gateway.search:bbdemo");
    expect(plugin).toMatchObject({
      id: "gateway.search:bbdemo",
      group: "gateway.search",
      name: "bbdemo",
      enabled: true,
      available: true,
      routing: ["category:bbdemo", "category:bbdemo_hot"],
      requires: ["secret:token"],
    });
    // 只固定插件视角的记录；后续新增原生源会合法扩充列表，不应破坏兼容性基线。
    record(
      "cli.engines.list.plugin",
      {
        status: res.status,
        ok: res.json?.ok,
        command: res.json?.command,
        engine: {
          id: plugin!.id,
          group: plugin!.group,
          name: plugin!.name,
          enabled: plugin!.enabled,
          available: plugin!.available,
          routing: plugin!.routing,
          requires: plugin!.requires,
        },
      },
      env,
    );
  });

  it("CLI config validate 接受 V2 插件配置", () => {
    const res = runCli(env.root, ["config", "validate"]);
    expect(res.status).toBe(0);
    expect(res.json?.ok).toBe(true);
    record(
      "cli.config.validate",
      { status: res.status, ok: res.json?.ok, command: res.json?.command, data: res.json?.data },
      env,
    );
  });

  it("真实 MCP/CLI fetch 使用 target，引用与协议错误给稳定码且不出站", async () => {
    const before = env.searxngRequests.length;
    const webRef = await mcpCall(env.baseUrl, "fetch", { target: "web@ftp://example.invalid/a" });
    expect(webRef.status).toBe(200);
    expect(webRef.isError).toBe(true);
    expect(webRef.text).toMatch(/^\[FETCH_INVALID_URL\]/);

    const protocol = await mcpCall(env.baseUrl, "fetch", { target: "ftp://example.invalid/a" });
    expect(protocol.status).toBe(200);
    expect(protocol.isError).toBe(true);
    expect(protocol.text).toMatch(/^\[FETCH_INVALID_URL\]/);
    expect(protocol.text).toContain("不支持协议");

    const malformed = await mcpCall(env.baseUrl, "fetch", { target: "@" });
    expect(malformed.status).toBe(200);
    expect(malformed.isError).toBe(true);
    expect(malformed.text).toMatch(/^\[OBJECT_INVALID_REF\]/);

    const cliRef = runCli(env.root, ["fetch", "web@ftp://example.invalid/a"]);
    expect(cliRef.status).toBe(1);
    expect(cliRef.json).toMatchObject({
      ok: false,
      error: { code: "FETCH_INVALID_URL" },
    });
    const cliProtocol = runCli(env.root, ["fetch", "ftp://example.invalid/a"]);
    expect(cliProtocol.status).toBe(2);
    expect(cliProtocol.json).toMatchObject({
      ok: false,
      error: { code: "UNEXPECTED", message: expect.stringContaining("http/https URL 或对象引用") },
    });
    expect(env.searxngRequests.slice(before)).toEqual([]);
  });
});
