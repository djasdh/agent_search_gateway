import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import YAML, { parseDocument } from "yaml";
import { Reporter } from "../../src/cli/output.js";
import { CliError } from "../../src/cli/errors.js";
import { run as categoriesRun, setCategoriesRestartForTests } from "../../src/cli/commands/categories.js";
import { run as migrateRun, setMigrateRestartForTests } from "../../src/cli/commands/migrate.js";
import { run as enginesRun, setRestartForTests as setEnginesRestart } from "../../src/cli/commands/engines.js";
import { resetExternalEngineProvidersForTests } from "../../src/engines/registry.js";
import { loadSettingsFrom } from "../../src/settings/load.js";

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
    "  engines:",
    "    resident: []",
    "    rotating: []",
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
      `  routing: () => [${JSON.stringify(category)}],`,
      "  available: () => true,",
      "  enabled: () => true,",
      "  runtime: {",
      '    kind: "search",',
      "    plan: () => undefined,",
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
  setMigrateRestartForTests(async (root) => {
    restartCalls.push(`migrate:${root}`);
  });
  setEnginesRestart(async (root) => {
    restartCalls.push(`engines:${root}`);
  });
});

afterEach(() => {
  resetExternalEngineProvidersForTests();
  setCategoriesRestartForTests(null);
  setMigrateRestartForTests(null);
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
    expect(explainData.plan.candidates.some((c: any) => c.sourceId === "searxng" && c.role === "fallback")).toBe(true);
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
});

const SEARXNG_SETTINGS = [
  "engines:",
  "  - name: exaapi",
  "    api_key: \"${EXA_API_KEY}\"",
  "    disabled: false",
  "  - name: tavily",
  "    api_key: \"tavily-secret-from-searxng\"",
  "    disabled: false",
  "  - name: firecrawl",
  "    api_key: \"\"",
  "    disabled: false",
  "  - name: zhihu",
  "    api_key: \"zhihu-secret-from-searxng\"",
  "    disabled: false",
  "  - name: zhihu web",
  "    api_key: \"zhihu-secret-from-searxng\"",
  "    disabled: false",
  "  - name: bilibili",
  "    disabled: false",
  "",
].join("\n");

function writeLegacyRoot(options: { secrets?: string; quota?: string; searxng?: string } = {}) {
  const root = tempRoot();
  const quotaPath = path.join(root, "quota.json");
  if (options.quota !== undefined) write(quotaPath, options.quota);
  write(
    path.join(root, "gateway.yaml"),
    [
      "gateway:",
      "  port: 3000",
      "searxng:",
      "  url: http://127.0.0.1:8888",
      "search:",
      "  quota_ledger_path: " + JSON.stringify(quotaPath),
      "  fanout_default: 2",
      "  engines:",
      "    resident: [zhihu]",
      "    rotating: [exaapi, tavily, firecrawl, \"zhihu web\", bilibili]",
      "",
    ].join("\n"),
  );
  if (options.secrets !== undefined) {
    write(path.join(root, "secrets.yaml"), options.secrets, 0o600);
  }
  write(path.join(root, "data", "deps", "searxng", "settings.yml"), options.searxng ?? SEARXNG_SETTINGS);
  return { root, quotaPath };
}

describe("CLI migrate search-sources：可重复、可回滚、不泄露密钥", () => {
  it("K-02/K-03/K-04/A-13：预览、应用、幂等再应用、回滚与再次回滚", async () => {
    const quotaText = JSON.stringify({ engines: { exaapi: { type: "monthly", window: "2026-12", limit: 100, used: 60 } } });
    const { root, quotaPath } = writeLegacyRoot({ quota: quotaText });
    const originalConfig = read(root, "gateway.yaml");
    const originalSettings = read(root, "data/deps/searxng/settings.yml");

    const preview = await migrateRun({ root, reporter, rest: ["search-sources"] });
    const check = preview.data as any;
    expect(check).toMatchObject({ action: "check", dry_run: true });
    expect(JSON.stringify(check)).not.toContain("tavily-secret-from-searxng");
    expect(JSON.stringify(check)).not.toContain("zhihu-secret-from-searxng");
    expect(check.route_diff[0].before).toMatchObject({ resident: ["zhihu"], rotating: ["exaapi", "tavily", "firecrawl", "zhihu web", "bilibili"] });
    expect(check.route_diff[0].after.resident).toContain("gateway.search:zhihu");
    expect(check.route_diff[0].after.rotating).toEqual(
      expect.arrayContaining([
        "gateway.search:exa",
        "gateway.search:tavily",
        "gateway.search:firecrawl",
        "gateway.search:zhihu_web",
        "searxng:bilibili",
      ]),
    );
    expect(check.route_diff[0].warnings.join("\n")).toContain("bilibili");
    const exaCred = check.credentials.find((c: any) => c.source === "exa");
    expect(exaCred).toMatchObject({ action: "copy", value_source: "env_ref", target_path: "secrets.search.exa.api_key" });
    const firecrawlCred = check.credentials.find((c: any) => c.source === "firecrawl");
    expect(firecrawlCred.action).toBe("none");
    expect(check.searxng_duplicate_risk.engines.some((e: any) => e.name === "exaapi" && e.risk)).toBe(true);
    expect(check.searxng_duplicate_risk.warnings.join("\n")).toContain("exaapi");
    expect(check.quota.tracked.some((t: any) => t.account === "exa" && t.present)).toBe(true);
    expect(restartCalls).toEqual([]);

    const applied = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    const applyData = applied.data as any;
    expect(applyData).toMatchObject({ action: "apply", dry_run: false, restart: "all", restarted: true });
    expect(applyData.id).toBeTruthy();
    expect(JSON.stringify(applyData)).not.toContain("tavily-secret-from-searxng");
    expect(restartCalls).toEqual([`migrate:${root}`]);

    const migrated = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(migrated.search.routing.categories.general).toMatchObject({
      mode: "explicit",
      resident: ["gateway.search:zhihu"],
      rotating: [
        "gateway.search:exa",
        "gateway.search:tavily",
        "gateway.search:firecrawl",
        "gateway.search:zhihu_web",
        "searxng:bilibili",
      ],
      order: [
        "gateway.search:zhihu",
        "gateway.search:exa",
        "gateway.search:tavily",
        "gateway.search:firecrawl",
        "gateway.search:zhihu_web",
        "searxng:bilibili",
      ],
    });
    expect(migrated.search.engines).toEqual({ resident: [], rotating: [] });
    expect(migrated.search.exa.enabled).toBe(true);
    expect(migrated.search.tavily.enabled).toBe(true);
    expect(migrated.search.firecrawl.enabled).toBe(true);
    expect(migrated.search.zhihu.site.enabled).toBe(true);
    expect(migrated.search.zhihu.web.enabled).toBe(true);

    const secretsText = read(root, "secrets.yaml");
    const secrets = YAML.parse(secretsText) as any;
    expect(secrets.search.exa.api_key).toBe("env:EXA_API_KEY");
    expect(secrets.search.tavily.api_key).toBe("tavily-secret-from-searxng");
    expect(secrets.search.zhihu.api_key).toBe("zhihu-secret-from-searxng");
    expect(fs.statSync(path.join(root, "secrets.yaml")).mode & 0o777).toBe(0o600);

    const settingsAfter = YAML.parse(read(root, "data/deps/searxng/settings.yml")) as any;
    for (const name of ["exaapi", "tavily", "firecrawl", "zhihu", "zhihu web"]) {
      expect(settingsAfter.engines.find((e: any) => e.name === name).disabled).toBe(true);
    }
    expect(settingsAfter.engines.find((e: any) => e.name === "bilibili").disabled).toBe(false);
    expect(read(root, "quota.json")).toBe(quotaText);

    // 迁移后配置能被正式加载器接受
    const loaded = loadSettingsFrom(path.join(root, "gateway.yaml"), path.join(root, "secrets.yaml"), {});
    expect(loaded.settings.search.routing.categories.general.mode).toBe("explicit");

    // 幂等再次应用：不重复写、不重复累加、不覆盖
    const configAfterFirst = read(root, "gateway.yaml");
    const secretsAfterFirst = read(root, "secrets.yaml");
    const again = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((again.data as any).already_migrated).toBe(true);
    expect((again.data as any).changed_files).toEqual([]);
    expect((again.data as any).restarted).toBe(false);
    expect(read(root, "gateway.yaml")).toBe(configAfterFirst);
    expect(read(root, "secrets.yaml")).toBe(secretsAfterFirst);
    expect(restartCalls).toHaveLength(1);

    // 回滚恢复所有文件且保留额度台账
    const rolled = await migrateRun({ root, reporter, rest: ["search-sources", "--rollback"] });
    expect((rolled.data as any)).toMatchObject({ action: "rollback", restarted: true });
    expect(read(root, "gateway.yaml")).toBe(originalConfig);
    expect(read(root, "data/deps/searxng/settings.yml")).toBe(originalSettings);
    expect(fs.existsSync(path.join(root, "secrets.yaml"))).toBe(false);
    expect(read(root, "quota.json")).toBe(quotaText);
    expect(restartCalls).toHaveLength(2);

    // 回滚后原配置仍可加载，且旧路由路径可用
    expect(() => loadSettingsFrom(path.join(root, "gateway.yaml"), path.join(root, "secrets.yaml"), {})).not.toThrow();
    const againRollback = await migrateRun({ root, reporter, rest: ["search-sources", "--rollback", "--id", applyData.id] });
    expect((againRollback.data as any).already_rolled_back).toBe(true);

    // 重复一轮迁移再回滚：无重复源/凭据
    const secondApply = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    const secondId = (secondApply.data as any).id;
    expect(secondId).toBeTruthy();
    expect(YAML.parse(read(root, "secrets.yaml")).search.exa.api_key).toBe("env:EXA_API_KEY");
    await migrateRun({ root, reporter, rest: ["search-sources", "--rollback", "--id", secondId] });
    expect(read(root, "gateway.yaml")).toBe(originalConfig);
  });

  it("K-03：已有网关密钥值不同时不静默覆盖，报告冲突且保留现值", async () => {
    const { root } = writeLegacyRoot({
      secrets: ["search:", "  tavily:", "    api_key: \"existing-gateway-key\"", ""].join("\n"),
    });
    const preview = await migrateRun({ root, reporter, rest: ["search-sources"] });
    const cred = (preview.data as any).credentials.find((c: any) => c.source === "tavily");
    expect(cred.action).toBe("conflict");
    expect((preview.data as any).warnings.join("\n")).toContain("secrets.search.tavily.api_key");
    expect(JSON.stringify(preview.data)).not.toContain("existing-gateway-key");
    expect(JSON.stringify(preview.data)).not.toContain("tavily-secret-from-searxng");

    await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    const secrets = YAML.parse(read(root, "secrets.yaml")) as any;
    expect(secrets.search.tavily.api_key).toBe("existing-gateway-key");
  });

  it("K-04：--only 按源切换，未选中的商业源保留旧 SearXNG 路径，后续可继续迁移", async () => {
    const { root } = writeLegacyRoot();
    const first = await migrateRun({ root, reporter, rest: ["search-sources", "--apply", "--only", "exa"] });
    expect((first.data as any).action).toBe("apply");
    expect(
      ((first.data as any).quota.tracked as Array<{ account: string }>).some(
        (item) => item.account === "exa",
      ),
    ).toBe(true);
    const config1 = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config1.search.routing.categories.general.rotating).toContain("gateway.search:exa");
    expect(config1.search.routing.categories.general.rotating).toContain("searxng:tavily");
    expect(config1.search.routing.categories.general.rotating).toContain("searxng:firecrawl");
    expect(config1.search.routing.categories.general.rotating).not.toContain("gateway.search:tavily");
    expect(config1.search.exa.enabled).toBe(true);
    expect(config1.search.tavily?.enabled).not.toBe(true);
    const secrets1 = YAML.parse(read(root, "secrets.yaml")) as any;
    expect(secrets1.search.exa.api_key).toBe("env:EXA_API_KEY");
    expect(secrets1.search.tavily).toBeUndefined();
    const settings1 = YAML.parse(read(root, "data/deps/searxng/settings.yml")) as any;
    expect(settings1.engines.find((e: any) => e.name === "exaapi").disabled).toBe(true);
    expect(settings1.engines.find((e: any) => e.name === "tavily").disabled).toBe(false);

    const second = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((second.data as any).action).toBe("apply");
    const config2 = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config2.search.routing.categories.general.rotating).toContain("gateway.search:tavily");
    expect(config2.search.routing.categories.general.rotating).not.toContain("searxng:tavily");
    expect(config2.search.routing.categories.general.rotating).toContain("gateway.search:exa");
    expect(new Set(config2.search.routing.categories.general.rotating).size).toBe(
      config2.search.routing.categories.general.rotating.length,
    );
    const settings2 = YAML.parse(read(root, "data/deps/searxng/settings.yml")) as any;
    expect(settings2.engines.find((e: any) => e.name === "tavily").disabled).toBe(true);
    expect(settings2.engines.find((e: any) => e.name === "bilibili").disabled).toBe(false);

    const diff2 = (second.data as any).route_diff[0];
    expect(diff2.before.rotating).toEqual(expect.arrayContaining(["gateway.search:exa", "searxng:tavily"]));
    expect(diff2.after.rotating).toEqual(config2.search.routing.categories.general.rotating);
    expect(diff2.after.rotating).toEqual(
      expect.arrayContaining(["gateway.search:exa", "gateway.search:tavily", "searxng:bilibili"]),
    );
    expect(diff2.after.resident).toEqual(config2.search.routing.categories.general.resident);
    expect(diff2.after.order).toEqual(config2.search.routing.categories.general.order);
    expect(diff2.removed_sources).not.toContain("searxng:tavily");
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

  it("参数校验：--check 与 --apply 互斥、未知子命令报用法", async () => {
    const root = tempRoot();
    write(path.join(root, "gateway.yaml"), gatewayConfig());
    await expect(
      migrateRun({ root, reporter, rest: ["search-sources", "--check", "--apply"] }),
    ).rejects.toBeInstanceOf(CliError);
    await expect(migrateRun({ root, reporter, rest: ["unknown"] })).rejects.toMatchObject({
      exitCode: 2,
    });
  });
});

// 保持 YAML 依赖被使用（避免某些 lint 环境误报）
void parseDocument;
