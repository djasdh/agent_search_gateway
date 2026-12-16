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
  "  - name: youcom",
  "    disabled: false",
  "  - name: bilibili",
  "    disabled: false",
  "",
].join("\n");

function writeLegacyRoot(
  options: {
    secrets?: string;
    quota?: string;
    searxng?: string;
    enginesLines?: string[];
  } = {},
) {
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
      "  quota_tight_threshold: 0.1",
      "  resident_quota_floor: 0.2",
      ...(options.enginesLines ?? [
        "  engines:",
        "    resident: [zhihu]",
        "    rotating: [exaapi, tavily, firecrawl, \"zhihu web\", bilibili]",
      ]),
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
    expect(migrated.search.engines).toBeUndefined();
    expect(migrated.search.resident_quota_floor).toBeUndefined();
    expect(migrated.search.quota_tight_threshold).toBeUndefined();
    expect(applyData.config_changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "search.engines", action: "delete" }),
        expect.objectContaining({ path: "search.resident_quota_floor", action: "delete" }),
        expect.objectContaining({ path: "search.quota_tight_threshold", action: "delete" }),
      ]),
    );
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
    for (const name of ["exaapi", "tavily", "firecrawl", "zhihu", "zhihu web", "youcom"]) {
      const engine = settingsAfter.engines.find((e: any) => e.name === name);
      expect(engine.disabled).toBe(true);
      expect(engine.api_key).toBeUndefined();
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

    // 回滚预演不改文件，并提示旧格式所需的兼容版本
    const rollbackPreview = await migrateRun({ root, reporter, rest: ["search-sources", "--rollback", "--dry-run"] });
    expect((rollbackPreview.data as any)).toMatchObject({ action: "rollback", dry_run: true });
    expect((rollbackPreview.data as any).warnings.join("\n")).toContain("兼容版本");
    expect(rollbackPreview.human).toContain("兼容版本");
    expect(rollbackPreview.human).toContain("0.4.x");
    expect(read(root, "gateway.yaml")).toBe(configAfterFirst);
    expect(restartCalls).toHaveLength(1);

    // 回滚恢复所有文件且保留额度台账
    const rolled = await migrateRun({ root, reporter, rest: ["search-sources", "--rollback"] });
    expect((rolled.data as any)).toMatchObject({ action: "rollback", restarted: true });
    expect((rolled.data as any).warnings.join("\n")).toContain("兼容版本");
    expect(rolled.human).toContain("兼容版本");
    expect(read(root, "gateway.yaml")).toBe(originalConfig);
    expect(read(root, "data/deps/searxng/settings.yml")).toBe(originalSettings);
    expect(fs.existsSync(path.join(root, "secrets.yaml"))).toBe(false);
    expect(read(root, "quota.json")).toBe(quotaText);
    expect(restartCalls).toHaveLength(2);

    // 新运行时拒绝回滚后的旧格式配置，需使用升级前的兼容版本启动
    expect(() =>
      loadSettingsFrom(path.join(root, "gateway.yaml"), path.join(root, "secrets.yaml"), {}),
    ).toThrow(/旧版搜索配置|search\.engines/);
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

  it("K-04：--only 不可继续保留未选商业源的旧 SearXNG 路径，拒绝不完整迁移", async () => {
    const { root } = writeLegacyRoot();
    const originalConfig = read(root, "gateway.yaml");
    const originalSettings = read(root, "data/deps/searxng/settings.yml");
    await expect(
      migrateRun({ root, reporter, rest: ["search-sources", "--check", "--only", "exa"] }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(
      migrateRun({ root, reporter, rest: ["search-sources", "--apply", "--only", "exa"] }),
    ).rejects.toThrow(/--only.*商业|不完整/);
    expect(read(root, "gateway.yaml")).toBe(originalConfig);
    expect(read(root, "data/deps/searxng/settings.yml")).toBe(originalSettings);
    expect(fs.existsSync(path.join(root, "secrets.yaml"))).toBe(false);
    expect(restartCalls).toEqual([]);

    // 完整迁移不受影响
    const full = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((full.data as any).action).toBe("apply");
    const config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(JSON.stringify(config)).not.toContain("searxng:tavily");
    expect(config.search.engines).toBeUndefined();
  });

  it("K-04：--only 覆盖全部商业源时成功迁移，不保留商业 SearXNG 路径", async () => {
    const { root } = writeLegacyRoot({
      enginesLines: [
        "  engines:",
        "    resident: []",
        "    rotating: [exaapi, bilibili]",
      ],
    });
    const applied = await migrateRun({ root, reporter, rest: ["search-sources", "--apply", "--only", "exa"] });
    expect((applied.data as any).action).toBe("apply");
    const config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.routing.categories.general.rotating).toEqual([
      "gateway.search:exa",
      "searxng:bilibili",
    ]);
    expect(config.search.routing.categories.general.resident).toEqual([]);
    expect(config.search.engines).toBeUndefined();
    expect(config.search.resident_quota_floor).toBeUndefined();
    expect(config.search.quota_tight_threshold).toBeUndefined();
    expect(config.search.exa.enabled).toBe(true);
    expect(JSON.stringify(config)).not.toContain("searxng:exaapi");
    const settings = YAML.parse(read(root, "data/deps/searxng/settings.yml")) as any;
    expect(settings.engines.find((e: any) => e.name === "exaapi").disabled).toBe(true);
    expect(settings.engines.find((e: any) => e.name === "bilibili").disabled).toBe(false);
  });

  it("扁平列表按全部轮换迁移，并删除旧 search.engines 与旧阈值键", async () => {
    const { root } = writeLegacyRoot({
      enginesLines: ["  engines: [exaapi, bilibili]"],
    });
    const preview = await migrateRun({ root, reporter, rest: ["search-sources"] });
    const check = preview.data as any;
    expect(check.action).toBe("check");
    expect(check.route_diff[0].before).toMatchObject({
      mode: "legacy",
      resident: [],
      rotating: ["exaapi", "bilibili"],
    });
    expect(check.route_diff[0].after.rotating).toEqual(["gateway.search:exa", "searxng:bilibili"]);
    expect(check.config_changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "search.engines", action: "delete" }),
        expect.objectContaining({ path: "search.resident_quota_floor", action: "delete" }),
        expect.objectContaining({ path: "search.quota_tight_threshold", action: "delete" }),
      ]),
    );

    const applied = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((applied.data as any).action).toBe("apply");
    const config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.engines).toBeUndefined();
    expect(config.search.resident_quota_floor).toBeUndefined();
    expect(config.search.quota_tight_threshold).toBeUndefined();
    expect(config.search.routing.categories.general).toMatchObject({
      mode: "explicit",
      resident: [],
      rotating: ["gateway.search:exa", "searxng:bilibili"],
    });
    expect(config.search.exa.enabled).toBe(true);
    const secrets = YAML.parse(read(root, "secrets.yaml")) as any;
    expect(secrets.search.exa.api_key).toBe("env:EXA_API_KEY");
    expect(() =>
      loadSettingsFrom(path.join(root, "gateway.yaml"), path.join(root, "secrets.yaml"), {}),
    ).not.toThrow();
  });

  it("空旧键仍清理旧键与阈值；旧列表外发现的商业凭据只预检、不隐式启用", async () => {
    const quotaText = JSON.stringify({ engines: { exaapi: { type: "monthly", limit: 10, used: 3 } } });
    const secretsText = ["search:", "  tavily:", "    api_key: \"existing-gateway-key\"", ""].join("\n");
    const { root } = writeLegacyRoot({
      enginesLines: ["  engines: {}"],
      secrets: secretsText,
      quota: quotaText,
    });

    const preview = await migrateRun({ root, reporter, rest: ["search-sources"] });
    const check = preview.data as any;
    expect(check.already_migrated).toBeUndefined();
    expect(check.config_changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "search.engines", action: "delete" }),
        expect.objectContaining({ path: "search.resident_quota_floor", action: "delete" }),
        expect.objectContaining({ path: "search.quota_tight_threshold", action: "delete" }),
      ]),
    );
    // 旧列表外已配置的商业凭据（SearXNG 或网关密钥）必须出现在预检，但不视为授权启用
    const exaCred = check.credentials.find((c: any) => c.source === "exa");
    expect(exaCred).toMatchObject({ action: "none", authorized: false, target_path: "secrets.search.exa.api_key" });
    const tavilyCred = check.credentials.find((c: any) => c.source === "tavily");
    expect(tavilyCred).toMatchObject({ action: "none", authorized: false, target_path: "secrets.search.tavily.api_key" });
    expect(check.warnings.join("\n")).toContain("exa");
    expect(check.warnings.join("\n")).toContain("tavily");
    expect(check.warnings.join("\n")).toMatch(/旧 search\.engines|授权|隐式启用/);
    expect(JSON.stringify(check)).not.toContain("existing-gateway-key");
    expect(JSON.stringify(check)).not.toContain("tavily-secret-from-searxng");
    expect(read(root, "quota.json")).toBe(quotaText);

    const applied = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((applied.data as any).action).toBe("apply");
    const config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.engines).toBeUndefined();
    expect(config.search.resident_quota_floor).toBeUndefined();
    expect(config.search.quota_tight_threshold).toBeUndefined();
    expect(config.search.exa?.enabled).not.toBe(true);
    expect(config.search.tavily?.enabled).not.toBe(true);
    expect(config.search.firecrawl?.enabled).not.toBe(true);
    expect(JSON.stringify(config)).not.toContain("gateway.search:exa");
    expect(read(root, "secrets.yaml")).toBe(secretsText);
    expect(read(root, "quota.json")).toBe(quotaText);
    const settings = YAML.parse(read(root, "data/deps/searxng/settings.yml")) as any;
    for (const name of ["exaapi", "tavily", "firecrawl", "zhihu", "zhihu web", "youcom"]) {
      const engine = settings.engines.find((e: any) => e.name === name);
      expect(engine.disabled).toBe(true);
      expect(engine.api_key).toBeUndefined();
    }
    expect(settings.engines.find((e: any) => e.name === "bilibili").disabled).toBe(false);

    const configAfterApply = read(root, "gateway.yaml");
    const settingsAfterApply = read(root, "data/deps/searxng/settings.yml");
    const again = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((again.data as any)).toMatchObject({ already_migrated: true, changed_files: [] });
    expect(read(root, "gateway.yaml")).toBe(configAfterApply);
    expect(read(root, "data/deps/searxng/settings.yml")).toBe(settingsAfterApply);
  });

  it("空旧键且无旧列表条目时仅做清理，不写入无关路由或重启重复", async () => {
    const { root } = writeLegacyRoot({ enginesLines: ["  engines: []"] });
    const applied = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((applied.data as any).action).toBe("apply");
    expect(restartCalls).toEqual([`migrate:${root}`]);
    const config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.engines).toBeUndefined();
    expect(config.search.resident_quota_floor).toBeUndefined();
    expect(config.search.quota_tight_threshold).toBeUndefined();
    expect(config.search.routing).toBeUndefined();
    expect(fs.existsSync(path.join(root, "secrets.yaml"))).toBe(false);

    const again = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((again.data as any)).toMatchObject({ already_migrated: true, changed_files: [], restarted: false });
    expect(restartCalls).toHaveLength(1);
  });

  it("无旧路由时仍清理托管 settings.yml：停用 youcom 等历史适配器、清除凭据与旧 quota 插件，并可回滚", async () => {
    const root = tempRoot();
    const quotaText = JSON.stringify({ engines: { youcom: { type: "daily", limit: 90 } } });
    const quotaPath = path.join(root, "quota.json");
    write(quotaPath, quotaText);
    const originalConfig = [
      "gateway:",
      "  port: 3000",
      "search:",
      "  quota_ledger_path: " + JSON.stringify(quotaPath),
      "",
    ].join("\n");
    write(path.join(root, "gateway.yaml"), originalConfig);
    const originalSettings = [
      "use_default_settings: true",
      "plugins:",
      "  searx.plugins.calculator.SXNGPlugin:",
      "    active: true",
      "  searx.plugins.quota.QuotaPlugin:",
      "    active: true",
      "engines:",
      "  - name: youcom",
      "    engine: youcom",
      "    api_key: \"youcom-secret-value\"",
      "    disabled: false",
      "  - name: exaapi",
      "    engine: exaapi",
      "    api_key: \"exa-secret-value\"",
      "    disabled: false",
      "  - name: tavily",
      "    engine: tavily",
      "    api_key: \"${TAVILY_API_KEY}\"",
      "    disabled: true",
      "  - name: bilibili",
      "    disabled: false",
      "",
    ].join("\n");
    write(path.join(root, "data/deps/searxng/settings.yml"), originalSettings);

    const preview = await migrateRun({ root, reporter, rest: ["search-sources"] });
    const check = preview.data as any;
    expect(check.action).toBe("check");
    expect(check.dry_run).toBe(true);
    expect(check.already_migrated).toBeUndefined();
    expect(check.warnings.join("\n")).toContain("youcom");
    expect(check.warnings.join("\n")).toContain("quota");
    expect(check.warnings.join("\n")).toContain("不会因本地凭据自动启用");
    const youcom = check.searxng_duplicate_risk.engines.find((e: any) => e.name === "youcom");
    expect(youcom).toMatchObject({ enabled: true, retired: true, action: "disable", credential_cleared: true });
    const youcomCred = check.credentials.find((c: any) => c.source === "youcom");
    expect(youcomCred).toMatchObject({ action: "none", authorized: false, value_source: "searxng" });
    expect(check.config_changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: path.join("data", "deps", "searxng", "settings.yml"),
          action: "disable_duplicate_engines",
        }),
      ]),
    );
    expect(JSON.stringify(check)).not.toContain("youcom-secret-value");
    expect(JSON.stringify(check)).not.toContain("exa-secret-value");
    expect(restartCalls).toEqual([]);

    const applied = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((applied.data as any)).toMatchObject({ action: "apply", dry_run: false, restarted: true });
    expect((applied.data as any).changed_files).toContain(
      path.join("data", "deps", "searxng", "settings.yml"),
    );
    expect(restartCalls).toEqual([`migrate:${root}`]);
    expect(read(root, "gateway.yaml")).toBe(originalConfig);
    expect(fs.existsSync(path.join(root, "secrets.yaml"))).toBe(false);
    expect(read(root, "quota.json")).toBe(quotaText);

    const settingsAfter = YAML.parse(read(root, "data/deps/searxng/settings.yml")) as any;
    expect(settingsAfter.engines.find((e: any) => e.name === "youcom")).toMatchObject({ disabled: true });
    expect(settingsAfter.engines.find((e: any) => e.name === "youcom").api_key).toBeUndefined();
    expect(settingsAfter.engines.find((e: any) => e.name === "exaapi")).toMatchObject({ disabled: true });
    expect(settingsAfter.engines.find((e: any) => e.name === "exaapi").api_key).toBeUndefined();
    expect(settingsAfter.engines.find((e: any) => e.name === "tavily")).toMatchObject({ disabled: true });
    expect(settingsAfter.engines.find((e: any) => e.name === "tavily").api_key).toBeUndefined();
    expect(settingsAfter.engines.find((e: any) => e.name === "bilibili").disabled).toBe(false);
    expect(settingsAfter.plugins["searx.plugins.calculator.SXNGPlugin"]).toBeDefined();
    expect(settingsAfter.plugins["searx.plugins.quota.QuotaPlugin"]).toBeUndefined();

    // 迁移快照保留原始 settings（0600），重复应用幂等
    const migrationId = (applied.data as any).id as string;
    const stateFile = path.join(root, "data", "migrations", "search-sources", `${migrationId}.json`);
    expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as any;
    expect(state.before.searxng_settings_exists).toBe(true);
    expect(state.before.searxng_settings_text).toBe(originalSettings);

    const settingsTextAfter = read(root, "data/deps/searxng/settings.yml");
    const again = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((again.data as any)).toMatchObject({ already_migrated: true, changed_files: [], restarted: false });
    expect(read(root, "data/deps/searxng/settings.yml")).toBe(settingsTextAfter);
    expect(restartCalls).toHaveLength(1);

    const rolled = await migrateRun({ root, reporter, rest: ["search-sources", "--rollback"] });
    expect((rolled.data as any).action).toBe("rollback");
    expect((rolled.data as any).warnings.join("\n")).toContain("兼容版本");
    expect(rolled.human).toContain("兼容版本");
    expect(read(root, "data/deps/searxng/settings.yml")).toBe(originalSettings);
    expect(read(root, "gateway.yaml")).toBe(originalConfig);
    expect(read(root, "quota.json")).toBe(quotaText);
    expect(restartCalls).toHaveLength(2);
  });

  it("源码树中已删除自定义适配器的条目与旧 quota 插件条目会被移除以避免 SearXNG 启动失败", async () => {
    const root = tempRoot();
    write(path.join(root, "gateway.yaml"), gatewayConfig());
    // 仅保留上游 exaapi 模块；tavily/youcom 自定义适配器文件已删除
    write(path.join(root, "data/deps/searxng/src/searx/engines/exaapi.py"), "# upstream engine\n");
    write(
      path.join(root, "data/deps/searxng/settings.yml"),
      [
        "plugins:",
        "  - searx.plugins.calculator.SXNGPlugin",
        "  - searx.plugins.quota.QuotaPlugin",
        "engines:",
        "  - name: youcom",
        "    engine: youcom",
        "    api_key: \"youcom-secret\"",
        "    disabled: false",
        "  - name: tavily",
        "    engine: tavily",
        "    disabled: false",
        "  - name: exaapi",
        "    engine: exaapi",
        "    api_key: \"${EXA_API_KEY}\"",
        "    disabled: false",
        "  - name: bilibili",
        "    disabled: false",
        "",
      ].join("\n"),
    );

    const preview = await migrateRun({ root, reporter, rest: ["search-sources"] });
    const check = preview.data as any;
    expect(check.already_migrated).toBeUndefined();
    expect(check.warnings.join("\n")).toContain("删除该历史商业适配器条目");
    expect(
      check.searxng_duplicate_risk.engines.find((e: any) => e.name === "youcom"),
    ).toMatchObject({ action: "remove", retired: true, credential_cleared: true });

    await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    const settings = YAML.parse(read(root, "data/deps/searxng/settings.yml")) as any;
    expect(settings.engines.some((e: any) => e.name === "youcom")).toBe(false);
    expect(settings.engines.some((e: any) => e.name === "tavily")).toBe(false);
    const exa = settings.engines.find((e: any) => e.name === "exaapi");
    expect(exa.disabled).toBe(true);
    expect(exa.api_key).toBeUndefined();
    expect(settings.engines.find((e: any) => e.name === "bilibili").disabled).toBe(false);
    expect(settings.plugins).toEqual(["searx.plugins.calculator.SXNGPlugin"]);
  });

  it("旧列表或旧路由中的 youcom 被拒绝，不会变成可用的 searxng:youcom", async () => {
    const { root } = writeLegacyRoot({
      enginesLines: ["  engines:", "    resident: []", "    rotating: [youcom]"],
    });
    const originalConfig = read(root, "gateway.yaml");
    const originalSettings = read(root, "data/deps/searxng/settings.yml");
    await expect(
      migrateRun({ root, reporter, rest: ["search-sources", "--check"] }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(
      migrateRun({ root, reporter, rest: ["search-sources", "--apply"] }),
    ).rejects.toThrow(/youcom.*searxng:youcom|searxng:youcom/);
    expect(read(root, "gateway.yaml")).toBe(originalConfig);
    expect(read(root, "data/deps/searxng/settings.yml")).toBe(originalSettings);
    expect(restartCalls).toEqual([]);

    // 已存在于旧类别策略里的 searxng:youcom 同样拒绝保留
    const root2 = tempRoot();
    write(
      path.join(root2, "gateway.yaml"),
      gatewayConfig(
        [
          "  routing:",
          "    categories:",
          "      general:",
          "        mode: explicit",
          "        rotating: [searxng:youcom]",
          "        exclude: [searxng]",
        ].join("\n"),
      ),
    );
    await expect(
      migrateRun({ root: root2, reporter, rest: ["search-sources", "--check"] }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID" });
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

  it("既有类别策略 fallback/order 中的商业 SearXNG 引用迁移到原生源并保留原 mode", async () => {
    const root = tempRoot();
    write(
      path.join(root, "gateway.yaml"),
      gatewayConfig(
        [
          "  routing:",
          "    categories:",
          "      general:",
          "        mode: auto",
          "        fallback: [searxng:tavily]",
          "        order: [searxng:tavily]",
        ].join("\n"),
      ),
    );
    write(path.join(root, "data", "deps", "searxng", "settings.yml"), SEARXNG_SETTINGS);

    const preview = await migrateRun({ root, reporter, rest: ["search-sources"] });
    expect((preview.data as any).action).toBe("check");
    expect((preview.data as any).already_migrated).toBeUndefined();

    const applied = await migrateRun({ root, reporter, rest: ["search-sources", "--apply"] });
    expect((applied.data as any).action).toBe("apply");
    const config = YAML.parse(read(root, "gateway.yaml")) as any;
    expect(config.search.routing.categories.general).toMatchObject({
      mode: "auto",
      fallback: ["gateway.search:tavily"],
      order: ["gateway.search:tavily"],
    });
    expect(config.search.tavily.enabled).toBe(true);
    expect(JSON.stringify(config)).not.toContain("searxng:tavily");
    const secrets = YAML.parse(read(root, "secrets.yaml")) as any;
    expect(secrets.search.tavily.api_key).toBe("tavily-secret-from-searxng");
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
