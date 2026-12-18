import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { Reporter } from "../../src/cli/output.js";
import {
  listEngines,
  parseEngineRef,
  readLocalEngines,
  setEngines,
} from "../../src/cli/engines/catalog.js";
import type { EngineRecord } from "../../src/engines/types.js";
import {
  run as enginesRun,
  setRestartForTests,
  setStdinReaderForTests,
} from "../../src/cli/commands/engines.js";
import {
  run as categoriesRun,
  setCategoriesRestartForTests,
} from "../../src/cli/commands/categories.js";

const reporter = new Reporter({ json: true, jsonl: false });
const dirs: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];
const restartCalls: string[] = [];

const SETTINGS_PATH = path.join("data", "deps", "searxng", "settings.yml");

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-engines-"));
  dirs.push(dir);
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

const SETTINGS_YML = [
  "use_default_settings: true",
  "engines:",
  "  - name: bilibili",
  "    disabled: false",
  "    categories: [videos]",
  "  - name: google",
  "    disabled: true",
  "  - name: tavily",
  "    disabled: false",
  "",
].join("\n");

function gatewayConfig(searxngUrl: string, extra: string[] = []): string {
  return [
    "gateway:",
    "  port: 3000",
    "search:",
    "  sources:",
    "    searxng:",
    "      type: searxng",
    `      url: ${searxngUrl}`,
    "      timeout_ms: 5000",
    "  routing:",
    "    categories:",
    "      general:",
    "        resident: [searxng:bilibili]",
    "        rotating: [searxng:tavily]",
    ...extra,
    "  reverse_image:",
    "    sources: [tracemoe, baidu]",
    "",
  ].join("\n");
}

function makeRoot(options: { searxngUrl?: string; saucenaoKey?: string; config?: string } = {}): string {
  const root = tempRoot();
  write(path.join(root, "gateway.yaml"), options.config ?? gatewayConfig(options.searxngUrl ?? "http://127.0.0.1:1"));
  write(path.join(root, SETTINGS_PATH), SETTINGS_YML);
  if (options.saucenaoKey !== undefined) {
    write(
      path.join(root, "secrets.yaml"),
      [
        "search:",
        "  reverse_image:",
        "    saucenao:",
        `      api_key: ${JSON.stringify(options.saucenaoKey)}`,
        "",
      ].join("\n"),
    );
  }
  return root;
}

function appendBaiduToSettings(root: string, disabled: boolean): void {
  const file = path.join(root, SETTINGS_PATH);
  fs.appendFileSync(file, `  - name: baidu\n    disabled: ${disabled}\n`, "utf8");
}

/** 用给定 engines 段覆盖 settings.yml。 */
function writeSettings(root: string, engines: string[]): void {
  write(
    path.join(root, SETTINGS_PATH),
    ["use_default_settings: true", "engines:", ...engines, ""].join("\n"),
  );
}

/** 写入 DeepSeek 通用上游密钥；值可以是明文或 `env:NAME`。 */
function writeDeepseekSecret(root: string, value: string): void {
  write(
    path.join(root, "secrets.yaml"),
    ["search:", "  deepseek:", `    api_key: ${JSON.stringify(value)}`, ""].join("\n"),
  );
}

/** 安装一个最小 search 扩展，用于 gateway.search 的 route / secret 测试。 */
function writeSearchExtension(
  root: string,
  options: {
    dir: string;
    name: string;
    requiresV2?: string[];
    enabledPathV2?: string[] | null;
    legacyRequires?: string[];
    legacyEnabledPath?: string[];
  },
): void {
  const dir = path.join(root, "data", "extensions", options.dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "asg-extension.json"),
    JSON.stringify({
      id: options.dir,
      name: options.name,
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
    }),
    "utf8",
  );
  const enabledPathV2 =
    options.enabledPathV2 === null
      ? undefined
      : options.enabledPathV2 ?? ["extensions", options.dir, "config", "enabled"];
  const lines = [
    "export const engine = {",
    `  id: "gateway.search:${options.name}",`,
    '  group: "gateway.search",',
    `  name: ${JSON.stringify(options.name)},`,
    '  kind: "gateway",',
    `  displayName: ${JSON.stringify(`Demo ${options.name}`)},`,
    "  capabilities: () => [",
    "    { category: 'demo', own: true, requiresQuery: true },",
    "    { category: 'demo_hot', own: true, requiresQuery: false },",
    "  ],",
    "  available: () => true,",
    "  enabled: (ctx) => ctx.pluginConfig?.enabled !== false && ctx.pluginConfig?.search?.enabled !== false,",
  ];
  if (enabledPathV2 !== undefined) {
    lines.push(`  enabledPathV2: ${JSON.stringify(enabledPathV2)},`);
  }
  if (options.requiresV2) lines.push(`  requiresV2: ${JSON.stringify(options.requiresV2)},`);
  if (options.legacyEnabledPath) {
    lines.push(`  enabledPath: ${JSON.stringify(options.legacyEnabledPath)},`);
  }
  if (options.legacyRequires) lines.push(`  requires: ${JSON.stringify(options.legacyRequires)},`);
  lines.push(
    "  runtime: {",
    '    kind: "search",',
    "    search: async () => ({ ok: false, error: { kind: 'api', message: 'x' }, latencyMs: 0 }),",
    "  },",
    "};",
    "",
  );
  fs.writeFileSync(path.join(dir, "index.mjs"), lines.join("\n"), "utf8");
}

/** 安装一个最小反向图搜扩展，用于 CLI 发现/启停插件源。 */
function writeReverseImageExtension(root: string, dir: string, name: string): void {
  const target = path.join(root, "data", "extensions", dir);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(
    path.join(target, "asg-extension.json"),
    JSON.stringify({
      id: dir,
      name,
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
    }),
    "utf8",
  );
  const entry = [
    "export const engine = {",
    `  id: ${JSON.stringify(`gateway.reverse_image:${name}`)},`,
    '  group: "gateway.reverse_image",',
    `  name: ${JSON.stringify(name)},`,
    '  kind: "gateway",',
    `  displayName: ${JSON.stringify(name)},`,
    "  capabilities: () => [{ category: 'search_by_image', own: false, requiresQuery: false }],",
    "  available: () => true,",
    "  runtime: {",
    '    kind: "reverse_image",',
    "    search: async () => ({ ok: true, latencyMs: 0, results: [] }),",
    "  },",
    "};",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(target, "index.mjs"), entry, "utf8");
}

function read(root: string, relative: string): string {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

function parse(root: string, relative: string): Record<string, unknown> {
  return YAML.parse(read(root, relative)) as Record<string, unknown>;
}

function hasBak(root: string, relative: string): boolean {
  return fs.existsSync(path.join(root, `${relative}.bak`));
}

function listenConfig(payload: unknown): Promise<string> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url === "/config") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

/** 密钥环境变量会让依赖检查与运行期行为受宿主机影响；测试期间清空并在结束后恢复。 */
const SECRET_ENV_KEYS = [
  "GATEWAY_TOKEN",
  "EMBEDDING_API_KEY",
  "SAUCENAO_API_KEY",
  "DEEPSEEK_API_KEY",
  "BROWSER_PROXY_PASSWORD",
  "ASG_TEST_SEARXNG_KEY",
] as const;
const savedSecretEnv = new Map<string, string | undefined>();

beforeEach(() => {
  restartCalls.length = 0;
  setRestartForTests(async (root) => {
    restartCalls.push(root);
  });
  setCategoriesRestartForTests(async (root) => {
    restartCalls.push(root);
  });
  for (const key of SECRET_ENV_KEYS) {
    savedSecretEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  setRestartForTests(null);
  setStdinReaderForTests(null);
  setCategoriesRestartForTests(null);
  for (const key of SECRET_ENV_KEYS) {
    const value = savedSecretEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedSecretEnv.clear();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

afterAll(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("engines list（本地视图）", () => {
  it("合并 searxng 与网关源，routing / requires 正确", () => {
    const root = makeRoot();
    const engines = readLocalEngines(root);
    const byId = new Map(engines.map((engine) => [engine.id, engine]));

    expect(byId.get("searxng:bilibili")).toMatchObject({
      kind: "searxng",
      enabled: true,
      routing: ["resident"],
    });
    expect(byId.get("searxng:tavily")).toMatchObject({
      kind: "searxng",
      enabled: true,
      routing: ["rotating"],
    });
    // 原生 Tavily 组件与 SearXNG 内部引擎同名时以限定名区分（C-03 / CLI 契约）。
    expect(byId.get("gateway.search:tavily")).toMatchObject({
      kind: "gateway",
      enabled: false,
      available: false,
      routing: ["general", "news", "finance"],
    });
    expect(byId.get("searxng:google")).toMatchObject({
      kind: "searxng",
      enabled: false,
      routing: [],
    });

    expect(byId.get("gateway.reverse_image:tracemoe")).toMatchObject({
      kind: "gateway",
      enabled: true,
      available: true,
      routing: ["search_by_image"],
    });
    expect(byId.get("gateway.reverse_image:baidu")).toMatchObject({ kind: "gateway", enabled: true, available: true });

    const saucenao = byId.get("gateway.reverse_image:saucenao")!;
    expect(saucenao).toMatchObject({
      kind: "gateway",
      enabled: false,
      available: false,
      routing: ["search_by_image"],
    });
    expect(saucenao.requires).toEqual(["secrets.search.reverse_image.saucenao.api_key"]);
    expect(engines.every((engine) => engine.source === undefined)).toBe(true);
  });

  it("每条记录都有 id / group，且核心不再内置 gateway.search", () => {
    const root = makeRoot();
    const engines = readLocalEngines(root);
    const byId = new Map(engines.map((engine) => [engine.id, engine]));

    expect(engines.every((engine) => engine.id === `${engine.group}:${engine.name}`)).toBe(true);
    expect(byId.get("searxng:bilibili")).toMatchObject({ name: "bilibili", group: "searxng" });
    expect(byId.get("gateway.reverse_image:baidu")).toMatchObject({
      name: "baidu",
      group: "gateway.reverse_image",
    });
    expect(byId.get("gateway.search:weibo")).toBeUndefined();
  });

  it("有 saucenao 密钥时 available=true", () => {
    const root = makeRoot({ saucenaoKey: "abc" });
    const saucenao = readLocalEngines(root).find((engine) => engine.name === "saucenao")!;
    expect(saucenao.available).toBe(true);
    expect(saucenao.enabled).toBe(false);
  });

  it("settings.yml 缺失时仍显示网关源与配置里引用的引擎", () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, SETTINGS_PATH));

    const engines = readLocalEngines(root);
    const names = engines.map((engine) => engine.name);
    expect(names).toEqual(expect.arrayContaining(["bilibili", "tavily", "tracemoe", "saucenao", "baidu"]));
  });
});

describe("searxng 密钥依赖", () => {
  it("settings.yml 的 api_key 字段生成 require，并影响 available", () => {
    const root = makeRoot();
    writeSettings(root, [
      "  - name: mojeek",
      '    api_key: ""',
      "  - name: duckduckgo",
      '    api_key: ""',
      "    about:",
      "      require_api_key: false",
      "  - name: bilibili",
      "    disabled: false",
    ]);

    const engines = readLocalEngines(root);
    const keyed = engines.find((engine) => engine.id === "searxng:mojeek")!;
    expect(keyed.requires).toEqual(["searxng.engines.mojeek.api_key"]);
    expect(keyed.available).toBe(false);

    const duckduckgo = engines.find((engine) => engine.id === "searxng:duckduckgo")!;
    expect(duckduckgo.requires).toBeUndefined();
    expect(duckduckgo.available).toBe(true);

    const bilibili = engines.find((engine) => engine.id === "searxng:bilibili")!;
    expect(bilibili.requires).toBeUndefined();
  });

  it("api_key 为空时 enable 报 MISSING_SECRET，且不写文件、不重启", async () => {
    const root = makeRoot();
    writeSettings(root, ["  - name: mojeek", '    api_key: ""']);
    const settingsBefore = read(root, SETTINGS_PATH);
    const configBefore = read(root, "gateway.yaml");

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "searxng:mojeek"] }),
    ).rejects.toMatchObject({
      code: "MISSING_SECRET",
      exitCode: 4,
      details: {
        missing: [
          { engine: "searxng:mojeek", requires: ["searxng.engines.mojeek.api_key"] },
        ],
      },
    });

    expect(read(root, SETTINGS_PATH)).toBe(settingsBefore);
    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(restartCalls).toHaveLength(0);
  });

  it("api_key 非空时允许 enable", async () => {
    const root = makeRoot();
    writeSettings(root, ["  - name: mojeek", "    api_key: exa-key"]);

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "searxng:mojeek"] }),
    ).resolves.toMatchObject({ data: { changed: ["searxng:mojeek"] } });

    const doc = parse(root, SETTINGS_PATH) as {
      engines: Array<{ name: string; disabled?: boolean }>;
    };
    expect(doc.engines.find((engine) => engine.name === "mojeek")!.disabled).toBe(false);
    expect(restartCalls).toHaveLength(1);
  });

  it("api_key 支持 env:NAME 与 ${VAR} 占位符", async () => {
    const root = makeRoot();
    process.env.ASG_TEST_SEARXNG_KEY = "from-env";
    writeSettings(root, ["  - name: mojeek", "    api_key: env:ASG_TEST_SEARXNG_KEY"]);
    await expect(
      enginesRun({ root, reporter, rest: ["enable", "searxng:mojeek"] }),
    ).resolves.toMatchObject({ data: { changed: ["searxng:mojeek"] } });

    const root2 = makeRoot();
    writeSettings(root2, ["  - name: mojeek", '    api_key: "${ASG_TEST_SEARXNG_KEY}"']);
    await expect(
      enginesRun({ root: root2, reporter, rest: ["enable", "searxng:mojeek"] }),
    ).resolves.toMatchObject({ data: { changed: ["searxng:mojeek"] } });

    delete process.env.ASG_TEST_SEARXNG_KEY;
    const root3 = makeRoot();
    writeSettings(root3, ["  - name: mojeek", '    api_key: "${ASG_TEST_SEARXNG_KEY}"']);
    await expect(
      enginesRun({ root: root3, reporter, rest: ["enable", "searxng:mojeek"] }),
    ).rejects.toMatchObject({ code: "MISSING_SECRET" });
  });
});

describe("engines list --all", () => {
  it("叠加 searxng /config 全量列表并标记 source", async () => {
    const url = await listenConfig({
      engines: [
        { name: "bilibili", enabled: true },
        { name: "google", enabled: true },
        { name: "bing", enabled: true },
        { name: "mojeek", enabled: false },
      ],
    });
    const root = makeRoot({ searxngUrl: url });

    const engines = await listEngines(root, { all: true });
    const byName = new Map(engines.map((engine) => [engine.name, engine]));

    // 本地条目以文件为准，并标记 local
    expect(byName.get("google")).toMatchObject({ enabled: false, source: "local" });
    expect(byName.get("bilibili")).toMatchObject({ source: "local" });
    // 远端独有条目
    expect(byName.get("bing")).toMatchObject({ kind: "searxng", enabled: true, source: "default" });
    expect(byName.get("mojeek")).toMatchObject({ enabled: false, source: "default" });
    // 网关源不受 --all 影响
    expect(byName.get("saucenao")!.source).toBeUndefined();

    const result = await enginesRun({ root, reporter, rest: ["list", "--all"] });
    expect(result.data).toMatchObject({ scope: "all" });
  });

  it("远端同名引擎不覆盖网关记录", async () => {
    const url = await listenConfig({
      engines: [
        { name: "baidu", enabled: true },
        { name: "weibo", enabled: true },
      ],
    });
    const root = makeRoot({ searxngUrl: url });

    const engines = await listEngines(root, { all: true });
    const gatewayBaidu = engines.find((engine) => engine.id === "gateway.reverse_image:baidu")!;
    expect(gatewayBaidu).toMatchObject({ kind: "gateway", enabled: true });
    expect(gatewayBaidu.source).toBeUndefined();

    // 远端确实带了同名的 searxng 条目，两条记录同时存在
    expect(engines.find((engine) => engine.id === "searxng:baidu")).toMatchObject({
      kind: "searxng",
      source: "default",
    });
    expect(engines.find((engine) => engine.id === "searxng:weibo")).toMatchObject({
      kind: "searxng",
      source: "default",
    });
  });

  it("searxng 不在线时报 BACKEND_DOWN（退出码 1）", async () => {
    const root = makeRoot({ searxngUrl: "http://127.0.0.1:1" });
    await expect(enginesRun({ root, reporter, rest: ["list", "--all"] })).rejects.toMatchObject({
      code: "BACKEND_DOWN",
      exitCode: 1,
    });
  });
});

describe("parseEngineRef", () => {
  it("按最长前缀识别限定名", () => {
    expect(parseEngineRef("gateway.reverse_image:baidu")).toEqual({
      group: "gateway.reverse_image",
      name: "baidu",
    });
    expect(parseEngineRef("gateway.search:weibo")).toEqual({
      group: "gateway.search",
      name: "weibo",
    });
    expect(parseEngineRef("gateway.upstream:deepseek")).toEqual({
      group: "gateway.upstream",
      name: "deepseek",
    });
    expect(parseEngineRef("searxng:google")).toEqual({ group: "searxng", name: "google" });
    expect(parseEngineRef("searxng")).toEqual({ name: "searxng" });
    expect(parseEngineRef("google")).toEqual({ name: "google" });
  });
});

describe("engines enable/disable", () => {
  it("批量修改两种文件后只重启一次", async () => {
    const root = makeRoot();
    const settingsBefore = read(root, SETTINGS_PATH);
    const configBefore = read(root, "gateway.yaml");

    const result = await enginesRun({ root, reporter, rest: ["enable", "google", "baidu"] });

    expect(result.data).toEqual({
      changed: ["google", "baidu"],
      restart: "all",
      restarted: true,
    });
    expect(result.human).toContain("MCP 连接");
    expect(restartCalls).toEqual([root]);

    const searxngDoc = parse(root, SETTINGS_PATH) as {
      engines: Array<{ name: string; disabled: boolean }>;
    };
    const google = searxngDoc.engines.find((engine) => engine.name === "google")!;
    expect(google.disabled).toBe(false);
    // 其它字段与注释不受影响（tavily 仍启用）
    expect(read(root, SETTINGS_PATH)).toMatch(/categories:\s*\[\s*videos\s*\]/);

    // baidu 本来就在 sources 中；config 无需重写
    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(hasBak(root, "gateway.yaml")).toBe(false);
    expect(settingsBefore).not.toBe(read(root, SETTINGS_PATH));
  });

  it("disable 从 sources 数组移除网关源并写回 gateway.yaml", async () => {
    const root = makeRoot();
    await enginesRun({ root, reporter, rest: ["disable", "tracemoe", "google"] });

    const config = read(root, "gateway.yaml");
    expect(config).toContain("sources:");
    expect(config).not.toContain("tracemoe");
    expect(config).toContain("baidu");
    expect(hasBak(root, "gateway.yaml")).toBe(true);
    expect(restartCalls).toHaveLength(1);
  });

  it("本地 settings.yml 没有的引擎追加最小条目", async () => {
    const root = makeRoot();
    // routing.categories 里引用 newengine，但 settings.yml 没有
    write(
      path.join(root, "gateway.yaml"),
      gatewayConfig("http://127.0.0.1:1").replace(
        "resident: [searxng:bilibili]",
        "resident: [searxng:bilibili, searxng:newengine]",
      ),
    );

    await enginesRun({ root, reporter, rest: ["enable", "newengine"] });

    const settings = read(root, SETTINGS_PATH);
    expect(settings).toContain("name: newengine");
    expect(settings).toContain("disabled: false");
    expect(restartCalls).toHaveLength(1);
  });

  it("缺 secret 时拒绝启用 saucenao，且一个文件都不写", async () => {
    const root = makeRoot();
    const settingsBefore = read(root, SETTINGS_PATH);
    const configBefore = read(root, "gateway.yaml");

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "saucenao"] }),
    ).rejects.toMatchObject({ code: "MISSING_SECRET", exitCode: 4 });

    expect(read(root, SETTINGS_PATH)).toBe(settingsBefore);
    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(restartCalls).toHaveLength(0);
  });

  it("批量全有或全无：任一缺 secret 时第一个文件也不改", async () => {
    const root = makeRoot();
    const settingsBefore = read(root, SETTINGS_PATH);
    const configBefore = read(root, "gateway.yaml");

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "google", "saucenao"] }),
    ).rejects.toMatchObject({ code: "MISSING_SECRET", exitCode: 4 });

    expect(read(root, SETTINGS_PATH)).toBe(settingsBefore);
    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(restartCalls).toHaveLength(0);
  });

  it("有 secret 时可以启用 saucenao", () => {
    const root = makeRoot({ saucenaoKey: "abc" });
    setEngines(root, ["saucenao"], true);

    expect(read(root, "gateway.yaml")).toContain("saucenao");
    expect(restartCalls).toHaveLength(0); // 纯函数不重启
  });

  it("未知引擎名报 ENGINE_NOT_FOUND，不写文件", async () => {
    const root = makeRoot();
    const configBefore = read(root, "gateway.yaml");

    await expect(enginesRun({ root, reporter, rest: ["enable", "nope"] })).rejects.toMatchObject({
      code: "ENGINE_NOT_FOUND",
      exitCode: 4,
    });
    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(restartCalls).toHaveLength(0);
  });

  it("未知限定名报 ENGINE_NOT_FOUND", async () => {
    const root = makeRoot();

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "gateway.reverse_image:nope"] }),
    ).rejects.toMatchObject({ code: "ENGINE_NOT_FOUND", exitCode: 4 });

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "searxng:nope"] }),
    ).rejects.toMatchObject({
      code: "ENGINE_NOT_FOUND",
      exitCode: 4,
      message: expect.stringContaining("searxng 未运行"),
    });
    expect(restartCalls).toHaveLength(0);
  });

  it("只禁用 searxng 引擎时不改 gateway.yaml", async () => {
    const root = makeRoot();
    const configBefore = read(root, "gateway.yaml");

    await enginesRun({ root, reporter, rest: ["disable", "bilibili"] });

    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(hasBak(root, "gateway.yaml")).toBe(false);
    expect(read(root, SETTINGS_PATH)).toMatch(/name: bilibili\n\s+disabled: true/);
    expect(restartCalls).toHaveLength(1);
  });

  it("无实际变化时不产生写入，changed 仍返回输入", () => {
    const root = makeRoot();
    const settingsBefore = read(root, SETTINGS_PATH);
    const configBefore = read(root, "gateway.yaml");

    const result = setEngines(root, ["bilibili"], true);

    expect(result.changed).toEqual(["bilibili"]);
    expect(read(root, SETTINGS_PATH)).toBe(settingsBefore);
    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(hasBak(root, "gateway.yaml")).toBe(false);
  });
});

describe("限定名写入", () => {
  it("searxng:google 只改 settings.yml", async () => {
    const root = makeRoot();
    const configBefore = read(root, "gateway.yaml");

    await enginesRun({ root, reporter, rest: ["enable", "searxng:google"] });

    const searxngDoc = parse(root, SETTINGS_PATH) as {
      engines: Array<{ name: string; disabled: boolean }>;
    };
    expect(searxngDoc.engines.find((engine) => engine.name === "google")!.disabled).toBe(false);
    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(hasBak(root, "gateway.yaml")).toBe(false);
    expect(restartCalls).toHaveLength(1);
  });

  it("gateway.reverse_image:tracemoe 只改 gateway.yaml", async () => {
    const root = makeRoot();
    const settingsBefore = read(root, SETTINGS_PATH);

    await enginesRun({ root, reporter, rest: ["disable", "gateway.reverse_image:tracemoe"] });

    const config = parse(root, "gateway.yaml") as {
      search: { reverse_image: { sources: string[] } };
    };
    expect(config.search.reverse_image.sources).toEqual(["baidu"]);
    expect(read(root, SETTINGS_PATH)).toBe(settingsBefore);
    expect(hasBak(root, "gateway.yaml")).toBe(true);
    expect(restartCalls).toHaveLength(1);
  });
});

describe("gateway.reverse_image 插件接入", () => {
  it("已加载的反图插件可经 CLI list / enable / disable", async () => {
    const root = makeRoot();
    writeReverseImageExtension(root, "pixivrev", "pixivrev");

    const listed = await enginesRun({ root, reporter, rest: ["list"] });
    const plugin = (
      listed.data as { engines: Array<{ id: string; enabled: boolean; pluginId?: string }> }
    ).engines.find((engine) => engine.id === "gateway.reverse_image:pixivrev")!;
    expect(plugin).toMatchObject({ enabled: false, pluginId: "pixivrev" });

    const enabled = await enginesRun({
      root,
      reporter,
      rest: ["enable", "gateway.reverse_image:pixivrev"],
    });
    expect(enabled.data).toMatchObject({
      changed: ["gateway.reverse_image:pixivrev"],
      restarted: true,
    });
    let config = parse(root, "gateway.yaml") as {
      search: { reverse_image: { sources: string[] } };
    };
    expect(config.search.reverse_image.sources).toEqual(["tracemoe", "baidu", "pixivrev"]);

    const disabled = await enginesRun({
      root,
      reporter,
      rest: ["disable", "gateway.reverse_image:pixivrev"],
    });
    expect(disabled.data).toMatchObject({ changed: ["gateway.reverse_image:pixivrev"] });
    config = parse(root, "gateway.yaml") as {
      search: { reverse_image: { sources: string[] } };
    };
    expect(config.search.reverse_image.sources).toEqual(["tracemoe", "baidu"]);
    expect(restartCalls).toHaveLength(2);
  });
});

describe("同名冲突", () => {
  it("裸名 baidu 报 ENGINE_AMBIGUOUS", async () => {
    const root = makeRoot();
    appendBaiduToSettings(root, false);

    await expect(enginesRun({ root, reporter, rest: ["enable", "baidu"] })).rejects.toMatchObject({
      code: "ENGINE_AMBIGUOUS",
      exitCode: 4,
      details: { engines: ["searxng:baidu", "gateway.reverse_image:baidu"] },
    });
    expect(restartCalls).toHaveLength(0);
  });

  it("searxng:baidu 与 gateway.reverse_image:baidu 分别写各自文件", async () => {
    const searxngRoot = makeRoot();
    appendBaiduToSettings(searxngRoot, true);
    const searxngConfigBefore = read(searxngRoot, "gateway.yaml");

    await enginesRun({ root: searxngRoot, reporter, rest: ["enable", "searxng:baidu"] });

    const searxngDoc = parse(searxngRoot, SETTINGS_PATH) as {
      engines: Array<{ name: string; disabled: boolean }>;
    };
    expect(searxngDoc.engines.find((engine) => engine.name === "baidu")!.disabled).toBe(false);
    expect(read(searxngRoot, "gateway.yaml")).toBe(searxngConfigBefore);

    const gatewayRoot = makeRoot();
    appendBaiduToSettings(gatewayRoot, false);
    const gatewaySettingsBefore = read(gatewayRoot, SETTINGS_PATH);

    await enginesRun({
      root: gatewayRoot,
      reporter,
      rest: ["disable", "gateway.reverse_image:baidu"],
    });

    const config = parse(gatewayRoot, "gateway.yaml") as {
      search: { reverse_image: { sources: string[] } };
    };
    expect(config.search.reverse_image.sources).toEqual(["tracemoe"]);
    expect(read(gatewayRoot, SETTINGS_PATH)).toBe(gatewaySettingsBefore);
  });
});

describe("组合与失败处理", () => {
  it("searxng + gateway 同时变化时写两个文件，只重启一次", async () => {
    const root = makeRoot();

    await enginesRun({
      root,
      reporter,
      rest: ["disable", "searxng:bilibili", "gateway.reverse_image:tracemoe"],
    });

    const searxngDoc = parse(root, SETTINGS_PATH) as {
      engines: Array<{ name: string; disabled: boolean }>;
    };
    expect(searxngDoc.engines.find((engine) => engine.name === "bilibili")!.disabled).toBe(true);

    const config = parse(root, "gateway.yaml") as {
      search: { reverse_image: { sources: string[] } };
    };
    expect(config.search.reverse_image.sources).toEqual(["baidu"]);
    expect(hasBak(root, "gateway.yaml")).toBe(true);
    expect(restartCalls).toEqual([root]);
  });

  it("gateway.yaml 校验失败时不写任何文件", async () => {
    const root = makeRoot({
      config: gatewayConfig("http://127.0.0.1:1", [
        "  weibo:",
        "    enabled: true",
        "    bogus: 1",
      ]),
    });
    const settingsBefore = read(root, SETTINGS_PATH);
    const configBefore = read(root, "gateway.yaml");

    await expect(
      enginesRun({
        root,
        reporter,
        rest: ["disable", "searxng:bilibili", "gateway.reverse_image:tracemoe"],
      }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID", exitCode: 4 });

    expect(read(root, SETTINGS_PATH)).toBe(settingsBefore);
    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(restartCalls).toHaveLength(0);
  });

  it("第二个文件写失败时回滚已写文件", async () => {
    const root = makeRoot();
    const settingsBefore = read(root, SETTINGS_PATH);
    const configBefore = read(root, "gateway.yaml");
    // 让 writeConfigFile 的 .bak 备份失败（目标是目录）
    fs.mkdirSync(path.join(root, "gateway.yaml.bak"));

    await expect(
      enginesRun({
        root,
        reporter,
        rest: ["disable", "searxng:bilibili", "gateway.reverse_image:tracemoe"],
      }),
    ).rejects.toBeTruthy();

    expect(read(root, SETTINGS_PATH)).toBe(settingsBefore);
    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(restartCalls).toHaveLength(0);
  });
});

describe("engines route", () => {
  it("searxng 旧 route 不再写入 search.engines，并指引改用 categories route", async () => {
    const root = makeRoot();
    const before = read(root, "gateway.yaml");

    await expect(
      enginesRun({ root, reporter, rest: ["route", "searxng:bilibili", "rotating"] }),
    ).rejects.toMatchObject({
      code: "ENGINE_NO_ROUTING",
      exitCode: 4,
      message: expect.stringContaining("asg categories route"),
    });

    await expect(
      enginesRun({ root, reporter, rest: ["route", "bilibili", "resident", "--category", "news"] }),
    ).rejects.toMatchObject({
      code: "ENGINE_NO_ROUTING",
      exitCode: 4,
      message: expect.stringContaining("asg categories route"),
    });

    expect(read(root, "gateway.yaml")).toBe(before);
    expect(restartCalls).toHaveLength(0);
  });

  it("首次为本地已有的具名 SearXNG 免费源写入类别策略，不引入旧商业源", async () => {
    const root = makeRoot();
    writeSettings(root, [
      "  - name: google",
      "    disabled: true",
      "  - name: exaapi",
      "    disabled: false",
    ]);

    await categoriesRun({
      root,
      reporter,
      rest: ["route", "searxng:google", "--category", "general", "rotating"],
    });

    const config = parse(root, "gateway.yaml") as {
      search: {
        engines?: unknown;
        routing: { categories: Record<string, { resident?: string[]; rotating?: string[] }> };
      };
    };
    expect(config.search.engines).toBeUndefined();
    expect(config.search.routing.categories.general!.resident).toEqual(["searxng:bilibili"]);
    expect(config.search.routing.categories.general!.rotating).toEqual([
      "searxng:tavily",
      "searxng:google",
    ]);
    expect(read(root, "gateway.yaml")).not.toContain("exaapi");
    expect(restartCalls).toEqual([root]);

    const cleared = await categoriesRun({
      root,
      reporter,
      rest: ["clear", "searxng:google", "--category", "general"],
    });
    expect(cleared.data).toMatchObject({ source: "searxng:google", routing: [] });
    const after = parse(root, "gateway.yaml") as {
      search: { routing: { categories: Record<string, { rotating?: string[] }> } };
    };
    expect(after.search.routing.categories.general!.rotating).toEqual(["searxng:tavily"]);
    expect(restartCalls).toHaveLength(2);
  });

  it("categories route 允许具名 SearXNG 引擎写入非通用类别", async () => {
    const root = makeRoot();
    writeSettings(root, [
      "  - name: google",
      "    disabled: true",
    ]);
    const routed = await categoriesRun({
      root,
      reporter,
      rest: ["route", "searxng:google", "--category", "news", "rotating"],
    });
    expect(routed.data).toMatchObject({
      source: "searxng:google",
      category: "news",
      routing: ["rotating"],
      restarted: true,
    });
    const config = parse(root, "gateway.yaml") as {
      search: { routing: { categories: Record<string, { rotating?: string[] }> } };
    };
    expect(config.search.routing.categories.news!.rotating).toEqual(["searxng:google"]);
  });

  it("已退出的 SearXNG 商业源禁止路由，但允许清理已有策略引用", async () => {
    const root = makeRoot({
      config: gatewayConfig("http://127.0.0.1:1").replace(
        "rotating: [searxng:tavily]",
        "rotating: [searxng:exaapi]",
      ),
    });

    await expect(
      categoriesRun({
        root,
        reporter,
        rest: ["route", "searxng:exaapi", "--category", "general", "resident"],
      }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID", exitCode: 4 });
    expect(restartCalls).toHaveLength(0);

    const cleared = await categoriesRun({
      root,
      reporter,
      rest: ["clear", "searxng:exaapi", "--category", "general"],
    });
    expect(cleared.data).toMatchObject({ source: "searxng:exaapi", routing: [] });
    const config = parse(root, "gateway.yaml") as {
      search: { routing: { categories: Record<string, { rotating?: string[] }> } };
    };
    expect(config.search.routing.categories.general!.rotating).toEqual([]);
    expect(restartCalls).toHaveLength(1);
  });

  it("gateway.search 写类别并能在 list 中看到", async () => {
    const root = makeRoot();
    writeSearchExtension(root, { dir: "demo-search", name: "demo" });

    await enginesRun({
      root,
      reporter,
      rest: ["route", "gateway.search:demo", "--category", "news", "--hot-category", "news_hot"],
    });

    const config = parse(root, "gateway.yaml") as {
      extensions: Record<string, { routing: { category: string; hot_category: string } }>;
    };
    expect(config.extensions["gateway.search:demo"]!.routing).toEqual({
      category: "news",
      hot_category: "news_hot",
    });
    expect(restartCalls).toHaveLength(1);

    const listed = await enginesRun({ root, reporter, rest: ["list"] });
    const engines = (listed.data as { engines: Array<{ id: string; routing: string[] }> }).engines;
    expect(engines.find((engine) => engine.id === "gateway.search:demo")!.routing).toEqual([
      "category:news",
      "category:news_hot",
    ]);
  });

  it("gateway.search --clear 删除 routing 并清理空 extensions.<id>", async () => {
    const root = makeRoot();
    writeSearchExtension(root, { dir: "demo-search", name: "demo" });
    await enginesRun({ root, reporter, rest: ["route", "gateway.search:demo", "--category", "news"] });

    await enginesRun({ root, reporter, rest: ["route", "gateway.search:demo", "--clear"] });

    const config = parse(root, "gateway.yaml") as { extensions?: unknown };
    expect(config.extensions).toEqual({});
    expect(restartCalls).toHaveLength(2);
  });

  it("gateway.search 必须至少给一个类别或 --clear", async () => {
    const root = makeRoot();
    writeSearchExtension(root, { dir: "demo-search", name: "demo" });

    await expect(
      enginesRun({ root, reporter, rest: ["route", "gateway.search:demo"] }),
    ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });
    expect(restartCalls).toHaveLength(0);
  });

  it("gateway.search --clear 不能与类别同时使用", async () => {
    const root = makeRoot();
    writeSearchExtension(root, { dir: "demo-search", name: "demo" });

    await expect(
      enginesRun({
        root,
        reporter,
        rest: ["route", "gateway.search:demo", "--clear", "--category", "news"],
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });
  });

  it("类别名禁止逗号与空值", async () => {
    const root = makeRoot();
    writeSearchExtension(root, { dir: "demo-search", name: "demo" });

    await expect(
      enginesRun({ root, reporter, rest: ["route", "gateway.search:demo", "--category", "a,b"] }),
    ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });
    await expect(
      enginesRun({ root, reporter, rest: ["route", "gateway.search:demo", "--category", "  "] }),
    ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });
  });

  it("gateway.reverse_image 报 ENGINE_NO_ROUTING", async () => {
    const root = makeRoot();

    await expect(
      enginesRun({ root, reporter, rest: ["route", "gateway.reverse_image:baidu", "resident"] }),
    ).rejects.toMatchObject({ code: "ENGINE_NO_ROUTING", exitCode: 4 });
    expect(restartCalls).toHaveLength(0);
  });

  it("未知引擎与裸名歧义", async () => {
    const root = makeRoot();
    writeSearchExtension(root, { dir: "baidu-search", name: "baidu" });

    await expect(
      enginesRun({ root, reporter, rest: ["route", "gateway.search:nope", "--category", "news"] }),
    ).rejects.toMatchObject({ code: "ENGINE_NOT_FOUND", exitCode: 4 });

    await expect(
      enginesRun({ root, reporter, rest: ["route", "baidu", "resident"] }),
    ).rejects.toMatchObject({ code: "ENGINE_AMBIGUOUS", exitCode: 4 });
  });

  it("searxng 旧 route 不再为远端默认引擎做在线确认", async () => {
    const root = makeRoot();

    await expect(
      enginesRun({ root, reporter, rest: ["route", "bing", "resident"] }),
    ).rejects.toMatchObject({ code: "ENGINE_NOT_FOUND", exitCode: 4 });
    expect(restartCalls).toHaveLength(0);
  });

  it("类别路由校验失败不写文件", async () => {
    const root = makeRoot({
      config: gatewayConfig("http://127.0.0.1:1", ["  weibo:", "    enabled: true", "    bogus: 1"]),
    });
    const before = read(root, "gateway.yaml");

    await expect(
      categoriesRun({
        root,
        reporter,
        rest: ["route", "searxng:bilibili", "--category", "general", "rotating"],
      }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID", exitCode: 4 });

    expect(read(root, "gateway.yaml")).toBe(before);
    expect(restartCalls).toHaveLength(0);
  });
});

describe("第三方扩展密钥键（manifest id / engineId）", () => {
  const ENV_KEY = "ASG_TEST_DEMO_COOKIE";

  function writeExtensionSecrets(root: string, lines: string[]): void {
    write(path.join(root, "secrets.yaml"), ["extensions:", ...lines, ""].join("\n"));
  }

  afterEach(() => {
    delete process.env[ENV_KEY];
  });

  it("manifest id 键 + env: 解析非空时满足 secret: 依赖，record 带 pluginId", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "demo-search",
      name: "demo",
      requiresV2: ["secret:cookie"],
    });
    writeExtensionSecrets(root, ["  demo-search:", `    cookie: env:${ENV_KEY}`]);
    process.env[ENV_KEY] = "cookie-value";

    const result = await enginesRun({
      root,
      reporter,
      rest: ["enable", "gateway.search:demo"],
    });

    expect(result.data).toMatchObject({ changed: ["gateway.search:demo"] });
    const record = readLocalEngines(root).find((engine) => engine.id === "gateway.search:demo")!;
    expect(record.pluginId).toBe("demo-search");
  });

  it("manifest id 键的 env: 解析为空时仍报缺少密钥", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "demo-search",
      name: "demo",
      requiresV2: ["secret:cookie"],
    });
    writeExtensionSecrets(root, ["  demo-search:", `    cookie: env:${ENV_KEY}`]);
    process.env[ENV_KEY] = "";

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "gateway.search:demo"] }),
    ).rejects.toMatchObject({ code: "MISSING_SECRET", exitCode: 4 });
    expect(restartCalls).toHaveLength(0);
  });

  it("0.4.0 起旧 engineId 键不再满足 secret: 依赖", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "demo-search",
      name: "demo",
      requiresV2: ["secret:cookie"],
    });
    writeExtensionSecrets(root, [
      `  ${JSON.stringify("gateway.search:demo")}:`,
      "    cookie: legacy-cookie",
    ]);

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "gateway.search:demo"] }),
    ).rejects.toMatchObject({ code: "MISSING_SECRET", exitCode: 4 });
  });

  it("manifest id 键为空时也不回退旧 engineId 键", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "demo-search",
      name: "demo",
      requiresV2: ["secret:cookie"],
    });
    writeExtensionSecrets(root, [
      "  demo-search:",
      `    cookie: env:${ENV_KEY}`,
      `  ${JSON.stringify("gateway.search:demo")}:`,
      "    cookie: legacy-cookie",
    ]);
    process.env[ENV_KEY] = "";

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "gateway.search:demo"] }),
    ).rejects.toMatchObject({ code: "MISSING_SECRET", exitCode: 4 });
  });
});

describe("扩展引擎 V2 元数据", () => {
  it("enabledPathV2 写回 extensions 路径，旧 enabledPath 被忽略", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "weibo",
      name: "weibo",
      legacyEnabledPath: ["search", "weibo", "enabled"],
      enabledPathV2: ["extensions", "weibo", "config", "search", "enabled"],
    });

    await enginesRun({ root, reporter, rest: ["disable", "gateway.search:weibo"] });

    const config = parse(root, "gateway.yaml") as {
      search: { weibo?: unknown };
      extensions: Record<string, { config: { search: { enabled: boolean } } }>;
    };
    expect(config.extensions.weibo!.config.search.enabled).toBe(false);
    expect(config.search.weibo).toBeUndefined();

    const listed = await enginesRun({ root, reporter, rest: ["list"] });
    const engine = (listed.data as { engines: EngineRecord[] }).engines.find(
      (item) => item.id === "gateway.search:weibo",
    )!;
    expect(engine.enabled).toBe(false);
  });

  it("只有旧 enabledPath 而不声明 enabledPathV2 时无法写回开关", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "legacy",
      name: "legacy",
      enabledPathV2: null,
      legacyEnabledPath: ["extensions", "legacy", "config", "enabled"],
    });

    const before = read(root, "gateway.yaml");
    await expect(
      enginesRun({ root, reporter, rest: ["disable", "gateway.search:legacy"] }),
    ).rejects.toMatchObject({ message: expect.stringContaining("enabledPath") });
    expect(read(root, "gateway.yaml")).toBe(before);
    expect(restartCalls).toHaveLength(0);
  });

  it("requires 只认 requiresV2，忽略旧 requires", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "weibo",
      name: "weibo",
      legacyRequires: ["config:search.weibo.enabled"],
      requiresV2: ["config:extensions.weibo.config.ready"],
      legacyEnabledPath: ["search", "weibo", "enabled"],
      enabledPathV2: ["extensions", "weibo", "config", "search", "enabled"],
    });

    let error: unknown;
    try {
      await enginesRun({ root, reporter, rest: ["enable", "gateway.search:weibo"] });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("extensions.weibo.config.ready");
    expect(message).not.toContain("search.weibo.enabled");
    expect(restartCalls).toHaveLength(0);

    // 满足 V2 的 config 依赖后即可启用（旧 requires 仍不满足）。
    write(
      path.join(root, "gateway.yaml"),
      `${read(root, "gateway.yaml")}extensions:\n  weibo:\n    config:\n      ready: true\n`,
    );
    await expect(
      enginesRun({ root, reporter, rest: ["enable", "gateway.search:weibo"] }),
    ).resolves.toMatchObject({ data: { changed: ["gateway.search:weibo"] } });
  });

  it("带点号的 manifest id 按整段读取自有 config: 依赖并写回 enabledPath", async () => {
    const root = makeRoot({
      config:
        gatewayConfig("http://127.0.0.1:1") +
        ["extensions:", "  demo.plugin:", "    config:", "      enabled: true", "      ready: true", ""].join(
          "\n",
        ),
    });
    writeSearchExtension(root, {
      dir: "demo.plugin",
      name: "dotted",
      requiresV2: ["config:extensions.demo.plugin.config.ready"],
    });

    await enginesRun({ root, reporter, rest: ["disable", "gateway.search:dotted"] });
    type DottedConfig = {
      extensions: Record<string, { config: Record<string, unknown> }>;
    };
    let config = parse(root, "gateway.yaml") as DottedConfig;
    expect(config.extensions["demo.plugin"]!.config.enabled).toBe(false);
    expect(config.extensions["demo.plugin"]!.config.ready).toBe(true);
    expect(config.extensions.demo).toBeUndefined();

    await enginesRun({ root, reporter, rest: ["enable", "gateway.search:dotted"] });
    config = parse(root, "gateway.yaml") as DottedConfig;
    expect(config.extensions["demo.plugin"]!.config.enabled).toBe(true);
  });

  it("越界 requiresV2 的插件被加载器隔离，CLI 不会当作内置密钥写回", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "bad-builtin",
      name: "badbuiltin",
      requiresV2: ["secrets.search.deepseek.api_key"],
    });
    writeSearchExtension(root, {
      dir: "bad-searxng",
      name: "badsearxng",
      requiresV2: ["searxng.engines.mojeek.api_key"],
    });

    const listed = await enginesRun({ root, reporter, rest: ["list"] });
    const engines = (listed.data as { engines: EngineRecord[] }).engines;
    expect(engines.find((item) => item.id === "gateway.search:badbuiltin")).toBeUndefined();
    expect(engines.find((item) => item.id === "gateway.search:badsearxng")).toBeUndefined();

    await expect(
      enginesRun({ root, reporter, rest: ["secret", "gateway.search:badbuiltin", "--stdin"] }),
    ).rejects.toMatchObject({ code: "ENGINE_NOT_FOUND", exitCode: 4 });
    expect(restartCalls).toHaveLength(0);
  });

  it("只有旧 requires 时不会触发依赖检查", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "legacy",
      name: "legacy",
      legacyRequires: ["config:search.legacy.ready"],
    });

    await expect(
      enginesRun({ root, reporter, rest: ["enable", "gateway.search:legacy"] }),
    ).resolves.toMatchObject({ data: { changed: ["gateway.search:legacy"] } });
    expect(restartCalls).toEqual([root]);
  });
});

describe("engines secret", () => {
  it("内置单密钥从 stdin 写入，secrets.yaml 权限 0600", async () => {
    const root = makeRoot();
    setStdinReaderForTests(async () => "abc-123\n");

    const result = await enginesRun({
      root,
      reporter,
      rest: ["secret", "saucenao", "--stdin"],
    });

    const secrets = parse(root, "secrets.yaml") as {
      search: { reverse_image: { saucenao: { api_key: string } } };
    };
    expect(secrets.search.reverse_image.saucenao.api_key).toBe("abc-123");
    expect(result.data).toMatchObject({
      secret: "secrets.search.reverse_image.saucenao.api_key",
      changed: ["secrets.search.reverse_image.saucenao.api_key"],
    });
    expect(fs.statSync(path.join(root, "secrets.yaml")).mode & 0o777).toBe(0o600);
    expect(restartCalls).toEqual([root]);
  });

  it("searxng 密钥写入 settings.yml，--clear 清空但保留字段", async () => {
    const root = makeRoot();
    writeSettings(root, ["  - name: mojeek", '    api_key: ""', "    shortcut: mojeek"]);
    setStdinReaderForTests(async () => "free-key\n");

    const result = await enginesRun({
      root,
      reporter,
      rest: ["secret", "searxng:mojeek", "--stdin"],
    });

    type SettingsDoc = {
      engines: Array<{ name: string; api_key?: string; shortcut?: string }>;
    };
    let doc = parse(root, SETTINGS_PATH) as SettingsDoc;
    let entry = doc.engines.find((engine) => engine.name === "mojeek")!;
    expect(entry.api_key).toBe("free-key");
    expect(entry.shortcut).toBe("mojeek");
    expect(result.data).toMatchObject({
      secret: "searxng.engines.mojeek.api_key",
      changed: ["searxng.engines.mojeek.api_key"],
    });
    expect(readLocalEngines(root).find((engine) => engine.id === "searxng:mojeek")!.available).toBe(
      true,
    );

    await enginesRun({ root, reporter, rest: ["secret", "searxng:mojeek", "--clear"] });
    doc = parse(root, SETTINGS_PATH) as SettingsDoc;
    entry = doc.engines.find((engine) => engine.name === "mojeek")!;
    expect(entry.api_key).toBe("");
    expect(readLocalEngines(root).find((engine) => engine.id === "searxng:mojeek")!.available).toBe(
      false,
    );
    expect(restartCalls).toHaveLength(2);
  });

  it("多个依赖必须给 --name，短名与完整路径都可选", async () => {
    const root = makeRoot();
    setStdinReaderForTests(async () => "cookie-value\n");
    writeSearchExtension(root, {
      dir: "multi-search",
      name: "multi",
      requiresV2: ["secret:cookie", "secret:token"],
    });

    await expect(
      enginesRun({ root, reporter, rest: ["secret", "gateway.search:multi", "--stdin"] }),
    ).rejects.toMatchObject({ code: "ENGINE_SECRET_AMBIGUOUS", exitCode: 4 });

    await enginesRun({
      root,
      reporter,
      rest: ["secret", "gateway.search:multi", "--name", "cookie", "--stdin"],
    });

    const secrets = parse(root, "secrets.yaml") as {
      extensions: Record<string, Record<string, string>>;
    };
    expect(secrets.extensions["multi-search"]).toEqual({ cookie: "cookie-value" });
  });

  it("未知 --name 报 MISSING_SECRET", async () => {
    const root = makeRoot();
    writeSearchExtension(root, {
      dir: "demo-search",
      name: "demo",
      requiresV2: ["secret:cookie"],
    });

    await expect(
      enginesRun({
        root,
        reporter,
        rest: ["secret", "gateway.search:demo", "--name", "nope", "--stdin"],
      }),
    ).rejects.toMatchObject({ code: "MISSING_SECRET", exitCode: 4 });
  });

  it("无密钥依赖且未给 --name 报 ENGINE_NO_SECRET", async () => {
    const root = makeRoot();

    await expect(
      enginesRun({ root, reporter, rest: ["secret", "tracemoe", "--stdin"] }),
    ).rejects.toMatchObject({ code: "ENGINE_NO_SECRET", exitCode: 4 });
  });

  it("扩展 secret:name 省略 --name 时自动选择，并可 --clear", async () => {
    const root = makeRoot();
    setStdinReaderForTests(async () => "cookie-value\n");
    writeSearchExtension(root, {
      dir: "demo-search",
      name: "demo",
      requiresV2: ["secret:cookie"],
    });

    await enginesRun({ root, reporter, rest: ["secret", "gateway.search:demo", "--stdin"] });

    let secrets = parse(root, "secrets.yaml") as {
      extensions: Record<string, Record<string, string>>;
    };
    expect(secrets.extensions["demo-search"]).toEqual({ cookie: "cookie-value" });

    await enginesRun({
      root,
      reporter,
      rest: ["secret", "gateway.search:demo", "--name", "secret:cookie", "--clear"],
    });

    secrets = parse(root, "secrets.yaml") as {
      extensions: Record<string, Record<string, string>>;
    };
    expect(secrets.extensions).toEqual({});
    expect(restartCalls).toHaveLength(2);
  });

  it("--stdin 与 --clear 冲突、都缺失、位置值都报 usage", async () => {
    const root = makeRoot();

    await expect(
      enginesRun({ root, reporter, rest: ["secret", "saucenao", "--stdin", "--clear"] }),
    ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });

    await expect(
      enginesRun({ root, reporter, rest: ["secret", "saucenao"] }),
    ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });

    await expect(
      enginesRun({ root, reporter, rest: ["secret", "saucenao", "plaintext-value", "--stdin"] }),
    ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });
    expect(restartCalls).toHaveLength(0);
  });

  it("stdin 空值报错且提示 --clear", async () => {
    const root = makeRoot();
    setStdinReaderForTests(async () => "\n");

    await expect(
      enginesRun({ root, reporter, rest: ["secret", "saucenao", "--stdin"] }),
    ).rejects.toMatchObject({
      code: "UNEXPECTED",
      exitCode: 2,
      message: expect.stringContaining("--clear"),
    });
    expect(fs.existsSync(path.join(root, "secrets.yaml"))).toBe(false);
  });

  it("校验失败时不写 secrets.yaml、不重启", async () => {
    const root = makeRoot({
      config: gatewayConfig("http://127.0.0.1:1", ["  weibo:", "    bogus: 1"]),
    });
    setStdinReaderForTests(async () => "abc\n");

    await expect(
      enginesRun({ root, reporter, rest: ["secret", "saucenao", "--stdin"] }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID", exitCode: 4 });

    expect(fs.existsSync(path.join(root, "secrets.yaml"))).toBe(false);
    expect(restartCalls).toHaveLength(0);
  });

  it("secret: 依赖满足后 list 的 available 变 true", async () => {
    const root = makeRoot();
    setStdinReaderForTests(async () => "cookie-value\n");
    writeSearchExtension(root, {
      dir: "demo-search",
      name: "demo",
      requiresV2: ["secret:cookie"],
    });

    const before = await enginesRun({ root, reporter, rest: ["list"] });
    const beforeEngine = (
      before.data as { engines: Array<{ id: string; available: boolean }> }
    ).engines.find((engine) => engine.id === "gateway.search:demo")!;
    expect(beforeEngine.available).toBe(false);

    await enginesRun({ root, reporter, rest: ["secret", "gateway.search:demo", "--stdin"] });

    const after = await enginesRun({ root, reporter, rest: ["list"] });
    const afterEngine = (
      after.data as { engines: Array<{ id: string; available: boolean }> }
    ).engines.find((engine) => engine.id === "gateway.search:demo")!;
    expect(afterEngine.available).toBe(true);
  });
});

describe("已退出的 SearXNG 商业源", () => {
  it("禁止 enable，保留 disable", async () => {
    const root = makeRoot();
    writeSettings(root, [
      "  - name: exaapi",
      "    disabled: true",
      "  - name: youcom",
      "    disabled: false",
    ]);

    for (const id of ["searxng:exaapi", "searxng:youcom"]) {
      await expect(
        enginesRun({ root, reporter, rest: ["enable", id] }),
      ).rejects.toMatchObject({ code: "CONFIG_INVALID", exitCode: 4 });
    }
    expect(restartCalls).toHaveLength(0);

    const disabled = await enginesRun({
      root,
      reporter,
      rest: ["disable", "searxng:youcom"],
    });
    expect(disabled.data).toMatchObject({ changed: ["searxng:youcom"], restarted: true });
    const doc = parse(root, SETTINGS_PATH) as {
      engines: Array<{ name: string; disabled: boolean }>;
    };
    expect(doc.engines.find((engine) => engine.name === "youcom")!.disabled).toBe(true);
    expect(doc.engines.find((engine) => engine.name === "exaapi")!.disabled).toBe(true);
    expect(restartCalls).toHaveLength(1);
  });

  it("禁止设置密钥，保留 --clear 清理", async () => {
    const root = makeRoot();
    writeSettings(root, ["  - name: exaapi", '    api_key: "old-key"']);
    setStdinReaderForTests(async () => "new-key\n");

    await expect(
      enginesRun({ root, reporter, rest: ["secret", "searxng:exaapi", "--stdin"] }),
    ).rejects.toMatchObject({ code: "CONFIG_INVALID", exitCode: 4 });
    let doc = parse(root, SETTINGS_PATH) as {
      engines: Array<{ name: string; api_key?: string }>;
    };
    expect(doc.engines.find((engine) => engine.name === "exaapi")!.api_key).toBe("old-key");
    expect(restartCalls).toHaveLength(0);

    await enginesRun({ root, reporter, rest: ["secret", "searxng:exaapi", "--clear"] });
    doc = parse(root, SETTINGS_PATH) as {
      engines: Array<{ name: string; api_key?: string }>;
    };
    expect(doc.engines.find((engine) => engine.name === "exaapi")!.api_key).toBe("");
    expect(restartCalls).toHaveLength(1);
  });
});

describe("gateway.upstream（DeepSeek 通用上游）", () => {
  const DEEPSEEK_ID = "gateway.upstream:deepseek";

  function deepseekRecord(root: string): EngineRecord {
    return readLocalEngines(root).find((engine) => engine.id === DEEPSEEK_ID)!;
  }

  it("asg engines list 包含 deepseek，routing / requires 正确且默认关闭", async () => {
    const root = makeRoot();
    const listed = await enginesRun({ root, reporter, rest: ["list"] });
    const engines = (listed.data as { engines: EngineRecord[] }).engines;
    const record = engines.find((engine) => engine.id === DEEPSEEK_ID)!;

    expect(record).toMatchObject({
      group: "gateway.upstream",
      name: "deepseek",
      kind: "gateway",
      enabled: false,
      available: false,
      routing: ["general"],
    });
    expect(record.requires).toEqual(["secrets.search.deepseek.api_key"]);
    expect(record.source).toBeUndefined();
  });

  it("有密钥时 available=true，enabled 仍为 false（默认）", () => {
    const root = makeRoot();
    writeDeepseekSecret(root, "sk-test");

    expect(deepseekRecord(root)).toMatchObject({ available: true, enabled: false });
  });

  it("env: 形式的密钥按解析后的值判断 available", () => {
    const envKey = "ASG_TEST_DEEPSEEK_API_KEY";
    const root = makeRoot();
    writeDeepseekSecret(root, `env:${envKey}`);

    delete process.env[envKey];
    try {
      expect(deepseekRecord(root).available).toBe(false);

      process.env[envKey] = "sk-env";
      expect(deepseekRecord(root).available).toBe(true);
    } finally {
      delete process.env[envKey];
    }
  });

  it("enable / disable 写入 search.deepseek.enabled", async () => {
    const root = makeRoot();
    writeDeepseekSecret(root, "sk-test");

    const enabled = await enginesRun({
      root,
      reporter,
      rest: ["enable", DEEPSEEK_ID],
    });
    expect(enabled.data).toMatchObject({ changed: [DEEPSEEK_ID], restarted: true });

    let config = parse(root, "gateway.yaml") as {
      search: { deepseek?: { enabled?: boolean } };
    };
    expect(config.search.deepseek?.enabled).toBe(true);
    expect(deepseekRecord(root).enabled).toBe(true);

    await enginesRun({ root, reporter, rest: ["disable", DEEPSEEK_ID] });

    config = parse(root, "gateway.yaml") as {
      search: { deepseek?: { enabled?: boolean } };
    };
    expect(config.search.deepseek?.enabled).toBe(false);
    expect(deepseekRecord(root).enabled).toBe(false);
    expect(restartCalls).toHaveLength(2);
  });

  it("无密钥时 enable 报 MISSING_SECRET，且不写文件、不重启", async () => {
    const root = makeRoot();
    const configBefore = read(root, "gateway.yaml");

    await expect(
      enginesRun({ root, reporter, rest: ["enable", DEEPSEEK_ID] }),
    ).rejects.toMatchObject({ code: "MISSING_SECRET", exitCode: 4 });

    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(restartCalls).toHaveLength(0);
  });

  it("仅环境变量提供密钥时 enable 通过依赖检查", async () => {
    const root = makeRoot();
    process.env.DEEPSEEK_API_KEY = "sk-env-only";
    try {
      await enginesRun({ root, reporter, rest: ["enable", DEEPSEEK_ID] });
      const config = parse(root, "gateway.yaml") as {
        search: { deepseek?: { enabled?: boolean } };
      };
      expect(config.search.deepseek?.enabled).toBe(true);
    } finally {
      delete process.env.DEEPSEEK_API_KEY;
    }
  });

  it("secret --stdin 写入 secrets.search.deepseek.api_key，随后 available=true", async () => {
    const root = makeRoot();
    setStdinReaderForTests(async () => "sk-stdin\n");

    const result = await enginesRun({
      root,
      reporter,
      rest: ["secret", DEEPSEEK_ID, "--stdin"],
    });

    const secrets = parse(root, "secrets.yaml") as {
      search: { deepseek: { api_key: string } };
    };
    expect(secrets.search.deepseek.api_key).toBe("sk-stdin");
    expect(result.data).toMatchObject({
      secret: "secrets.search.deepseek.api_key",
      changed: ["secrets.search.deepseek.api_key"],
    });
    expect(deepseekRecord(root).available).toBe(true);
    expect(restartCalls).toEqual([root]);
  });

  it("route 缺少或多余角色时按用法报错", async () => {
    const root = makeRoot();
    const configBefore = read(root, "gateway.yaml");

    for (const [rest, message] of [
      [["route", DEEPSEEK_ID, "--category", "general"], "用法: asg engines route"],
      [["route", DEEPSEEK_ID, "--category", "general", "resident", "extra"], "用法: asg engines route"],
      [["route", DEEPSEEK_ID, "--category", "general", "--clear", "resident"], "--clear 不能与角色同时使用"],
      [["route", DEEPSEEK_ID, "resident"], "用法: asg engines route"],
    ] as const) {
      await expect(enginesRun({ root, reporter, rest: [...rest] })).rejects.toMatchObject({
        code: "UNEXPECTED",
        exitCode: 2,
        message: expect.stringContaining(message),
      });
    }

    expect(read(root, "gateway.yaml")).toBe(configBefore);
    expect(restartCalls).toHaveLength(0);
  });
});
