import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { Reporter } from "../../src/cli/output.js";
import { run as categoriesRun, setCategoriesRestartForTests } from "../../src/cli/commands/categories.js";
import { run as enginesRun, setRestartForTests as setEnginesRestart } from "../../src/cli/commands/engines.js";
import { resetExternalEngineProvidersForTests } from "../../src/engines/registry.js";

const reporter = new Reporter({ json: true, jsonl: false });
const dirs: string[] = [];
const restartCalls: string[] = [];
const FIXTURE = path.resolve("__tests__/blackbox/fixtures/bb-search");

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-categories-"));
  dirs.push(dir);
  return dir;
}

function write(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, mode === undefined ? "utf8" : { encoding: "utf8", mode });
  if (mode !== undefined) fs.chmodSync(file, mode);
}

function read(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function gatewayConfig(extra = ""): string {
  return [
    "gateway:",
    "  port: 3000",
    "search:",
    ...extra.split("\n"),
    "",
  ].join("\n");
}

function installFixture(root: string, dirName = "bb-search"): void {
  const target = path.join(root, "data", "extensions", dirName);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(FIXTURE, target, { recursive: true });
  if (dirName !== "bb-search") {
    const manifestPath = path.join(target, "asg-extension.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.id = dirName;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  }
}

function installSearchPlugin(root: string, id: string, engineId: string, category: string): void {
  const dir = path.join(root, "data", "extensions", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "asg-extension.json"),
    JSON.stringify({
      id,
      name: id,
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [{ id: engineId, name: id }],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "index.mjs"),
    [
      "export const engine = {",
      `  id: ${JSON.stringify(engineId)},`,
      '  group: "gateway.search",',
      `  name: ${JSON.stringify(engineId.split(":")[1])},`,
      '  kind: "gateway",',
      `  displayName: ${JSON.stringify(id)},`,
      `  capabilities: () => [{ category: ${JSON.stringify(category)}, own: true }],`,
      "  available: () => true,",
      "  enabled: () => true,",
      "  runtime: {",
      '    kind: "search",',
      "    search: async () => ({ ok: false, error: { kind: 'api', message: 'stub' }, latencyMs: 0 }),",
      "  },",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );
}

beforeEach(() => {
  restartCalls.length = 0;
  setCategoriesRestartForTests(async (root) => {
    restartCalls.push(`categories:${root}`);
  });
  setEnginesRestart(async (root) => {
    restartCalls.push(`engines:${root}`);
  });
});

afterEach(() => {
  resetExternalEngineProvidersForTests();
  setCategoriesRestartForTests(null);
  setEnginesRestart(null);
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("CLI categories：共用能力索引与类别路由管理", () => {
  it("C-04/C-03：类别列表随扩展装卸更新，并报告冲突声明且保留首个所有者", async () => {
    const root = tempRoot();
    write(
      path.join(root, "gateway.yaml"),
      gatewayConfig(["  reverse_image:", "    enabled: false", "  routing:", "    categories: {}"].join("\n")),
    );
    installFixture(root);
    write(
      path.join(root, "secrets.yaml"),
      ["extensions:", "  bb-search:", "    token: \"fixture-token\"", ""].join("\n"),
      0o600,
    );
    const listed = await categoriesRun({ root, reporter, rest: ["list"] });
    const data = listed.data as any;
    expect(data.categories.some((c: any) => c.name === "general" && c.kind === "native")).toBe(true);
    expect(data.categories.some((c: any) => c.name === "news" && c.kind === "native")).toBe(true);
    const owned = data.categories.find((c: any) => c.name === "bbdemo");
    expect(owned).toMatchObject({ kind: "owned", owner: "gateway.search:bbdemo", requires_query: true });
    expect(data.sources.some((s: any) => s.id === "gateway.search:bbdemo" && s.enabled && s.available)).toBe(true);

    // 卸载扩展后不再出现在索引中
    fs.rmSync(path.join(root, "data", "extensions", "bb-search"), { recursive: true, force: true });
    const afterRemove = await categoriesRun({ root, reporter, rest: ["list"] });
    expect((afterRemove.data as any).categories.some((c: any) => c.name === "bbdemo")).toBe(false);

    // 两个源声明同一自有类别：拒绝冲突声明，保留首个所有者
    installSearchPlugin(root, "dup-a", "gateway.search:dupa", "dup");
    installSearchPlugin(root, "dup-b", "gateway.search:dupb", "dup");
    const conflicted = await categoriesRun({ root, reporter, rest: ["list"] });
    const conflictData = conflicted.data as any;
    const conflict = conflictData.conflicts.find((c: any) => c.reason === "duplicate_owner" && c.category === "dup");
    expect(conflict).toBeDefined();
    expect(conflict.sources).toEqual(["gateway.search:dupa", "gateway.search:dupb"]);
    const category = conflictData.categories.find((c: any) => c.name === "dup");
    expect(category.owner).toBe("gateway.search:dupa");
    expect(category.sources).toEqual(["gateway.search:dupa"]);
  });

  it("R-05/CLI：explain 复用运行期路由计划；route/clear 写入类别策略并校验冲突", async () => {
    const root = tempRoot();
    write(
      path.join(root, "gateway.yaml"),
      gatewayConfig([
        "  exa:",
        "    enabled: true",
        "  tavily:",
        "    enabled: true",
        "  sources:",
        "    searxng:",
        "      type: searxng",
        "      url: http://127.0.0.1:8888",
        "      timeout_ms: 5000",
        "  routing:",
        "    categories: {}",
      ].join("\n")),
    );
    write(
      path.join(root, "secrets.yaml"),
      ["search:", "  exa:", "    api_key: env:EXA_API_KEY", "  tavily:", "    api_key: env:TAVILY_API_KEY", ""].join("\n"),
      0o600,
    );

    const explained = await categoriesRun({ root, reporter, rest: ["explain", "news"] });
    const explainData = explained.data as any;
    expect(explainData.category.name).toBe("news");
    expect(explainData.plan.candidates.some((c: any) => c.sourceId === "gateway.search:exa" && c.role === "rotating")).toBe(
      true,
    );
    // 显式配置的 SearXNG 作为普通源参与默认路由，不再有协议专属 fallback 角色。
    expect(explainData.plan.candidates.some((c: any) => c.sourceId === "searxng" && c.role === "rotating")).toBe(true);
    // 未提供密钥环境时 enabled 源 available=false 且原因可解释（不泄露凭据）
    expect(JSON.stringify(explainData)).not.toContain("EXA_API_KEY");

    const routed = await categoriesRun({
      root,
      reporter,
      rest: ["route", "gateway.search:exa", "--category", "news", "resident"],
    });
    expect((routed.data as any)).toMatchObject({
      source: "gateway.search:exa",
      category: "news",
      routing: ["resident"],
      restarted: true,
    });
    expect(restartCalls).toHaveLength(1);
    let config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.routing.categories.news.resident).toEqual(["gateway.search:exa"]);

    // 改角色自动从旧角色移除，不产生多重角色冲突
    await categoriesRun({ root, reporter, rest: ["route", "gateway.search:exa", "--category", "news", "rotating"] });
    config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.routing.categories.news.resident).toEqual([]);
    expect(config.search.routing.categories.news.rotating).toEqual(["gateway.search:exa"]);

    // clear 移除策略引用
    await categoriesRun({ root, reporter, rest: ["clear", "gateway.search:exa", "--category", "news"] });
    config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.routing.categories.news.rotating).toEqual([]);
    expect(config.search.routing.categories.news.resident).toEqual([]);

    await expect(
      categoriesRun({ root, reporter, rest: ["route", "gateway.search:zhihu", "--category", "news", "resident"] }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(
      categoriesRun({ root, reporter, rest: ["route", "missing-source", "--category", "news", "resident"] }),
    ).rejects.toMatchObject({ code: "ENGINE_NOT_FOUND" });

    // engines route 对内置原生源与 DeepSeek 走同一类别策略写入
    const viaEngines = await enginesRun({
      root,
      reporter,
      rest: ["route", "gateway.search:exa", "--category", "news", "resident"],
    });
    expect((viaEngines.data as any)).toMatchObject({
      source: "gateway.search:exa",
      category: "news",
      routing: ["resident"],
      restarted: true,
    });
    const viaUpstream = await enginesRun({
      root,
      reporter,
      rest: ["route", "gateway.upstream:deepseek", "--category", "general", "fallback"],
    });
    expect((viaUpstream.data as any)).toMatchObject({
      source: "gateway.upstream:deepseek",
      category: "general",
      routing: ["fallback"],
    });
    config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.routing.categories.news.resident).toEqual(["gateway.search:exa"]);
    expect(config.search.routing.categories.general.fallback).toEqual(["gateway.upstream:deepseek"]);
  });

  it("P08：CLI explain 报告自有类别非 owner 路由冲突，route 拒绝写入", async () => {
    const root = tempRoot();
    write(
      path.join(root, "gateway.yaml"),
      gatewayConfig([
        "  reverse_image:",
        "    enabled: false",
        "  sources:",
        "    searxng:",
        "      type: searxng",
        "      url: http://127.0.0.1:8888",
        "      timeout_ms: 5000",
        "  routing:",
        "    categories:",
        "      bbdemo:",
        "        resident: [searxng:google]",
      ].join("\n")),
    );
    installFixture(root);
    write(
      path.join(root, "secrets.yaml"),
      ["extensions:", "  bb-search:", "    token: \"fixture-token\"", ""].join("\n"),
      0o600,
    );

    const explained = await categoriesRun({ root, reporter, rest: ["explain", "bbdemo"] });
    expect(explained.data).toMatchObject({
      plan: { issues: [{
        path: "search.routing.categories.bbdemo.resident[0]",
        category: "bbdemo",
        source: "searxng:google",
        reason: "unsupported_category",
        message: expect.stringMatching(/gateway\.search:bbdemo.*非所有者/),
      }] },
    });

    await expect(
      categoriesRun({
        root,
        reporter,
        rest: ["route", "searxng:google", "--category", "bbdemo", "resident"],
      }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID", exitCode: 4 });
    expect(restartCalls).toHaveLength(0);
  });

  it("类别路由写入复用已有大小写变体类别键，避免配置重复且运行期不可见", async () => {
    const root = tempRoot();
    write(
      path.join(root, "gateway.yaml"),
      gatewayConfig(
        [
          "  exa:",
          "    enabled: true",
          "  routing:",
          "    categories:",
          "      News:",
          "        mode: auto",
          "        resident: []",
        ].join("\n"),
      ),
    );
    const routed = await categoriesRun({
      root,
      reporter,
      rest: ["route", "gateway.search:exa", "--category", "news", "resident"],
    });
    expect((routed.data as any).restarted).toBe(true);
    const config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.routing.categories.News.resident).toEqual(["gateway.search:exa"]);
    expect(config.search.routing.categories.news).toBeUndefined();
  });
});
