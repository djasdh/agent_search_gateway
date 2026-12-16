import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error 纯 JS 安装脚本没有类型声明
import {
  assertNoLegacyConfig,
  assertNoLegacyPlatformConfig,
  prepareConfig,
} from "../scripts/install/config.mjs";
// @ts-expect-error 纯 JS 运维脚本没有类型声明，测试通过 vitest 直接加载
import * as selfUpdate from "../scripts/self-update/cli.mjs";

const ROOT = process.cwd();
const dirs: string[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "config-guard-test-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const LEGACY_SEARCH_CASES: Array<[string, string, RegExp]> = [
  ["平铺数组", "search:\n  engines: [exaapi]\n", /search\.engines/],
  ["旧分档对象", "search:\n  engines:\n    resident: [zhihu]\n    rotating: []\n", /search\.engines/],
  ["空分档对象", "search:\n  engines:\n    resident: []\n    rotating: []\n", /search\.engines/],
  ["空对象", "search:\n  engines: {}\n", /search\.engines/],
  ["空列表", "search:\n  engines: []\n", /search\.engines/],
  ["空值", "search:\n  engines:\n", /search\.engines/],
  ["resident 额度下限", "search:\n  resident_quota_floor: 0.2\n", /search\.resident_quota_floor/],
  ["quota 紧张阈值", "search:\n  quota_tight_threshold: 0.1\n", /search\.quota_tight_threshold/],
];

describe("安装/升级配置守卫", () => {
  it.each(LEGACY_SEARCH_CASES)("拒绝旧搜索配置：%s", async (_name, yaml, field) => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), yaml);

    for (const guard of [assertNoLegacyConfig, assertNoLegacyPlatformConfig]) {
      await expect(guard(root)).rejects.toThrow(field);
      await expect(guard(root)).rejects.toThrow(/离线迁移/);
      await expect(guard(root)).rejects.toThrow(/asg migrate search-sources/);
    }
  });

  it("同时拒绝旧平台配置段与旧搜索配置", async () => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), "weibo:\n  enabled: true\nsearch:\n  engines: []\n");

    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/extensions\.weibo\.config/);
    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/asg migrate search-sources/);
  });

  it("接受含类别路由、fanout/quota 与插件反向图搜源的新配置", async () => {
    const root = tmp();
    writeFileSync(
      join(root, "gateway.yaml"),
      [
        "search:",
        "  fanout_default: 2",
        "  quota_enabled: true",
        "  quota_ledger_path: ~/.config/agent-search/quota.json",
        "  routing:",
        "    categories:",
        "      general:",
        "        mode: explicit",
        "        resident: [gateway.search:exa]",
        "        rotating: [gateway.search:tavily]",
        "        fallback: [searxng]",
        "  reverse_image:",
        "    sources: [tracemoe, pixivrev]",
        "",
      ].join("\n"),
    );

    await expect(assertNoLegacyConfig(root)).resolves.toBeUndefined();
    await expect(assertNoLegacyPlatformConfig(root)).resolves.toBeUndefined();
  });

  it("prepareConfig 遇到旧配置时拒绝且不改写文件", async () => {
    const currentDir = tmp();
    copyFileSync(join(ROOT, "gateway.yaml.example"), join(currentDir, "gateway.yaml.example"));
    copyFileSync(join(ROOT, "secrets.yaml.example"), join(currentDir, "secrets.yaml.example"));

    const installRoot = tmp();
    const configPath = join(installRoot, "gateway.yaml");
    const original = "search:\n  engines:\n    resident: []\n    rotating: []\n";
    writeFileSync(configPath, original);

    await expect(
      prepareConfig({
        installRoot,
        currentDir,
        port: 3100,
        searxngUrl: "http://127.0.0.1:18888",
        flaresolverrUrl: "http://127.0.0.1:18192",
        flaresolverrEnabled: false,
      }),
    ).rejects.toThrow(/asg migrate search-sources/);

    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(existsSync(join(installRoot, "secrets.yaml"))).toBe(false);
  });

  it("安装 CLI 命中旧搜索配置时在切换 current 前退出", () => {
    const root = tmp();
    const configPath = join(root, "gateway.yaml");
    const original = "search:\n  quota_tight_threshold: 0.1\n";
    writeFileSync(configPath, original);

    const result = spawnSync(
      process.execPath,
      [
        join(ROOT, "scripts/install/cli.mjs"),
        "--install-root",
        root,
        "--switch-current",
        "--no-deps",
        "--no-browser",
        "--no-service",
        "--no-start",
      ],
      { encoding: "utf8" },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("search.quota_tight_threshold");
    expect(result.stderr).toContain("离线迁移");
    expect(result.stderr).toContain("asg migrate search-sources");
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(existsSync(join(root, "data", "current.json"))).toBe(false);
    expect(existsSync(join(root, "data", "current"))).toBe(false);
    expect(existsSync(join(root, "secrets.yaml"))).toBe(false);
  });

  it("安装 CLI --launch-only 不重写配置且行为不变", () => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), "gateway:\n  port: 4321\nsearch:\n  engines: []\n");

    const result = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/install/cli.mjs"), "--install-root", root, "--launch-only"],
      { encoding: "utf8" },
    );

    expect(result.status).toBe(0);
    expect(existsSync(join(root, "data", "runtime", "launch.json"))).toBe(true);
  });
});

describe("自更新配置守卫", () => {
  it.each(LEGACY_SEARCH_CASES)("切换版本前拒绝旧搜索配置：%s", async (_name, yaml, field) => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), yaml);

    await expect(selfUpdate.assertConfigCompatibleForUpdate(root)).rejects.toThrow(field);
    await expect(selfUpdate.assertConfigCompatibleForUpdate(root)).rejects.toThrow(/离线迁移/);
    await expect(selfUpdate.assertConfigCompatibleForUpdate(root)).rejects.toThrow(
      /asg migrate search-sources/,
    );
    await expect(selfUpdate.assertNoLegacyConfig(root)).rejects.toThrow(field);
  });

  it("拒绝旧平台配置段与无法解析的 YAML", async () => {
    const platformRoot = tmp();
    writeFileSync(join(platformRoot, "gateway.yaml"), "bilibili:\n  enabled: true\n");
    await expect(selfUpdate.assertConfigCompatibleForUpdate(platformRoot)).rejects.toThrow(
      /extensions\.bilibili\.config/,
    );

    const brokenRoot = tmp();
    writeFileSync(join(brokenRoot, "gateway.yaml"), "search: [\n");
    await expect(selfUpdate.assertConfigCompatibleForUpdate(brokenRoot)).rejects.toThrow(/解析失败/);
  });

  it("配置兼容或文件缺失时通过", async () => {
    const missing = tmp();
    await expect(
      selfUpdate.assertConfigCompatibleForUpdate(missing),
    ).resolves.toBeUndefined();

    const root = tmp();
    writeFileSync(
      join(root, "gateway.yaml"),
      [
        "search:",
        "  fanout_default: 1",
        "  quota_enabled: true",
        "  quota_ledger_path: ~/.config/agent-search/quota.json",
        "  routing:",
        "    categories:",
        "      general:",
        "        mode: auto",
        "        resident: [gateway.search:exa]",
        "  reverse_image:",
        "    sources: [tracemoe, pixivrev]",
        "",
      ].join("\n"),
    );
    await expect(
      selfUpdate.assertConfigCompatibleForUpdate(root),
    ).resolves.toBeUndefined();
  });
});
