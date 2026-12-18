import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { assertNoLegacyConfig, prepareConfig } from "../scripts/install/config.mjs";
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

/** 新契约拒绝的旧 SearXNG 配置：固定顶层 searxng 与 search.routing.searxng_role。 */
const LEGACY_SEARXNG_CASES: Array<[string, string, RegExp]> = [
  ["顶层 searxng URL", "searxng:\n  url: http://127.0.0.1:8888\n", /searxng/],
  [
    "顶层 searxng 完整旧配置",
    "searxng:\n  url: http://127.0.0.1:8888\n  timeout_ms: 5000\n",
    /searxng/,
  ],
  ["顶层 searxng 空对象", "searxng: {}\n", /searxng/],
  ["顶层 searxng 空值", "searxng:\n", /searxng/],
  ["顶层 searxng null", "searxng: null\n", /searxng/],
  [
    "search.routing.searxng_role=fallback",
    "search:\n  routing:\n    searxng_role: fallback\n",
    /searxng_role/,
  ],
  [
    "search.routing.searxng_role=exclude",
    "search:\n  routing:\n    searxng_role: exclude\n",
    /searxng_role/,
  ],
  [
    "search.routing.searxng_role=null",
    "search:\n  routing:\n    searxng_role: null\n",
    /searxng_role/,
  ],
  [
    "新旧混用：sources 与顶层 searxng",
    "searxng:\n  url: http://127.0.0.1:8888\nsearch:\n  sources:\n    web:\n      type: searxng\n      url: http://127.0.0.1:9999\n",
    /searxng/,
  ],
  [
    "新旧混用：sources 与 routing.searxng_role",
    "search:\n  sources:\n    web:\n      type: searxng\n      url: http://127.0.0.1:9999\n  routing:\n    searxng_role: fallback\n",
    /searxng_role/,
  ],
];

const LEGACY_SECRET_CASES: Array<{
  name: string;
  yaml: (value: string) => string;
  field: string;
  hint: string;
}> = [
  {
    name: "gateway.token",
    yaml: (value) => `gateway:\n  token: ${value}\n`,
    field: "gateway.token",
    hint: "secrets.yaml 的 gateway.token",
  },
  {
    name: "embedding.api_key",
    yaml: (value) => `embedding:\n  api_key: ${value}\n`,
    field: "embedding.api_key",
    hint: "secrets.yaml 的 embedding.api_key",
  },
  {
    name: "search.reverse_image.saucenao.api_key",
    yaml: (value) => `search:\n  reverse_image:\n    saucenao:\n      api_key: ${value}\n`,
    field: "search.reverse_image.saucenao.api_key",
    hint: "secrets.yaml 的 search.reverse_image.saucenao.api_key",
  },
  {
    name: "search.deepseek.api_key",
    yaml: (value) => `search:\n  deepseek:\n    api_key: ${value}\n`,
    field: "search.deepseek.api_key",
    hint: "secrets.yaml 的 search.deepseek.api_key",
  },
  {
    name: "bilibili.http.token",
    yaml: (value) => `bilibili:\n  http:\n    token: ${value}\n`,
    field: "bilibili.http.token",
    hint: "secrets.yaml 的 extensions.bilibili.token",
  },
  {
    name: "browser.proxy_password",
    yaml: (value) => `browser:\n  proxy_password: ${value}\n`,
    field: "browser.proxy_password",
    hint: "secrets.yaml 的 browser.proxy_password",
  },
];

async function rejectionOf(operation: Promise<unknown>): Promise<string> {
  try {
    await operation;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

describe("安装/升级配置守卫", () => {
  it("拒绝已停用的搜索缓存、台账和全局语料配置，允许通用抓取缓存", async () => {
    const root = tmp();
    const path = join(root, "gateway.yaml");
    writeFileSync(path, "search: { cache_ttl_ms: 1, quota_enabled: false }\ncorpus: {}\n");
    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/search\.quota_enabled.*search\.cache_ttl_ms.*corpus/);
    writeFileSync(path, "fetch: { cache_ttl_ms: 1, cache_max_entries: 10 }\n");
    await expect(assertNoLegacyConfig(root)).resolves.toBeUndefined();
  });

  it.each(LEGACY_SEARCH_CASES)("拒绝旧搜索配置：%s", async (_name, yaml, field) => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), yaml);

    await expect(assertNoLegacyConfig(root)).rejects.toThrow(field);
    const message = await rejectionOf(assertNoLegacyConfig(root));
    expect(message).toMatch(/search\.routing\.categories/);
    expect(message).not.toMatch(/离线迁移|asg migrate search-sources/);
  });

  it.each(LEGACY_SEARXNG_CASES)("拒绝旧 SearXNG 配置：%s", async (_name, yaml, field) => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), yaml);

    await expect(assertNoLegacyConfig(root)).rejects.toThrow(field);
    await expect(selfUpdate.assertConfigCompatibleForUpdate(root)).rejects.toThrow(field);
  });

  it("同时拒绝旧平台配置段与旧搜索配置", async () => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), "weibo:\n  enabled: true\nsearch:\n  engines: []\n");

    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/extensions\.weibo\.config/);
    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/search\.routing\.categories/);
  });

  it("接受含类别路由、显式 sources、fanout 与插件反向图搜源的新配置", async () => {
    const root = tmp();
    writeFileSync(
      join(root, "gateway.yaml"),
      [
        "search:",
        "  fanout_default: 2",
        "  sources:",
        "    web:",
        "      type: searxng",
        "      url: http://127.0.0.1:8888",
        "      timeout_ms: 5000",
        "  routing:",
        "    categories:",
        "      general:",
        "        mode: explicit",
        "        resident: [gateway.search:exa]",
        "        rotating: [gateway.search:tavily]",
        "        fallback: [web]",
        "  reverse_image:",
        "    sources: [tracemoe, pixivrev]",
        "",
      ].join("\n"),
    );

    await expect(assertNoLegacyConfig(root)).resolves.toBeUndefined();
    await expect(selfUpdate.assertConfigCompatibleForUpdate(root)).resolves.toBeUndefined();
  });

  it.each(LEGACY_SECRET_CASES)(
    "安装与自更新守卫拒绝 gateway.yaml 旧密钥字段且不回显值：$name",
    async ({ yaml, field, hint }) => {
      const root = tmp();
      const secretValue = "LEAK_SECRET_VALUE_123";
      writeFileSync(join(root, "gateway.yaml"), yaml(secretValue));

      for (const guard of [assertNoLegacyConfig, selfUpdate.assertConfigCompatibleForUpdate]) {
        const message = await rejectionOf(guard(root));
        expect(message).toContain(`gateway.yaml 的 ${field}`);
        expect(message).toContain(hint);
        expect(message).not.toContain(secretValue);
      }
    },
  );

  it.each(LEGACY_SECRET_CASES)(
    "旧密钥字段含空值也在 prepareConfig 写入前拒绝：$name",
    async ({ yaml, field, hint }) => {
      const currentDir = tmp();
      copyFileSync(join(ROOT, "gateway.yaml.example"), join(currentDir, "gateway.yaml.example"));
      copyFileSync(join(ROOT, "secrets.yaml.example"), join(currentDir, "secrets.yaml.example"));

      const installRoot = tmp();
      const configPath = join(installRoot, "gateway.yaml");
      const secretsPath = join(installRoot, "secrets.yaml");

      for (const value of ["LEAK_SECRET_VALUE_123", '""']) {
        const original = yaml(value);
        writeFileSync(configPath, original);

        const message = await rejectionOf(
          prepareConfig({
            installRoot,
            currentDir,
            port: 3100,
            searxngUrl: "http://127.0.0.1:18888",
            flaresolverrUrl: "http://127.0.0.1:18192",
            flaresolverrEnabled: false,
          }),
        );

        expect(message).toContain(`gateway.yaml 的 ${field}`);
        expect(message).toContain(hint);
        expect(message).not.toContain("LEAK_SECRET_VALUE_123");
        expect(readFileSync(configPath, "utf8")).toBe(original);
        expect(existsSync(secretsPath)).toBe(false);
      }
    },
  );

  it("extensions.<id>.config 下的同名键不误判为旧密钥", async () => {
    const root = tmp();
    writeFileSync(
      join(root, "gateway.yaml"),
      JSON.stringify({
        extensions: {
          demo: {
            config: {
              gateway: { token: "ext-token" },
              embedding: { api_key: "ext-emb" },
              search: {
                reverse_image: { saucenao: { api_key: "ext-sauce" } },
                deepseek: { api_key: "ext-deepseek" },
              },
              bilibili: { http: { token: "ext-bilibili" } },
              browser: { proxy_password: "ext-proxy" },
            },
          },
        },
      }),
    );

    await expect(assertNoLegacyConfig(root)).resolves.toBeUndefined();
    await expect(selfUpdate.assertConfigCompatibleForUpdate(root)).resolves.toBeUndefined();
  });

  it.each(LEGACY_SEARXNG_CASES)(
    "prepareConfig 遇到旧 SearXNG 配置时拒绝且不改写文件：%s",
    async (_name, yaml, field) => {
      const currentDir = tmp();
      copyFileSync(join(ROOT, "gateway.yaml.example"), join(currentDir, "gateway.yaml.example"));
      copyFileSync(join(ROOT, "secrets.yaml.example"), join(currentDir, "secrets.yaml.example"));

      const installRoot = tmp();
      const configPath = join(installRoot, "gateway.yaml");
      writeFileSync(configPath, yaml);

      const message = await rejectionOf(
        prepareConfig({
          installRoot,
          currentDir,
          port: 3100,
          searxngUrl: "http://127.0.0.1:18888",
          flaresolverrUrl: "http://127.0.0.1:18192",
          flaresolverrEnabled: false,
        }),
      );

      expect(message).toMatch(field);
      expect(readFileSync(configPath, "utf8")).toBe(yaml);
      expect(existsSync(join(installRoot, "secrets.yaml"))).toBe(false);
    },
  );

  it("prepareConfig 遇到旧搜索配置时拒绝且不改写文件", async () => {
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
    ).rejects.toThrow(/search\.engines/);

    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(existsSync(join(installRoot, "secrets.yaml"))).toBe(false);
  });

  it("安装 CLI 命中旧 searxng 配置时在切换 current 前退出", () => {
    const root = tmp();
    const configPath = join(root, "gateway.yaml");
    const original = "searxng:\n  url: http://127.0.0.1:8888\n";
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
    expect(result.stderr).toContain("searxng");
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(existsSync(join(root, "data", "current.json"))).toBe(false);
    expect(existsSync(join(root, "data", "current"))).toBe(false);
    expect(existsSync(join(root, "secrets.yaml"))).toBe(false);
  });

  it("安装 CLI 命中 search.routing.searxng_role 时在切换 current 前退出", () => {
    const root = tmp();
    const configPath = join(root, "gateway.yaml");
    const original = "search:\n  routing:\n    searxng_role: fallback\n";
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
    expect(result.stderr).toContain("search.routing.searxng_role");
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(existsSync(join(root, "data", "current.json"))).toBe(false);
  });

  it("安装 CLI 命中旧搜索路由配置时在切换 current 前退出", () => {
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
    expect(result.stderr).toContain("旧版搜索路由配置");
    expect(result.stderr).not.toContain("asg migrate search-sources");
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(existsSync(join(root, "data", "current.json"))).toBe(false);
    expect(existsSync(join(root, "data", "current"))).toBe(false);
    expect(existsSync(join(root, "secrets.yaml"))).toBe(false);
  });

  it("安装 CLI --launch-only 不重写配置且行为不变", () => {
    const root = tmp();
    writeFileSync(
      join(root, "gateway.yaml"),
      "gateway:\n  port: 4321\nsearch:\n  sources:\n    web:\n      type: searxng\n      url: http://127.0.0.1:8888\n",
    );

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
    await expect(selfUpdate.assertNoLegacyConfig(root)).rejects.toThrow(field);
    const message = await rejectionOf(selfUpdate.assertConfigCompatibleForUpdate(root));
    expect(message).not.toMatch(/离线迁移|asg migrate search-sources/);
  });

  it.each(LEGACY_SEARXNG_CASES)("切换版本前拒绝旧 SearXNG 配置：%s", async (_name, yaml, field) => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), yaml);

    await expect(selfUpdate.assertConfigCompatibleForUpdate(root)).rejects.toThrow(field);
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
        "  sources:",
        "    web:",
        "      type: searxng",
        "      url: http://127.0.0.1:8888",
        "      timeout_ms: 5000",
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
