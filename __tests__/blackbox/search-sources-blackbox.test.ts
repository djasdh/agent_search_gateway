/**
 * 搜索源组件化后的新增黑盒验收（不重录/不覆盖原始基线快照）：
 * 真实网关进程 + 插件夹具 + 真实 asg CLI 进程。
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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

describe("新调度器与类别/迁移 CLI 黑盒", () => {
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

  it("真实 CLI migrate search-sources --check 输出脱敏预览且不改文件", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "asg-bb-migrate-"));
    try {
      mkdirSync(path.join(root, "data", "deps", "searxng"), { recursive: true });
      writeFileSync(
        path.join(root, "gateway.yaml"),
        [
          "gateway:",
          "  port: 3000",
          "search:",
          "  engines:",
          "    resident: []",
          "    rotating: [exaapi, bilibili]",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        path.join(root, "data", "deps", "searxng", "settings.yml"),
        [
          "engines:",
          "  - name: exaapi",
          "    api_key: \"${EXA_API_KEY}\"",
          "    disabled: false",
          "",
        ].join("\n"),
        "utf8",
      );
      const res = runCli(root, ["migrate", "search-sources"]);
      expect(res.status).toBe(0);
      expect(res.json?.ok).toBe(true);
      expect(res.json?.data?.action).toBe("check");
      expect(res.json?.data?.dry_run).toBe(true);
      const diff = res.json?.data?.route_diff?.[0];
      expect(diff?.after?.rotating).toEqual(
        expect.arrayContaining(["gateway.search:exa", "searxng:bilibili"]),
      );
      expect(res.json?.data?.warnings?.join("\n")).toContain("bilibili");
      expect(res.stdout).not.toContain("EXA_API_KEY=");
      expect(res.json?.data?.changed_files).toBeDefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
