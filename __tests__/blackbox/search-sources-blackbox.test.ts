/**
 * 搜索源组件化后的新增黑盒验收（不重录/不覆盖原始基线快照）：
 * 真实网关进程 + 插件夹具 + 真实 asg CLI 进程。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcpCall, runCli, startBlackboxGateway, type BlackboxEnv } from "./helpers.js";

let env: BlackboxEnv;

beforeAll(async () => {
  env = await startBlackboxGateway({
    extraSearchYaml: [
      "  routing:",
      "    categories:",
      "      bbdemo:",
      "        mode: auto",
      "        resident: [gateway.search:bbdemo]",
      "        exclude: [searxng]",
    ],
  });
}, 30_000);

afterAll(async () => {
  await env?.close();
});

describe("新调度器与类别 CLI 黑盒", () => {
  it("真实 MCP 请求按类别策略直连插件，且不探测 SearXNG", async () => {
    const res = await mcpCall(env.baseUrl, "search", {
      query: "blackbox scheduled",
      categories: "bbdemo",
      num_results: 3,
    });
    expect(res.status).toBe(200);
    expect(res.isError).toBe(false);
    expect(res.text).toContain("cfg 结果");
    expect(res.text).toContain("query=blackbox scheduled");
    expect(res.text).toContain("secret=present");
    expect(
      env.searxngRequests.filter((item) => item.path === "/config" || item.path === "/search"),
    ).toEqual([]);
  });

  it("真实 CLI categories list 展示与运行期一致的类别/源索引", () => {
    const res = runCli(env.root, ["categories", "list"]);
    expect(res.status).toBe(0);
    expect(res.json?.ok).toBe(true);
    const categories = res.json?.data?.categories as Array<Record<string, unknown>>;
    const owned = categories.find((category) => category.name === "bbdemo");
    expect(owned).toMatchObject({
      name: "bbdemo",
      kind: "owned",
      owner: "gateway.search:bbdemo",
    });
    expect(res.json?.data?.conflicts).toEqual([]);
    expect(JSON.stringify(res.json)).not.toContain("blackbox-fixture-token");
  });

  it("真实 CLI 不再提供 migrate 旧迁移命令", () => {
    const res = runCli(env.root, ["migrate", "search-sources"]);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("未知命令");
  });
});
