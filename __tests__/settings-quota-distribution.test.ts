import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings, loadSettings } from "../src/settings/index.js";

const ROOT = process.cwd();
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-quota-settings-"));
  dirs.push(dir);
  return dir;
}

function rejection(yaml: string): string {
  const dir = tempDir();
  const configPath = join(dir, "gateway.yaml");
  writeFileSync(configPath, yaml);
  try {
    loadSettings({ configPath, secretsPath: join(dir, "secrets.yaml"), env: {} });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

function parsed(yaml: string) {
  const dir = tempDir();
  const configPath = join(dir, "gateway.yaml");
  writeFileSync(configPath, yaml);
  return loadSettings({ configPath, secretsPath: join(dir, "secrets.yaml"), env: {} }).settings;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MCP_SEARCH_YAML = [
  "type: mcp",
  "transport:",
  "  type: stdio",
  "  command: node",
  "tool: lookup",
  "categories: [general]",
  "input:",
  "  query: q",
  "output:",
  "  items: hits",
  "  ref: url",
  "  text: summary",
].join("\n");

describe("分布模式与源状态配置", () => {
  it("默认 distribution=2、source_state.persistent=true，且不补出 quota 字段", () => {
    const defaults = defaultSettings();
    expect(defaults.search.routing.distribution).toBe(2);
    expect(defaults.fetch.distribution).toBe(2);
    expect(defaults.source_state).toEqual({ persistent: true });
    expect(defaults.fetch.tavily).toEqual({ enabled: false, timeout_ms: 5000 });
    expect(defaults.fetch.firecrawl).toEqual({ enabled: false, timeout_ms: 5000 });
    expect("quota" in defaults.search.tavily).toBe(false);
    expect("quota" in defaults.fetch.tavily).toBe(false);
    expect("quota" in defaults.search.reverse_image.saucenao).toBe(false);
    expect("quota" in defaults.search.reverse_image.baidu).toBe(false);
    expect("tracemoe_quota" in defaults.search.reverse_image).toBe(false);
  });

  it.each([0, 1, 2])("接受 distribution=%s 并覆盖搜索与抓取两侧", (value) => {
    const settings = parsed(`search:\n  routing:\n    distribution: ${value}\nfetch:\n  distribution: ${value}\n`);
    expect(settings.search.routing.distribution).toBe(value);
    expect(settings.fetch.distribution).toBe(value);
  });

  it.each([3, -1, 1.5, '"2"', "null"])("拒绝非法 distribution：%s", (value) => {
    expect(rejection(`search:\n  routing:\n    distribution: ${value}\n`)).toMatch(/校验失败/);
    expect(rejection(`fetch:\n  distribution: ${value}\n`)).toMatch(/校验失败/);
  });

  it("source_state.persistent 可关闭，未知字段与错误类型被拒绝", () => {
    expect(parsed("source_state:\n  persistent: false\n").source_state.persistent).toBe(false);
    expect(rejection('source_state:\n  persistent: "true"\n')).toMatch(/校验失败/);
    expect(rejection("source_state:\n  persistent: true\n  bogus: 1\n")).toMatch(/校验失败/);
  });
});

describe("逐源 quota 配置", () => {
  it("原生搜索源与可配置搜索源均支持完整/部分 quota，未设置字段保持未设置", () => {
    const settings = parsed(
      [
        "search:",
        "  exa:",
        "    quota:",
        "      limit: 0",
        "  tavily:",
        "    quota:",
        "      limit: -1",
        "      period: daily",
        "  firecrawl:",
        "    quota:",
        "      period: monthly",
        "      retry_interval: 120",
        "  zhihu:",
        "    quota:",
        "      limit: 20",
        "      period: once",
        "  deepseek:",
        "    quota: {}",
        "  sources:",
        "    web:",
        "      type: searxng",
        "      url: http://127.0.0.1:8888",
        "      quota:",
        "        limit: 5",
        "        period: daily",
        "        retry_interval: 60",
        "    remote:",
        ...MCP_SEARCH_YAML.split("\n").map((line) => `      ${line}`),
        "      quota:",
        "        limit: 3",
        "",
      ].join("\n"),
    );

    expect(settings.search.exa.quota).toEqual({ limit: 0 });
    expect("period" in settings.search.exa.quota!).toBe(false);
    expect(settings.search.tavily.quota).toEqual({ limit: -1, period: "daily" });
    expect("retry_interval" in settings.search.tavily.quota!).toBe(false);
    expect(settings.search.firecrawl.quota).toEqual({ period: "monthly", retry_interval: 120 });
    expect(settings.search.zhihu.quota).toEqual({ limit: 20, period: "once" });
    expect(settings.search.deepseek.quota).toEqual({});
    expect(settings.search.sources.web).toMatchObject({
      quota: { limit: 5, period: "daily", retry_interval: 60 },
    });
    expect(settings.search.sources.remote).toMatchObject({ quota: { limit: 3 } });
  });

  it("quota 字段校验：limit 只允许 >=0 或 -1，period/retry_interval 与严格字段", () => {
    const invalid = [
      "      quota:\n        limit: -2\n",
      "      quota:\n        limit: 1.5\n",
      "      quota:\n        period: weekly\n",
      "      quota:\n        retry_interval: 0\n",
      "      quota:\n        retry_interval: -1\n",
      "      quota:\n        retry_interval: 1.5\n",
      "      quota:\n        bogus: 1\n",
    ];
    for (const block of invalid) {
      const yaml = `search:\n  exa:\n${block}`;
      expect(rejection(yaml), block).toMatch(/校验失败/);
    }
  });

  it("原生反图源支持 quota：saucenao/baidu 对象内 quota，tracemoe 使用扁平 tracemoe_quota", () => {
    const settings = parsed(
      [
        "search:",
        "  reverse_image:",
        "    tracemoe_quota:",
        "      limit: 5",
        "      period: once",
        "      retry_interval: 60",
        "    saucenao:",
        "      quota:",
        "        limit: 100",
        "        period: daily",
        "    baidu:",
        "      quota:",
        "        limit: -1",
        "",
      ].join("\n"),
    );
    expect(settings.search.reverse_image.tracemoe_quota).toEqual({
      limit: 5,
      period: "once",
      retry_interval: 60,
    });
    expect(settings.search.reverse_image.saucenao.quota).toEqual({ limit: 100, period: "daily" });
    expect(settings.search.reverse_image.baidu.quota).toEqual({ limit: -1 });
    expect(rejection("search:\n  reverse_image:\n    tracemoe_quota:\n      limit: -2\n")).toMatch(
      /校验失败/,
    );
    expect(rejection("search:\n  reverse_image:\n    saucenao:\n      quota:\n        period: yearly\n")).toMatch(
      /校验失败/,
    );
  });

  it("第三方搜索扩展允许按完整 engineId 配置 quota，未配置保持可选", () => {
    const settings = parsed(
      [
        "extensions:",
        '  "gateway.search:demo":',
        "    quota:",
        "      limit: 100",
        "      period: monthly",
        "    routing:",
        "      category: news",
        "",
      ].join("\n"),
    );
    expect(settings.extensions["gateway.search:demo"]).toMatchObject({
      quota: { limit: 100, period: "monthly" },
      routing: { category: "news" },
    });

    const noQuota = parsed('extensions:\n  "gateway.search:demo":\n    routing:\n      category: news\n');
    expect(noQuota.extensions["gateway.search:demo"]!.quota).toBeUndefined();
    expect(rejection('extensions:\n  "gateway.search:demo":\n    quota:\n      limit: -2\n')).toMatch(
      /校验失败/,
    );
  });

  it("adapter_only 来源不接受 quota（仅连接绑定），普通 MCP 搜索源接受", () => {
    const adapterOnly = [
      "search:",
      "  sources:",
      "    private:",
      "      type: mcp",
      "      adapter_only: true",
      "      transport:",
      "        type: stdio",
      "        command: node",
      "      tool: lookup",
      "      quota:",
      "        limit: 1",
      "",
    ].join("\n");
    expect(rejection(adapterOnly)).toMatch(/校验失败/);
  });
});

describe("fetch 原生抓取源配置", () => {
  it("支持 tavily/firecrawl 的 enabled、timeout_ms、quota，并拒绝 api_key 等未知字段", () => {
    const settings = parsed(
      [
        "fetch:",
        "  tavily:",
        "    enabled: true",
        "    timeout_ms: 1234",
        "    quota:",
        "      limit: 50",
        "      period: daily",
        "  firecrawl:",
        "    enabled: false",
        "    quota:",
        "      limit: -1",
        "      retry_interval: 30",
        "",
      ].join("\n"),
    );
    expect(settings.fetch.tavily).toEqual({
      enabled: true,
      timeout_ms: 1234,
      quota: { limit: 50, period: "daily" },
    });
    expect(settings.fetch.firecrawl).toEqual({
      enabled: false,
      timeout_ms: 5000,
      quota: { limit: -1, retry_interval: 30 },
    });

    expect(rejection("fetch:\n  tavily:\n    api_key: secret\n")).toMatch(/校验失败/);
    expect(rejection("fetch:\n  firecrawl:\n    timeout_ms: 0\n")).toMatch(/校验失败/);
    expect(rejection("fetch:\n  tavily:\n    enabled: 1\n")).toMatch(/校验失败/);
    expect(rejection("fetch:\n  firecrawl:\n    quota:\n      period: yearly\n")).toMatch(/校验失败/);
  });
});

describe("同厂商搜索/抓取共享预算", () => {
  it("单边配置 limit/period 生效并保留另一侧未设置，另一厂商也各自独立", () => {
    const settings = parsed(
      [
        "search:",
        "  tavily:",
        "    quota:",
        "      limit: 10",
        "      period: daily",
        "fetch:",
        "  firecrawl:",
        "    quota:",
        "      limit: -1",
        "      retry_interval: 60",
        "",
      ].join("\n"),
    );
    expect(settings.search.tavily.quota).toEqual({ limit: 10, period: "daily" });
    expect(settings.fetch.tavily.quota).toBeUndefined();
    expect(settings.search.firecrawl.quota).toBeUndefined();
    expect(settings.fetch.firecrawl.quota).toEqual({ limit: -1, retry_interval: 60 });
  });

  it("两边配置一致允许，retry_interval 可独立不同", () => {
    const settings = parsed(
      [
        "search:",
        "  firecrawl:",
        "    quota:",
        "      limit: 5",
        "      period: monthly",
        "      retry_interval: 10",
        "fetch:",
        "  firecrawl:",
        "    quota:",
        "      limit: 5",
        "      period: monthly",
        "      retry_interval: 30",
        "",
      ].join("\n"),
    );
    expect(settings.search.firecrawl.quota).toEqual({
      limit: 5,
      period: "monthly",
      retry_interval: 10,
    });
    expect(settings.fetch.firecrawl.quota).toEqual({
      limit: 5,
      period: "monthly",
      retry_interval: 30,
    });
  });

  it.each([
    ["limit", "10", "20", /fetch\.tavily\.quota\.limit/],
    ["period", "daily", "monthly", /fetch\.tavily\.quota\.period/],
  ])("tavily 搜索/抓取 quota.%s 冲突明确拒绝", (field, searchValue, fetchValue, pattern) => {
    const message = rejection(
      [
        "search:",
        "  tavily:",
        "    quota:",
        `      ${field}: ${searchValue}`,
        "fetch:",
        "  tavily:",
        "    quota:",
        `      ${field}: ${fetchValue}`,
        "",
      ].join("\n"),
    );
    expect(message).toMatch(pattern);
    expect(message).toContain("search.tavily.quota");
    expect(message).toContain("冲突");
  });

  it("firecrawl 搜索/抓取 quota.period 冲突明确拒绝", () => {
    const message = rejection(
      [
        "search:",
        "  firecrawl:",
        "    quota:",
        "      period: daily",
        "fetch:",
        "  firecrawl:",
        "    quota:",
        "      period: once",
        "",
      ].join("\n"),
    );
    expect(message).toMatch(/fetch\.firecrawl\.quota\.period/);
    expect(message).toContain("search.firecrawl.quota.period");
    expect(message).toContain("冲突");
  });
});

describe("配置模板接线", () => {
  it("gateway.yaml.example 可直接加载并包含默认分布、持久化与原生抓取源", () => {
    const dir = tempDir();
    const configPath = join(dir, "gateway.yaml");
    copyFileSync(join(ROOT, "gateway.yaml.example"), configPath);
    copyFileSync(join(ROOT, "secrets.yaml.example"), join(dir, "secrets.yaml"));
    const loaded = loadSettings({ configPath, secretsPath: join(dir, "secrets.yaml"), env: {} });
    expect(loaded.settings.search.routing.distribution).toBe(2);
    expect(loaded.settings.fetch.distribution).toBe(2);
    expect(loaded.settings.source_state).toEqual({ persistent: true });
    expect(loaded.settings.fetch.tavily).toEqual({ enabled: false, timeout_ms: 5000 });
    expect(loaded.settings.fetch.firecrawl).toEqual({ enabled: false, timeout_ms: 5000 });
    const text = readFileSync(configPath, "utf8");
    expect(text).toContain("retry_interval");
    expect(text).toContain("source_state:");
    expect(text).toContain("secrets.search.<厂商>.api_key");
    expect(text).toContain("tracemoe_quota");
    expect(text).toContain("gateway.search:demo");
  });
});
