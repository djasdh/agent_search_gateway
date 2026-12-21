// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { assertNoLegacyConfig, prepareConfig, readGatewayPort } from "../../scripts/install/config.mjs";
// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { launchFile, readLaunchJson, writeLaunchJson } from "../../scripts/install/launch.mjs";
// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { parseArgs, platformTag, refreshLaunchWithGateway } from "../../scripts/install/cli.mjs";
// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { supportsBuiltinSqlite } from "../../scripts/install/node-sqlite.mjs";
// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { buildSettings, installSearxng, removeLegacyCommercialFiles } from "../../scripts/install/deps/searxng.mjs";
// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { buildHeaders, formatDownloadFailure, proxyEnvName, sha256File, verifySha256 } from "../../scripts/install/http.mjs";
// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { disableBundledReadline, findXvfb, isReadlineConflict, prependPath, summarizeSmokeFailure, xvfbCandidateDirs } from "../../scripts/install/flaresolverr.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseLaunchConfig } from "../../src/cli/runtime/launch.js";
import { loadSettings } from "../../src/settings/index.js";

const ROOT = process.cwd();
const dirs: string[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "install-test-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("安装器参数与平台", () => {
  it("映射五个发布平台", () => {
    expect(platformTag("linux", "x64")).toBe("linux-x64");
    expect(platformTag("linux", "arm64")).toBe("linux-arm64");
    expect(platformTag("darwin", "x64")).toBe("darwin-x64");
    expect(platformTag("darwin", "arm64")).toBe("darwin-arm64");
    expect(platformTag("win32", "x64")).toBe("win32-x64");
  });

  it("探测内置 node:sqlite 可创建并关闭内存库", () => {
    let closed = false;
    class DatabaseSync {
      constructor(memory: string) {
        expect(memory).toBe(":memory:");
      }
      close() {
        closed = true;
      }
    }
    expect(
      supportsBuiltinSqlite({
        getBuiltinModule: () => ({ DatabaseSync }),
      } as never),
    ).toBe(true);
    expect(closed).toBe(true);
    expect(
      supportsBuiltinSqlite({ getBuiltinModule: () => undefined } as never),
    ).toBe(false);
    expect(
      supportsBuiltinSqlite({
        getBuiltinModule: () => {
          throw new Error("missing");
        },
      } as never),
    ).toBe(false);
  });

  it("解析常用参数", () => {
    const opts = parseArgs([
      "--install-root", "/tmp/asg",
      "--port", "3100",
      "--no-browser",
      "--deps-only",
    ]);
    expect(opts.installRoot).toBe("/tmp/asg");
    expect(opts.port).toBe(3100);
    expect(opts.noBrowser).toBe(true);
    expect(opts.depsOnly).toBe(true);
  });

  it("拒绝未知参数", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/未知参数/);
  });

  it("--searxng-mode 只接受 auto | native | external", () => {
    for (const mode of ["auto", "native", "external"]) {
      expect(parseArgs(["--searxng-mode", mode]).searxngMode).toBe(mode);
    }
    expect(() => parseArgs(["--searxng-mode", "docker"])).toThrow(/auto \| native \| external/);
  });
});

describe("searxng 安装资源", () => {
  const pins = {
    searxng: {
      commit: "abc",
      archive: "https://example.com/searxng.zip",
      sha256: "0".repeat(64),
    },
  };

  const COMMERCIAL_ENGINES = ["exaapi", "tavily", "firecrawl", "zhihu", "zhihu web", "youcom"];

  function engineNames(doc: any): string[] {
    return (doc.engines || []).map((engine: any) => String(engine.name));
  }

  it("仅保留免费扩展资源，清除商业适配器、quota 插件与密钥种子", () => {
    const extDir = join(ROOT, "searxng-ext");
    const templatePath = join(extDir, "settings.template.yml");
    const examplePath = join(extDir, "settings.example.yml");
    expect(
      readdirSync(join(extDir, "searx/engines"))
        .filter((name) => name.endsWith(".py"))
        .sort(),
    ).toEqual(["cnki.py"]);
    expect(existsSync(join(extDir, "LICENSE"))).toBe(true);
    expect(existsSync(join(extDir, "searx/plugins"))).toBe(false);
    expect(existsSync(join(extDir, "quota.config.json"))).toBe(false);
    expect(existsSync(join(ROOT, "searxng-tavily"))).toBe(false);

    const templateText = readFileSync(templatePath, "utf8");
    const template = parse(templateText);
    expect(template.use_default_settings.engines.remove).toContain("exaapi");
    expect(engineNames(template)).toEqual(expect.arrayContaining(["cnki", "tineye"]));
    for (const name of COMMERCIAL_ENGINES) {
      expect(engineNames(template)).not.toContain(name);
    }
    expect(JSON.stringify(template.plugins || {})).not.toMatch(/quota/i);
    expect(JSON.stringify(template)).not.toMatch(
      /EXA_API_KEY|TAVILY_API_KEY|ZHIHU_ACCESS_SECRET|FIRECRAWL_API_KEY/,
    );

    const example = parse(readFileSync(examplePath, "utf8"));
    expect(example.use_default_settings.engines.remove).toContain("exaapi");
    expect(engineNames(example).sort()).toEqual(["cnki", "tineye"]);
    expect(JSON.stringify(example)).not.toMatch(/quota|TAVILY_API_KEY|EXA_API_KEY|ZHIHU_ACCESS_SECRET/i);

    const source = readFileSync(join(ROOT, "scripts/install/deps/searxng.mjs"), "utf8");
    expect(source).toContain("'searxng-ext', 'settings.template.yml'");
    expect(source).not.toContain("'searxng-ext', 'quota.config.json'");
    expect(source).not.toMatch(/seedQuotaConfig|substituteEnv/);
    expect(source).not.toMatch(/installDocker|dockerCompose|dockerUsable/);
    expect(source).not.toMatch(/EXA_API_KEY|TAVILY_API_KEY|ZHIHU_ACCESS_SECRET|FIRECRAWL_API_KEY/);

    const installSh = readFileSync(join(extDir, "install.sh"), "utf8");
    expect(installSh).not.toMatch(/quota|tavily|zhihu|firecrawl|youcom|exaapi/i);
    expect(spawnSync("bash", ["-n", join(extDir, "install.sh")]).status).toBe(0);

    const workflow = ["release.yml", "platform.yml"]
      .map((name) => readFileSync(join(ROOT, ".github/workflows", name), "utf8"))
      .join("\n");
    expect(workflow).toContain("searxng-ext/settings.template.yml");
    expect(workflow).toContain("searxng-ext/searx/engines/cnki.py");
    expect(workflow).toContain("searxng-ext/LICENSE");
    expect(workflow).not.toMatch(/quota|searxng-ext\/searx\/plugins/);
    expect(workflow).not.toMatch(/tavily\.py|firecrawl\.py|zhihu\.py|youcom\.py/);

    const licenses = readFileSync(join(ROOT, "THIRD_PARTY_LICENSES.md"), "utf8");
    expect(licenses).toMatch(/searxng-ext.*AGPL-3\.0-or-later/);
    expect(licenses).toContain("cnki");
    expect(licenses).not.toMatch(/quota|firecrawl \/ tavily \/ youcom \/ zhihu/i);
  });

  it("buildSettings 渲染模板并移除上游 exaapi，不注入商业密钥", async () => {
    const templateText = readFileSync(join(ROOT, "searxng-ext/settings.template.yml"), "utf8");
    const envBackup = {
      EXA_API_KEY: process.env.EXA_API_KEY,
      TAVILY_API_KEY: process.env.TAVILY_API_KEY,
      ZHIHU_ACCESS_SECRET: process.env.ZHIHU_ACCESS_SECRET,
    };
    process.env.EXA_API_KEY = "exa-secret-should-not-leak";
    process.env.TAVILY_API_KEY = "tavily-secret-should-not-leak";
    process.env.ZHIHU_ACCESS_SECRET = "zhihu-secret-should-not-leak";
    try {
      const text = await buildSettings({
        root: ROOT,
        templateText,
        port: 18888,
        bindAddress: "127.0.0.1",
        secretKey: "s3cret",
        logger: () => {},
      });
      const doc = parse(text);
      expect(doc.server.port).toBe(18888);
      expect(doc.server.secret_key).toBe("s3cret");
      expect(doc.use_default_settings.engines.remove).toContain("exaapi");
      expect(engineNames(doc)).toEqual(expect.arrayContaining(["cnki", "tineye"]));
      for (const name of COMMERCIAL_ENGINES) {
        expect(engineNames(doc)).not.toContain(name);
      }
      expect(JSON.stringify(doc.plugins || {})).not.toMatch(/quota/i);
      expect(text).not.toContain("should-not-leak");
      expect(text).not.toContain("${");
    } finally {
      for (const [key, value] of Object.entries(envBackup)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("buildSettings 清理旧模板中的商业引擎、quota 插件与占位符", async () => {
    const legacyTemplate = [
      "use_default_settings: true",
      "plugins:",
      "  searx.plugins.calculator.SXNGPlugin:",
      "    active: true",
      "  searx.plugins.quota.QuotaPlugin:",
      "    active: true",
      "engines:",
      "  - name: exaapi",
      "    engine: exaapi",
      '    api_key: "${EXA_API_KEY}"',
      "  - name: tavily",
      "    engine: tavily",
      '    api_key: "${TAVILY_API_KEY}"',
      "  - name: firecrawl",
      "    engine: firecrawl",
      "  - name: zhihu",
      "    engine: zhihu",
      "  - name: zhihu web",
      "    engine: zhihu",
      "  - name: youcom",
      "    engine: youcom",
      "  - name: cnki",
      "    engine: cnki",
      "  - name: tineye",
      "    engine: tineye",
    ].join("\n");
    const text = await buildSettings({
      root: ROOT,
      templateText: legacyTemplate,
      port: 8888,
      bindAddress: "127.0.0.1",
      secretKey: "abc",
      logger: () => {},
    });
    const doc = parse(text);
    expect(doc.use_default_settings.engines.remove).toContain("exaapi");
    expect(engineNames(doc).sort()).toEqual(["cnki", "tineye"]);
    expect(Object.keys(doc.plugins)).toEqual(["searx.plugins.calculator.SXNGPlugin"]);
    expect(text).not.toMatch(/tavily|firecrawl|zhihu|youcom|EXA_API_KEY|TAVILY_API_KEY/i);
    expect(text).not.toContain("${");
  });

  it("旧版托管的商业扩展文件会被清理，用户定制引擎保留", async () => {
    const root = tmp();
    const sourceDir = join(root, "src");
    const enginesDir = join(sourceDir, "searx", "engines");
    const pluginsDir = join(sourceDir, "searx", "plugins");
    mkdirSync(enginesDir, { recursive: true });
    mkdirSync(pluginsDir, { recursive: true });
    for (const name of ["firecrawl.py", "tavily.py", "youcom.py", "zhihu.py"]) {
      writeFileSync(join(enginesDir, name), "# retired managed adapter\n");
    }
    writeFileSync(join(pluginsDir, "quota.py"), "# retired quota plugin\n");
    writeFileSync(join(enginesDir, "cnki.py"), "# free engine\n");
    writeFileSync(join(enginesDir, "my_custom.py"), "# user customized engine\n");
    writeFileSync(join(pluginsDir, "my_plugin.py"), "# user customized plugin\n");

    const removed = await removeLegacyCommercialFiles(sourceDir, () => {});
    expect(removed).toHaveLength(5);
    for (const name of ["firecrawl.py", "tavily.py", "youcom.py", "zhihu.py"]) {
      expect(existsSync(join(enginesDir, name))).toBe(false);
    }
    expect(existsSync(join(pluginsDir, "quota.py"))).toBe(false);
    expect(existsSync(join(enginesDir, "cnki.py"))).toBe(true);
    expect(existsSync(join(enginesDir, "my_custom.py"))).toBe(true);
    expect(existsSync(join(pluginsDir, "my_plugin.py"))).toBe(true);

    await expect(removeLegacyCommercialFiles(sourceDir, () => {})).resolves.toEqual([]);
  });

  it("拒绝 docker 安装模式", async () => {
    await expect(
      installSearxng({
        root: tmp(),
        platform: "linux",
        pins,
        options: { mode: "docker" },
        logger: () => {},
      }),
    ).rejects.toThrow(/auto \| native \| external/);
  });
});

describe("配置生成", () => {
  it("本地托管安装模板使用 id searxng，不写旧顶层 searxng 与 searxng_role", () => {
    const template = parse(readFileSync(join(ROOT, "gateway.yaml.example"), "utf8")) as {
      searxng?: unknown;
      search?: {
        sources?: Record<string, { type?: string; url?: string }>;
        routing?: { searxng_role?: unknown };
      };
    };
    expect("searxng" in template).toBe(false);
    expect(template.search?.routing?.searxng_role).toBeUndefined();
    expect(template.search?.sources?.searxng).toMatchObject({
      type: "searxng",
      url: expect.stringMatching(/^http:\/\//),
    });
  });

  it("模板示例本身可作为新配置加载（无旧顶层 searxng/searxng_role）", () => {
    const templateDir = tmp();
    copyFileSync(join(ROOT, "gateway.yaml.example"), join(templateDir, "gateway.yaml"));
    copyFileSync(join(ROOT, "secrets.yaml.example"), join(templateDir, "secrets.yaml"));
    const config = parse(readFileSync(join(templateDir, "gateway.yaml"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(config.searxng).toBeUndefined();
    expect((config.search as { sources?: Record<string, unknown> }).sources?.searxng).toBeTruthy();
    const loaded = loadSettings({
      configPath: join(templateDir, "gateway.yaml"),
      secretsPath: join(templateDir, "secrets.yaml"),
      env: {},
    });
    expect(loaded.settings.search.sources.searxng).toMatchObject({ type: "searxng" });
  });

  it("写入端口、依赖 URL、随机 token，并保留已有 token（显式 search.sources）", async () => {
    const currentDir = tmp();
    copyFileSync(join(ROOT, "gateway.yaml.example"), join(currentDir, "gateway.yaml.example"));
    copyFileSync(join(ROOT, "secrets.yaml.example"), join(currentDir, "secrets.yaml.example"));

    const installRoot = tmp();
    const first = await prepareConfig({
      installRoot,
      currentDir,
      port: 3100,
      searxngUrl: "http://127.0.0.1:18888",
      flaresolverrUrl: "http://127.0.0.1:18192",
      flaresolverrEnabled: false,
    });

    const config = parse(readFileSync(first.configPath, "utf8")) as {
      gateway: { port: number };
      searxng?: unknown;
      search?: { sources?: Record<string, Record<string, unknown>> };
      flaresolverr: { url: string; enabled: boolean };
    };
    expect(config.gateway.port).toBe(3100);
    expect(config.searxng).toBeUndefined();
    expect(config.search?.sources?.searxng).toMatchObject({
      type: "searxng",
      url: "http://127.0.0.1:18888",
    });
    expect(config.flaresolverr.url).toBe("http://127.0.0.1:18192");
    expect(config.flaresolverr.enabled).toBe(false);

    const secrets = parse(readFileSync(first.secretsPath, "utf8"));
    expect(secrets.gateway.token).toMatch(/^[0-9a-f]{48}$/);
    expect(statSync(first.secretsPath).mode & 0o777).toBe(0o600);

    const second = await prepareConfig({
      installRoot,
      currentDir,
      port: 3000,
      searxngUrl: "http://127.0.0.1:8888",
      flaresolverrUrl: "http://127.0.0.1:8192",
      flaresolverrEnabled: true,
    });
    expect(second.token).toBe(first.token);

    // 升级/重装不再覆盖首次安装写入的值。
    const configAfter = parse(readFileSync(second.configPath, "utf8")) as {
      gateway: { port: number };
      search?: { sources?: Record<string, Record<string, unknown>> };
      flaresolverr: { url: string; enabled: boolean };
    };
    expect(configAfter.gateway.port).toBe(3100);
    expect(configAfter.search?.sources?.searxng).toMatchObject({
      type: "searxng",
      url: "http://127.0.0.1:18888",
    });
    expect(configAfter.flaresolverr.url).toBe("http://127.0.0.1:18192");
    expect(configAfter.flaresolverr.enabled).toBe(false);
  });

  it("已有 gateway.yaml 时保留自定义值，只补缺失键", async () => {
    const currentDir = tmp();
    copyFileSync(join(ROOT, "gateway.yaml.example"), join(currentDir, "gateway.yaml.example"));
    copyFileSync(join(ROOT, "secrets.yaml.example"), join(currentDir, "secrets.yaml.example"));

    const installRoot = tmp();
    writeFileSync(
      join(installRoot, "gateway.yaml"),
      [
        "gateway:",
        "  port: 4321",
        "search:",
        "  sources:",
        "    searxng:",
        "      type: searxng",
        "      url: http://127.0.0.1:19999",
        "      timeout_ms: 5000",
        "flaresolverr:",
        "  enabled: false",
        "",
      ].join("\n"),
    );

    const result = await prepareConfig({
      installRoot,
      currentDir,
      port: 3100,
      searxngUrl: "http://127.0.0.1:18888",
      flaresolverrUrl: "http://127.0.0.1:18192",
      flaresolverrEnabled: true,
    });

    const config = parse(readFileSync(result.configPath, "utf8")) as {
      gateway: { port: number };
      searxng?: unknown;
      search?: { sources?: Record<string, Record<string, unknown>> };
      flaresolverr: { url: string; enabled: boolean };
    };
    expect(config.gateway.port).toBe(4321);
    expect(config.searxng).toBeUndefined();
    expect(config.search?.sources?.searxng).toMatchObject({
      type: "searxng",
      url: "http://127.0.0.1:19999",
    });
    expect(config.flaresolverr.enabled).toBe(false);
    // 缺失的键用 CLI 参数补齐。
    expect(config.flaresolverr.url).toBe("http://127.0.0.1:18192");
  });

  it("已有仅 MCP 源的配置重装时不静默注入 searxng", async () => {
    const currentDir = tmp();
    copyFileSync(join(ROOT, "gateway.yaml.example"), join(currentDir, "gateway.yaml.example"));
    copyFileSync(join(ROOT, "secrets.yaml.example"), join(currentDir, "secrets.yaml.example"));

    const installRoot = tmp();
    writeFileSync(
      join(installRoot, "gateway.yaml"),
      [
        "gateway:",
        "  port: 4321",
        "search:",
        "  sources:",
        "    vendor:",
        "      type: mcp",
        "      transport:",
        "        type: http",
        "        url: https://mcp.example.com/rpc",
        "      tool: lookup",
        "      categories: [general]",
        "      input:",
        "        query: q",
        "        limit: count",
        "      output:",
        "        items: hits",
        "        ref: url",
        "        text: summary",
        "        score: weight",
        "        billing: billing",
        "flaresolverr:",
        "  enabled: false",
        "",
      ].join("\n"),
    );

    const result = await prepareConfig({
      installRoot,
      currentDir,
      port: 3100,
      searxngUrl: "http://127.0.0.1:18888",
      flaresolverrUrl: "http://127.0.0.1:18192",
      flaresolverrEnabled: true,
    });

    const config = parse(readFileSync(result.configPath, "utf8")) as {
      searxng?: unknown;
      search?: { sources?: Record<string, Record<string, unknown>> };
    };
    expect(config.searxng).toBeUndefined();
    expect(Object.keys(config.search?.sources ?? {})).toEqual(["vendor"]);
    expect(config.search?.sources?.searxng).toBeUndefined();
    expect(config.search?.sources?.vendor).toMatchObject({
      type: "mcp",
      tool: "lookup",
    });

    const loaded = loadSettings({
      configPath: result.configPath,
      secretsPath: result.secretsPath,
      env: {},
    });
    expect(Object.keys(loaded.settings.search.sources)).toEqual(["vendor"]);
  });

  it("显式 search.sources: {} 重装时保持为空，不注入 searxng", async () => {
    const currentDir = tmp();
    copyFileSync(join(ROOT, "gateway.yaml.example"), join(currentDir, "gateway.yaml.example"));
    copyFileSync(join(ROOT, "secrets.yaml.example"), join(currentDir, "secrets.yaml.example"));

    const installRoot = tmp();
    writeFileSync(
      join(installRoot, "gateway.yaml"),
      ["gateway:", "  port: 4321", "search:", "  sources: {}", ""].join("\n"),
    );

    const result = await prepareConfig({
      installRoot,
      currentDir,
      port: 3100,
      searxngUrl: "http://127.0.0.1:18888",
      flaresolverrUrl: "http://127.0.0.1:18192",
      flaresolverrEnabled: true,
    });

    const config = parse(readFileSync(result.configPath, "utf8")) as {
      searxng?: unknown;
      search?: { sources?: Record<string, unknown> };
    };
    expect(config.searxng).toBeUndefined();
    expect(config.search?.sources).toEqual({});

    const loaded = loadSettings({
      configPath: result.configPath,
      secretsPath: result.secretsPath,
      env: {},
    });
    expect(loaded.settings.search.sources).toEqual({});
  });

  it("读取 gateway.port：合法值生效，非法/缺失回退", async () => {
    const root = tmp();
    const fallback = 3456;

    await expect(readGatewayPort(root, fallback)).resolves.toBe(fallback);

    writeFileSync(join(root, "gateway.yaml"), "gateway:\n  port: 4321\n");
    await expect(readGatewayPort(root, fallback)).resolves.toBe(4321);

    writeFileSync(join(root, "gateway.yaml"), 'gateway:\n  port: "4321"\n');
    await expect(readGatewayPort(root, fallback)).resolves.toBe(4321);

    writeFileSync(join(root, "gateway.yaml"), "gateway:\n  port: abc\n");
    await expect(readGatewayPort(root, fallback)).resolves.toBe(fallback);

    writeFileSync(join(root, "gateway.yaml"), "gateway:\n  port: 70000\n");
    await expect(readGatewayPort(root, fallback)).resolves.toBe(fallback);

    writeFileSync(join(root, "gateway.yaml"), "gateway:\n  host: 127.0.0.1\n");
    await expect(readGatewayPort(root, fallback)).resolves.toBe(fallback);
  });
});

describe("旧平台配置守卫", () => {
  it("gateway.yaml 顶层 bilibili 段报错", async () => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), "bilibili:\n  enabled: true\n");

    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/gateway\.yaml.*bilibili/);
    await expect(assertNoLegacyConfig(root)).rejects.toThrow(
      /extensions\.bilibili\.config/,
    );
    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/旧版平台配置段/);
  });

  it("gateway.yaml 顶层 weibo 段报错", async () => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), "weibo:\n  enabled: true\n");

    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/extensions\.weibo\.config/);
  });

  it("gateway.yaml 的 search.weibo 段报错", async () => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), "search:\n  weibo:\n    enabled: true\n");

    await expect(assertNoLegacyConfig(root)).rejects.toThrow(
      /gateway\.yaml.*search\.weibo/,
    );
    await expect(assertNoLegacyConfig(root)).rejects.toThrow(
      /extensions\.weibo\.config\.search/,
    );
  });

  it("secrets.yaml 顶层 bilibili 段报错", async () => {
    const root = tmp();
    writeFileSync(join(root, "secrets.yaml"), "bilibili:\n  http:\n    token: old\n");

    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/secrets\.yaml.*bilibili/);
    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/extensions\.bilibili/);
  });

  it("只有 extensions.* 配置时通过", async () => {
    const root = tmp();
    writeFileSync(
      join(root, "gateway.yaml"),
      ["extensions:", "  bilibili:", "    config:", "      enabled: true", ""].join("\n"),
    );
    writeFileSync(
      join(root, "secrets.yaml"),
      ["extensions:", "  bilibili:", "    token: new-token", ""].join("\n"),
    );

    await expect(assertNoLegacyConfig(root)).resolves.toBeUndefined();
  });

  it("文件缺失或为空时通过", async () => {
    const root = tmp();
    await expect(assertNoLegacyConfig(root)).resolves.toBeUndefined();

    writeFileSync(join(root, "gateway.yaml"), "# 只有注释\n");
    writeFileSync(join(root, "secrets.yaml"), "");
    await expect(assertNoLegacyConfig(root)).resolves.toBeUndefined();
  });

  it("YAML 无法解析时给出明确错误（不静默放过）", async () => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), "gateway: [\n");

    await expect(assertNoLegacyConfig(root)).rejects.toThrow(/解析失败/);
  });

  it("cli 正常安装路径命中旧配置时退出且不切换 current", () => {
    const root = tmp();
    writeFileSync(join(root, "gateway.yaml"), "weibo:\n  enabled: true\n");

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
    expect(result.stderr).toContain("旧版平台配置段");
    expect(result.stderr).toContain("extensions.weibo.config");
    expect(existsSync(join(root, "data", "current.json"))).toBe(false);
    expect(existsSync(join(root, "data", "current"))).toBe(false);
  });
});

describe("启动清单", () => {
  it("--launch-only 重写旧清单后 flaresolverr 仍按可选服务解析", async () => {
    const installRoot = tmp();
    await writeLaunchJson({
      installRoot,
      services: [
        {
          name: "flaresolverr",
          command: ["flaresolverr"],
          cwd: installRoot,
          env: {},
          health: "http://127.0.0.1:8192/",
        },
      ],
    });
    await refreshLaunchWithGateway({
      installRoot,
      gatewayLaunch: {
        name: "gateway",
        command: ["node", "dist/index.js"],
        cwd: installRoot,
        env: {},
        health: "http://127.0.0.1:3000/health",
      },
    });

    const written = await readLaunchJson({ installRoot });
    expect(written.services[0].required).toBeUndefined();
    const parsed = parseLaunchConfig(
      readFileSync(launchFile(installRoot), "utf8"),
      installRoot,
    );
    expect(parsed.services[0]!.required).toBe(false);
    expect(parsed.services[1]!.required).toBe(true);
  });

  it("--launch-only 使用当前安装 Node，不优先旧本地 toolchain", () => {
    const installRoot = tmp();
    writeFileSync(join(installRoot, "gateway.yaml"), "gateway:\n  port: 4321\n");
    const localNode =
      process.platform === "win32"
        ? join(installRoot, "data", "toolchain", "node", "node.exe")
        : join(installRoot, "data", "toolchain", "node", "bin", "node");
    mkdirSync(path.dirname(localNode), { recursive: true });
    writeFileSync(localNode, "#!/bin/sh\nexit 1\n");

    const result = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/install/cli.mjs"), "--install-root", installRoot, "--launch-only"],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);

    const written = JSON.parse(
      readFileSync(join(installRoot, "data", "runtime", "launch.json"), "utf8"),
    );
    const gateway = written.services.find(
      (service: { name: string }) => service.name === "gateway",
    );
    expect(gateway.command[0]).toBe(process.execPath);
  });

  it("--launch-only 使用 gateway.yaml 中的端口（忽略 --port 默认值）", () => {
    const installRoot = tmp();
    writeFileSync(join(installRoot, "gateway.yaml"), "gateway:\n  port: 4321\n");

    const result = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/install/cli.mjs"), "--install-root", installRoot, "--launch-only"],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);

    const written = JSON.parse(
      readFileSync(join(installRoot, "data", "runtime", "launch.json"), "utf8"),
    );
    const gateway = written.services.find(
      (service: { name: string }) => service.name === "gateway",
    );
    expect(gateway.health).toBe("http://127.0.0.1:4321/health");
  });
});

describe("下载校验", () => {
  it("sha256File 与 verifySha256", async () => {
    const d = tmp();
    const file = join(d, "a.tar.gz");
    writeFileSync(file, "hello");
    const hash = createHash("sha256").update("hello").digest("hex");
    await expect(sha256File(file)).resolves.toBe(hash);
    await expect(verifySha256(file, hash)).resolves.toBeUndefined();
  });

  it("校验失败删除文件", async () => {
    const d = tmp();
    const file = join(d, "a.tar.gz");
    writeFileSync(file, "tampered");
    await expect(verifySha256(file, "0".repeat(64))).rejects.toThrow(/SHA256 校验失败/);
    expect(existsSync(file)).toBe(false);
  });

  it("代理变量优先级", () => {
    const keys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
    const backup = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      expect(proxyEnvName()).toBe(null);
      process.env.ALL_PROXY = "http://127.0.0.1:7897";
      expect(proxyEnvName()).toBe("ALL_PROXY");
      process.env.HTTPS_PROXY = "http://127.0.0.1:7897";
      expect(proxyEnvName()).toBe("HTTPS_PROXY");
    } finally {
      for (const k of keys) {
        if (backup[k] === undefined) delete process.env[k];
        else process.env[k] = backup[k];
      }
    }
  });

  it("GitHub token 只发给 api.github.com，不跟随资产地址", () => {
    const api = buildHeaders("https://api.github.com/repos/a/b/releases", "tkn");
    expect(api.Authorization).toBe("Bearer tkn");
    expect(api.Accept).toBeUndefined();

    const asset = buildHeaders("https://github.com/a/b/releases/download/v1/x.mjs", "tkn", {
      Authorization: "Bearer tkn",
    });
    expect(asset.Authorization).toBeUndefined();
  });
});

describe("下载失败原因汇总", () => {
  const url = "https://api.github.com/repos/a/b/releases/tags/v1";

  it("保留全部真实原因，403 优先提示 GITHUB_TOKEN", () => {
    const text = formatDownloadFailure(url, [
      "HTTP 403",
      "curl: curl: (22) The requested URL returned error: 403",
      "wget: spawn wget ENOENT",
    ]);
    expect(text).toContain("下载失败");
    expect(text).toContain("- HTTP 403");
    expect(text).toContain("403");
    expect(text).toContain("GITHUB_TOKEN");
    expect(text).not.toContain("HTTPS_PROXY=");
  });

  it("过滤命令不存在，避免掩盖真实原因", () => {
    const text = formatDownloadFailure(url, [
      "fetch: 网络错误",
      "wget: spawn wget ENOENT",
    ]);
    expect(text).toContain("- fetch: 网络错误");
    expect(text).not.toContain("wget");
    expect(text).toContain("HTTPS_PROXY");
  });

  it("全部是命令缺失时给出明确结论", () => {
    const text = formatDownloadFailure(url, [
      "curl: spawn curl ENOENT",
      "wget: spawn wget ENOENT",
    ]);
    expect(text).toContain("没有可用的下载方式");
    expect(text).not.toContain("GITHUB_TOKEN");
  });

  it("检测到代理变量时优先提示检查代理", () => {
    const text = formatDownloadFailure(url, ["fetch: fetch failed"], { proxy: "HTTPS_PROXY" });
    expect(text).toContain("已检测到代理变量 HTTPS_PROXY");
    expect(text).not.toContain("export GITHUB_TOKEN");
  });
});

describe("FlareSolverr 自带 readline 冲突", () => {
  it("识别 /bin/sh 的 symbol lookup error", () => {
    expect(
      isReadlineConflict(
        "/bin/sh: symbol lookup error: /bin/sh: undefined symbol: rl_trim_arg_from_keyseq",
      ),
    ).toBe(true);
    expect(isReadlineConflict("启动后 30 秒内未通过健康检查")).toBe(false);
  });

  it("只禁用 libreadline，保留其它自带库，且幂等", async () => {
    const dir = tmp();
    const internal = join(dir, "_internal");
    mkdirSync(internal, { recursive: true });
    writeFileSync(join(internal, "libreadline.so.8"), "rl");
    writeFileSync(join(internal, "libreadline.so.8.3"), "rl");
    writeFileSync(join(internal, "libtinfo.so.6"), "ti");

    const moved = await disableBundledReadline(dir);
    expect(moved).toHaveLength(2);
    expect(existsSync(join(internal, "libreadline.so.8.disabled"))).toBe(true);
    expect(existsSync(join(internal, "libreadline.so.8.3.disabled"))).toBe(true);
    expect(existsSync(join(internal, "libtinfo.so.6"))).toBe(true);

    await expect(disableBundledReadline(dir)).resolves.toEqual([]);
  });
});

describe("runtime.json 生成", () => {
  it("按平台生成 assets 与 sha256", () => {
    const artifacts = tmp();
    writeFileSync(join(artifacts, "agent-search-gateway-1.0.0-linux-x64.tar.gz"), "linux");
    writeFileSync(join(artifacts, "agent-search-gateway-1.0.0-win32-x64.zip"), "windows");
    writeFileSync(join(artifacts, "SHA256SUMS"), "ignored");
    const pins = join(artifacts, "pins.json");
    writeFileSync(pins, JSON.stringify({ searxng: { commit: "abc" }, playwright: "1.0.0" }));
    const output = join(artifacts, "runtime.json");

    const result = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/install/make-runtime.mjs"), artifacts, pins, "1.0.0", output],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const runtime = JSON.parse(readFileSync(output, "utf8"));
    expect(runtime.version).toBe("1.0.0");
    expect(runtime.assets["linux-x64"].name).toBe("agent-search-gateway-1.0.0-linux-x64.tar.gz");
    expect(runtime.assets["linux-x64"].sha256).toBe(
      createHash("sha256").update("linux").digest("hex"),
    );
    expect(runtime.assets["win32-x64"].name).toBe("agent-search-gateway-1.0.0-win32-x64.zip");
    expect(runtime.deps.searxng.commit).toBe("abc");
  });
});

describe("引导脚本语法", () => {
  it("install.sh 通过 bash -n", () => {
    const result = spawnSync("bash", ["-n", join(ROOT, "scripts/install.sh")], { encoding: "utf8" });
    expect(result.status).toBe(0);
  });

  it("install.ps1 无 BOM、不用 param 块、不用 exit（兼容 irm | iex）", () => {
    const buffer = readFileSync(join(ROOT, "scripts/install.ps1"));
    expect(buffer[0]).not.toBe(0xef);
    const text = buffer.toString("utf8");
    expect(text).not.toMatch(/^\s*param\s*\(/m);
    expect(text).not.toMatch(/^\s*exit\b/m);
  });

  it("引导脚本按内置 node:sqlite 选择 Node，不再以 Node 20 主版本为准", () => {
    const sh = readFileSync(join(ROOT, "scripts/install.sh"), "utf8");
    const ps = readFileSync(join(ROOT, "scripts/install.ps1"), "utf8");
    for (const text of [sh, ps]) {
      expect(text).toContain("node:sqlite");
      expect(text).toContain("DatabaseSync");
      expect(text).not.toMatch(/MIN_NODE_MAJOR\s*=\s*20/);
      expect(text).not.toMatch(/MinNodeMajor\s*=\s*20/);
    }
    expect(ps).toContain(
      "$probe = \"const sqlite=process.getBuiltinModule('node:sqlite')",
    );
  });

  it("shell 变量不紧跟非 ASCII 字符（防中文括号吞进变量名）", () => {
    // bash 3.2（macOS 自带）把全角括号算进变量名，`$VAR（` 会变成 `VAR（` → unbound variable。
    const files = ["scripts/install.sh", "scripts/bench.sh"];
    const pattern = /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/;
    for (const file of files) {
      const text = readFileSync(join(ROOT, file), "utf8");
      text.split(/\r?\n/).forEach((line, index) => {
        expect(pattern.test(line), `${file}:${index + 1} ${line}`).toBe(false);
      });
    }
  });
});

describe("FlareSolverr 的 Xvfb 依赖", () => {
  it("在 PATH 之外的常见目录（conda）也能找到 Xvfb", () => {
    const home = tmp();
    const bin = join(home, "miniconda3", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "Xvfb"), "");

    const candidates = xvfbCandidateDirs({ env: { PATH: "/nonexistent" }, home });
    expect(candidates).toContain(bin);
    // 只喂候选目录，避免宿主 /usr/bin/Xvfb 存在时抢先命中，测试依赖机器环境。
    expect(findXvfb({ dirs: [bin], platform: "linux" })).toEqual({
      binary: join(bin, "Xvfb"),
      dir: bin,
    });
  });

  it("找不到返回 null；Windows 直接跳过", () => {
    const home = tmp();
    const dirs = [join(home, "empty")];
    expect(findXvfb({ dirs, platform: "linux" })).toBeNull();
    expect(findXvfb({ dirs: [home], platform: "win32" })).toBeNull();
  });

  it("候选目录 PATH 优先、去重", () => {
    const home = tmp();
    const dirs = xvfbCandidateDirs({
      env: { PATH: ["/a", "/b"].join(path.delimiter) },
      home,
    });
    expect(dirs.slice(0, 2)).toEqual(["/a", "/b"]);
    expect(new Set(dirs).size).toBe(dirs.length);
    expect(dirs).toContain(join(home, "miniconda3", "bin"));
    expect(dirs).toContain("/usr/bin");
  });

  it("prependPath 置顶且不重复", () => {
    expect(prependPath("/x", ["/a", "/x", "/b"].join(path.delimiter))).toBe(
      ["/x", "/a", "/b"].join(path.delimiter),
    );
  });

  it("自检失败上报真实异常（Xvfb），而不是 PYI 最后一行", () => {
    const stderr = [
      "Traceback (most recent call last):",
      '  File "utils.py", line 346, in start_xvfb_display',
      "FileNotFoundError: Could not find Xvfb. Please install it and try again",
      "Exception: Error getting browser User-Agent. Could not find Xvfb.",
      "[PYI-1:ERROR] Failed to execute script 'flaresolverr' due to unhandled exception!",
    ].join("\n");

    const detail = summarizeSmokeFailure(stderr, 60_000);
    expect(detail).toContain("Could not find Xvfb");
    expect(detail).toContain("apt install xvfb");
    expect(detail).not.toContain("Failed to execute script");
  });

  it("无 stderr 时说明是健康检查超时", () => {
    expect(summarizeSmokeFailure("", 90_000)).toContain("90 秒");
  });
});

describe("CI 发布工作流依赖契约", () => {
  const readWorkflow = (name: string) =>
    parse(readFileSync(join(ROOT, ".github/workflows", name), "utf8")) as any;

  it("release.yml 以 fail-fast:false 三平台矩阵调用 platform.yml", () => {
    const platform = readWorkflow("release.yml").jobs.platform;
    expect(platform.uses).toBe("./.github/workflows/platform.yml");
    expect(platform.strategy).toMatchObject({ "fail-fast": false });
    expect(platform.strategy.matrix.include).toEqual([
      { platform: "linux-x64", os: "ubuntu-latest" },
      { platform: "linux-arm64", os: "ubuntu-24.04-arm" },
      { platform: "win32-x64", os: "windows-latest" },
    ]);
    expect(platform.with).toEqual({
      platform: "${{ matrix.platform }}",
      os: "${{ matrix.os }}",
      tag: "${{ inputs.tag || '' }}",
    });
  });

  it("platform.yml 独立 runner 与同平台工件按 platform 输入对应", () => {
    const workflow = readWorkflow("platform.yml");
    expect(Object.keys(workflow.on)).toEqual(["workflow_call"]);
    expect(Object.keys(workflow.on.workflow_call.inputs).sort()).toEqual(["os", "platform", "tag"]);
    const { build, "install-e2e": e2e } = workflow.jobs;
    expect(Object.keys(workflow.jobs).sort()).toEqual(["build", "install-e2e"]);
    expect(build["runs-on"]).toBe("${{ inputs.os }}");
    expect(e2e["runs-on"]).toBe("${{ inputs.os }}");
    expect(e2e.needs).toBe("build");
    const upload = build.steps.find((step: any) => step.uses?.startsWith("actions/upload-artifact@"));
    const download = e2e.steps.find((step: any) =>
      step.uses?.startsWith("actions/download-artifact@"),
    );
    expect(upload.with.name).toBe("${{ inputs.platform }}");
    expect(download.with.name).toBe("${{ inputs.platform }}");
    const hasRuntime = (steps: any[]) =>
      steps.some((step) => String(step.run ?? "").includes("runtime-${{ inputs.platform }}.json"));
    expect(hasRuntime(build.steps)).toBe(true);
    expect(hasRuntime(e2e.steps)).toBe(true);
  });

  it("publish 依赖 platform 全部成功且仅标签或手动运行", () => {
    const publish = readWorkflow("release.yml").jobs.publish;
    expect(publish.needs).toBe("platform");
    expect(publish.if).toContain("github.event_name == 'workflow_dispatch' || github.ref_type == 'tag'");
  });
});
