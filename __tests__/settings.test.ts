import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings, loadSettings } from "../src/settings/index.js";

const dirs: string[] = [];

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "gw-settings-"));
  dirs.push(d);
  return d;
}

function writeFile(dir: string, name: string, content: string): string {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

function load(dir: string, env: NodeJS.ProcessEnv = {}) {
  return loadSettings({
    configPath: join(dir, "gateway.yaml"),
    secretsPath: join(dir, "secrets.yaml"),
    env,
  });
}

function loadYaml(yaml: string) {
  const d = tempDir();
  writeFile(d, "gateway.yaml", yaml);
  return load(d);
}

function rejectionMessage(yaml: string): string {
  try {
    return String(loadYaml(yaml));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function expectRejected(yaml: string, pattern: RegExp): void {
  const d = tempDir();
  writeFile(d, "gateway.yaml", yaml);
  expect(() => load(d), yaml).toThrow(pattern);
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const MCP_HTTP_SOURCE = {
  type: "mcp",
  transport: { type: "http", url: "https://mcp.example.com/rpc" },
  tool: "lookup",
  categories: ["general"],
  input: { query: "q", limit: "count" },
  output: {
    items: "hits",
    ref: "url",
    text: "summary",
    score: "weight",
    billing: "billing",
  },
};

const MCP_STDIO_SOURCE = {
  type: "mcp",
  transport: { type: "stdio", command: "node", args: ["lookup-server.mjs"] },
  tool: "lookup",
  categories: ["general"],
  input: { query: "q", limit: "count" },
  output: {
    items: "hits",
    ref: "url",
    text: "summary",
    score: "weight",
    billing: "billing",
  },
};

describe("loadSettings (gateway.yaml + secrets.yaml)", () => {
  it("配置文件不存在时抛错", () => {
    const d = tempDir();
    expect(() => load(d)).toThrow(/配置文件不存在/);
  });

  it("空/非法 yaml 抛错", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "");
    expect(() => load(d)).toThrow();
  });

  it("使用默认值当配置省略：search.sources 默认空对象，无旧 searxng 设置", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    const { settings, secrets } = load(d);
    expect(settings.gateway.host).toBe("127.0.0.1");
    expect(settings.gateway.port).toBe(3000);
    expect("searxng" in settings).toBe(false);
    expect(settings.search.sources).toEqual({});
    expect("searxng_role" in settings.search.routing).toBe(false);
    expect(settings.flaresolverr.url).toBe("http://127.0.0.1:8192");
    expect(settings.search.max_results).toBe(10);
    expect(settings.ad_filter.level).toBe("ads");
    expect(settings.ad_filter.enabled).toBe(true);
    expect(settings.fetch.max_download_bytes).toBe(1073741824);
    expect(settings.fetch.download_dir).toBe("data/downloads");
    expect(settings.fetch.download_ttl_ms).toBe(604800000);
    expect(settings.fetch.download_max_total_bytes).toBe(4294967296);
    expect(settings.fetch.files_route).toBe(true);
    expect(settings.search.category_timeout_ms).toEqual({});
    expect(settings.search.fanout_default).toBe(1);
    expect(settings.search.routing.default_role).toBe("rotating");
    expect(settings.search.routing.categories).toEqual({});
    expect(settings.search.reverse_image.sources).toEqual(["tracemoe", "saucenao", "baidu"]);
    expect("engines" in settings.search).toBe(false);
    expect("resident_quota_floor" in settings.search).toBe(false);
    expect("quota_tight_threshold" in settings.search).toBe(false);
    expect(secrets.gateway.token).toBe("");
    expect(secrets.embedding.api_key).toBe("");
    expect(secrets.search.reverse_image.saucenao.api_key).toBe("");
    expect(secrets.search.deepseek.api_key).toBe("");
    expect(secrets.browser.proxy_password).toBe("");
  });

  it("defaultSettings 与空配置一致：无顶层 searxng、sources 为空", () => {
    const defaults = defaultSettings();
    expect(defaults.search.sources).toEqual({});
    expect("searxng" in defaults).toBe(false);
    expect("searxng_role" in defaults.search.routing).toBe(false);
  });

  it("读取完整配置（显式 search.sources）", () => {
    const d = tempDir();
    writeFile(
      d,
      "gateway.yaml",
      `
gateway:
  host: 0.0.0.0
  port: 4000
search:
  max_results: 20
  max_result_chars: 300
  fanout_default: 3
  sources:
    web:
      type: searxng
      url: http://localhost:9999/
      timeout_ms: 5000
  routing:
    default_role: resident
    categories:
      general:
        mode: explicit
        resident: [searxng:zhihu]
        rotating: [gateway.search:exa]
        fallback: [searxng]
        exclude: [searxng:bing]
        order: [gateway.search:exa, searxng]
        fanout: 2
ad_filter:
  level: full
  extra_domains: ["spam.com"]
  allowlist: ["good.com"]
`,
    );
    const { settings } = load(d);
    expect(settings.gateway.host).toBe("0.0.0.0");
    expect(settings.gateway.port).toBe(4000);
    expect(settings.search.sources.web).toEqual({
      type: "searxng",
      url: "http://localhost:9999",
      timeout_ms: 5000,
    });
    expect(settings.search.max_results).toBe(20);
    expect(settings.search.max_result_chars).toBe(300);
    expect(settings.search.fanout_default).toBe(3);
    expect(settings.search.routing.default_role).toBe("resident");
    expect(settings.search.routing.categories.general).toEqual({
      mode: "explicit",
      resident: ["searxng:zhihu"],
      rotating: ["gateway.search:exa"],
      fallback: ["searxng"],
      exclude: ["searxng:bing"],
      order: ["gateway.search:exa", "searxng"],
      fanout: 2,
    });
    expect(settings.ad_filter.level).toBe("full");
    expect(settings.ad_filter.extra_domains).toEqual(["spam.com"]);
    expect(settings.ad_filter.allowlist).toEqual(["good.com"]);
  });

  it("显式 SearXNG 源：默认 timeout_ms=5000，URL 去尾斜杠", () => {
    const { settings } = loadYaml(
      [
        "search:",
        "  sources:",
        "    web:",
        "      type: searxng",
        "      url: http://localhost:9999///",
        "",
      ].join("\n"),
    );
    expect(settings.search.sources.web).toEqual({
      type: "searxng",
      url: "http://localhost:9999",
      timeout_ms: 5000,
    });
  });

  it("显式 MCP 源（Streamable HTTP 与本地 stdio）读取配置", () => {
    const { settings } = loadYaml(
      [
        "search:",
        "  sources:",
        "    remote:",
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
        "    local:",
        "      type: mcp",
        "      transport:",
        "        type: stdio",
        "        command: node",
        "        args: [lookup-server.mjs]",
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
        "",
      ].join("\n"),
    );
    expect(settings.search.sources.remote).toMatchObject(MCP_HTTP_SOURCE);
    expect(settings.search.sources.local).toMatchObject(MCP_STDIO_SOURCE);
  });

  it("读取 secrets.yaml（与设置分离）", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    writeFile(
      d,
      "secrets.yaml",
      `
gateway:
  token: from-secrets
embedding:
  api_key: emb-key
search:
  reverse_image:
    saucenao:
      api_key: sauce-key
browser:
  proxy_password: proxy-pass
`,
    );
    const { secrets } = load(d);
    expect(secrets.gateway.token).toBe("from-secrets");
    expect(secrets.embedding.api_key).toBe("emb-key");
    expect(secrets.search.reverse_image.saucenao.api_key).toBe("sauce-key");
    expect(secrets.browser.proxy_password).toBe("proxy-pass");
  });

  it("secrets.yaml 缺失时密钥全空（不报错）", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    expect(() => load(d)).not.toThrow();
  });

  it("环境变量覆盖 secrets.yaml，空环境变量不覆盖", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    writeFile(d, "secrets.yaml", "gateway:\n  token: file-token\n");
    const { secrets } = load(d, {
      GATEWAY_TOKEN: "env-token",
      EMBEDDING_API_KEY: "env-emb",
      SAUCENAO_API_KEY: "env-sauce",
      BROWSER_PROXY_PASSWORD: "env-proxy",
    });
    expect(secrets.gateway.token).toBe("env-token");
    expect(secrets.embedding.api_key).toBe("env-emb");
    expect(secrets.search.reverse_image.saucenao.api_key).toBe("env-sauce");
    expect(secrets.browser.proxy_password).toBe("env-proxy");

    const second = load(d, { EMBEDDING_API_KEY: "" });
    expect(second.secrets.gateway.token).toBe("file-token");
    expect(second.secrets.embedding.api_key).toBe("");
  });

  it("secrets.yaml 权限过宽时给出 warning", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    const sp = writeFile(d, "secrets.yaml", "gateway:\n  token: t\n");
    chmodSync(sp, 0o644);
    const { warnings } = load(d);
    expect(warnings.some((w) => w.includes("权限过宽"))).toBe(true);
  });

  it("旧密钥字段非空 → 拒绝", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  token: old-token\n");
    expect(() => load(d)).toThrow(/gateway\.token/);
    expect(() => load(d)).toThrow(/gateway\.yaml 不再接受密钥/);
    expect(() => load(d)).toThrow(/secrets\.yaml 的 gateway\.token/);
  });

  it("旧密钥字段为空 → 同样拒绝（不静默接纳）", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", 'gateway:\n  host: 127.0.0.1\n  token: ""\n');
    expect(() => load(d)).toThrow(/gateway\.token/);
    expect(() => load(d)).toThrow(/不再接受密钥/);
  });

  it("未知字段直接报错（strict）", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n  prot: 3000\n");
    expect(() => load(d)).toThrow(/校验失败/);
  });

  it("旧搜索路由字段的所有旧形态 → 拒绝且不出现旧迁移提示", () => {
    const cases: Array<[string, RegExp]> = [
      ["search:\n  engines: [exaapi, tavily]\n", /search\.engines/],
      [
        "search:\n  engines:\n    resident: [zhihu]\n    rotating: [exaapi]\n",
        /search\.engines/,
      ],
      [
        "search:\n  engines:\n    resident: []\n    rotating: []\n",
        /search\.engines/,
      ],
      ["search:\n  engines: {}\n", /search\.engines/],
      ["search:\n  engines: []\n", /search\.engines/],
      ["search:\n  engines:\n", /search\.engines/],
      ["search:\n  resident_quota_floor: 0.2\n", /search\.resident_quota_floor/],
      ["search:\n  resident_quota_floor:\n", /search\.resident_quota_floor/],
      ["search:\n  quota_tight_threshold: 0.1\n", /search\.quota_tight_threshold/],
      ["search:\n  quota_tight_threshold: null\n", /search\.quota_tight_threshold/],
    ];
    for (const [text, field] of cases) {
      const d = tempDir();
      writeFile(d, "gateway.yaml", text);
      expect(() => load(d), text).toThrow(field);
      const message = rejectionMessage(text);
      expect(message, text).toMatch(/search\.routing\.categories/);
      expect(message, text).not.toMatch(/离线迁移|asg migrate search-sources/);
    }
  });

  it("顶层 searxng 旧配置（含空对象/空值/明文 URL）→ 明确拒绝并指出字段", () => {
    const cases = [
      "searxng:\n  url: http://127.0.0.1:8888\n",
      "searxng:\n  url: http://127.0.0.1:8888\n  timeout_ms: 5000\n",
      "searxng:\n  url:\n",
      "searxng: {}\n",
      "searxng:\n",
      "searxng: null\n",
    ];
    for (const text of cases) {
      expectRejected(text, /searxng/);
    }
  });

  it("search.routing.searxng_role 旧字段（任何形态）→ 明确拒绝并指出字段", () => {
    const cases = [
      "search:\n  routing:\n    searxng_role: fallback\n",
      "search:\n  routing:\n    searxng_role: exclude\n",
      "search:\n  routing:\n    searxng_role: resident\n",
      "search:\n  routing:\n    searxng_role: null\n",
      "search:\n  routing:\n    searxng_role:\n",
      "search:\n  routing:\n    searxng_role: \"\"\n",
    ];
    for (const text of cases) {
      expectRejected(text, /searxng_role/);
    }
  });

  it("新旧混用：显式 search.sources 同时保留旧 searxng 或 searxng_role → 拒绝", () => {
    const withLegacyTopLevel = [
      "searxng:",
      "  url: http://127.0.0.1:8888",
      "search:",
      "  sources:",
      "    web:",
      "      type: searxng",
      "      url: http://127.0.0.1:9999",
      "",
    ].join("\n");
    expectRejected(withLegacyTopLevel, /searxng/);

    const withLegacyRole = [
      "search:",
      "  sources:",
      "    web:",
      "      type: searxng",
      "      url: http://127.0.0.1:9999",
      "  routing:",
      "    searxng_role: fallback",
      "",
    ].join("\n");
    expectRejected(withLegacyRole, /searxng_role/);
  });

  it("search.sources 新源类型校验：未知类型、缺字段与 strict 未知字段均拒绝", () => {
    const cases = [
      "search:\n  sources:\n    web:\n      type: nope\n      url: http://127.0.0.1:8888\n",
      "search:\n  sources:\n    web:\n      type: searxng\n",
      "search:\n  sources:\n    web:\n      type: searxng\n      url: not-a-url\n",
      "search:\n  sources:\n    web:\n      type: searxng\n      url: http://127.0.0.1:8888\n      bogus: 1\n",
      "search:\n  sources:\n    web:\n      type: mcp\n      transport:\n        type: http\n      tool: lookup\n",
      "search:\n  sources:\n    web:\n      type: mcp\n      transport:\n        type: stdio\n        command: node\n      tool: lookup\n      categories: [general]\n      input:\n        query: q\n      output:\n        items: hits\n        ref: url\n        text: summary\n        bogus: 1\n",
      "search:\n  sources:\n    web:\n      type: mcp\n      transport: {type: grpc, url: http://127.0.0.1:1}\n      tool: lookup\n",
      "search:\n  sources:\n    web:\n      type: mcp\n      transport:\n        type: http\n        url: https://mcp.example.com/rpc\n      tool: 123\n",
    ];
    for (const text of cases) {
      expectRejected(text, /校验失败/);
    }
  });

  it("search.sources 显式空对象合法且不注入默认源", () => {
    const { settings } = loadYaml("search:\n  sources: {}\n");
    expect(settings.search.sources).toEqual({});
    expect(settings.search.routing).not.toHaveProperty("searxng_role");
  });

  it("未知 search.sources 字段被 strict 拒绝（含 routing.searxng_role 之外的旧字段）", () => {
    expectRejected("search:\n  sources: []\n", /校验失败/);
    expectRejected("search:\n  sources:\n", /search\.sources/);
  });

  it("reverse_image.sources 接受合法反向图搜插件名，拒绝空名与非字符串", () => {
    const d = tempDir();
    writeFile(
      d,
      "gateway.yaml",
      "search:\n  reverse_image:\n    sources: [tracemoe, pixivrev, custom-rev_2]\n",
    );
    const { settings } = load(d);
    expect(settings.search.reverse_image.sources).toEqual([
      "tracemoe",
      "pixivrev",
      "custom-rev_2",
    ]);

    for (const value of ['[""]', '["   "]', "[123]"]) {
      const bad = tempDir();
      writeFile(bad, "gateway.yaml", `search:\n  reverse_image:\n    sources: ${value}\n`);
      expect(() => load(bad), value).toThrow(/校验失败/);
    }
  });

  it("顶层 bilibili 段 → 拒绝并指向 extensions.bilibili.config", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "bilibili:\n  enabled: true\n");
    expect(() => load(d)).toThrow(/bilibili/);
    expect(() => load(d)).toThrow(/extensions\.bilibili\.config/);
    let message = "";
    try {
      load(d);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toMatch(/0\.3\.11|0\.3\.x\.mjs/);
  });

  it("顶层 weibo 段 → 拒绝并指向 extensions.weibo.config", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "weibo:\n  enabled: true\n");
    expect(() => load(d)).toThrow(/extensions\.weibo\.config/);
  });

  it("search.weibo 段 → 拒绝并指向 extensions.weibo.config.search", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "search:\n  weibo:\n    enabled: true\n");
    expect(() => load(d)).toThrow(/search\.weibo/);
    expect(() => load(d)).toThrow(/extensions\.weibo\.config\.search/);
  });

  it("secrets.yaml 的顶层 bilibili 段 → 拒绝并指向 extensions.bilibili.token", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    writeFile(d, "secrets.yaml", "bilibili:\n  http:\n    token: secret\n");
    expect(() => load(d)).toThrow(/secrets\.yaml/);
    expect(() => load(d)).toThrow(/extensions\.bilibili\.token/);
  });

  it("extensions.bilibili.config 不会被误判为旧平台段", () => {
    const d = tempDir();
    writeFile(
      d,
      "gateway.yaml",
      `
extensions:
  bilibili:
    config:
      enabled: true
`,
    );
    const { settings } = load(d);
    expect(settings.extensions.bilibili!.config).toEqual({ enabled: true });
  });

  it("非法配置抛错", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  port: 99999\n");
    expect(() => load(d)).toThrow(/校验失败/);
  });

  it("非法 level 抛错", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "ad_filter:\n  level: extreme\n");
    expect(() => load(d)).toThrow(/校验失败/);
  });

  it("embedding 默认关闭", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    const { settings } = load(d);
    expect(settings.embedding.enabled).toBe(false);
    expect(settings.embedding.concurrency).toBe(4);
  });

  it("读取独立的 embedding 配置", () => {
    const d = tempDir();
    writeFile(
      d,
      "gateway.yaml",
      `
embedding:
  enabled: true
  provider: ollama
  base_url: http://embed:11434/
  model: bge-m3
  dim: 1024
  concurrency: 2
`,
    );
    const { settings } = load(d);
    expect(settings.embedding.enabled).toBe(true);
    expect(settings.embedding.provider).toBe("ollama");
    expect(settings.embedding.base_url).toBe("http://embed:11434");
    expect(settings.embedding.model).toBe("bge-m3");
    expect(settings.embedding.dim).toBe(1024);
    expect(settings.embedding.concurrency).toBe(2);
  });

  it("URL 去尾斜杠（显式 SearXNG 源与 embedding）", () => {
    const d = tempDir();
    writeFile(
      d,
      "gateway.yaml",
      `
search:
  sources:
    web:
      type: searxng
      url: http://localhost:8888///
embedding:
  base_url: http://embed:11434///
`,
    );
    const { settings } = load(d);
    expect(settings.search.sources.web).toEqual({
      type: "searxng",
      url: "http://localhost:8888",
      timeout_ms: 5000,
    });
    expect(settings.embedding.base_url).toBe("http://embed:11434");
  });

  it("rerank.diversity 默认关闭；非法 mmr_lambda 直接报错（不再静默回退）", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    const { settings } = load(d);
    expect(settings.rerank.diversity.enabled).toBe(false);
    expect(settings.rerank.diversity.mmr_lambda).toBe(0.7);
    expect(settings.rerank.diversity.max_per_domain).toBe(3);

    const d2 = tempDir();
    writeFile(d2, "gateway.yaml", "rerank:\n  diversity:\n    mmr_lambda: 2\n");
    expect(() => load(d2)).toThrow(/校验失败/);
  });
});

describe("extensions 配置", () => {
  it("旧配置省略 extensions 时默认空对象", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    const { settings, secrets } = load(d);
    expect(settings.extensions).toEqual({});
    expect(secrets.extensions).toEqual({});
  });

  it("读取 extensions.<engineId>.routing", () => {
    const d = tempDir();
    writeFile(
      d,
      "gateway.yaml",
      `
extensions:
  "gateway.search:weibo":
    routing:
      category: news
      hot_category: news_hot
`,
    );
    const { settings } = load(d);
    expect(settings.extensions["gateway.search:weibo"]!.routing).toEqual({
      category: "news",
      hot_category: "news_hot",
    });
  });

  it("读取 extensions.<id>.config 并保留 routing", () => {
    const d = tempDir();
    writeFile(
      d,
      "gateway.yaml",
      `
extensions:
  "gateway.search:demo":
    routing:
      category: news
    config:
      base_url: https://api.example.com
      limit: 5
      mode: fast
      languages: [zh, en]
      retry:
        times: 2
`,
    );
    const { settings } = load(d);
    const extension = settings.extensions["gateway.search:demo"]!;
    expect(extension.routing).toEqual({ category: "news", hot_category: undefined });
    expect(extension.config).toEqual({
      base_url: "https://api.example.com",
      limit: 5,
      mode: "fast",
      languages: ["zh", "en"],
      retry: { times: 2 },
    });
  });

  it("extension 的 config 省略时默认空对象", () => {
    const d = tempDir();
    writeFile(
      d,
      "gateway.yaml",
      `
extensions:
  "gateway.search:demo":
    routing:
      category: news
`,
    );
    const { settings } = load(d);
    expect(settings.extensions["gateway.search:demo"]!.config).toEqual({});
  });

  it("extension 的 config 是标量/数组/null 时报错", () => {
    for (const value of ["enabled", "123", "[1, 2]", "null"]) {
      const d = tempDir();
      writeFile(
        d,
        "gateway.yaml",
        `
extensions:
  "gateway.search:demo":
    config: ${value}
`,
      );
      expect(() => load(d), value).toThrow(/校验失败/);
    }
  });

  it("extensions 未知字段报错（strict）", () => {
    const d = tempDir();
    writeFile(
      d,
      "gateway.yaml",
      `
extensions:
  "gateway.search:weibo":
    routing:
      category: news
    bogus: 1
`,
    );
    expect(() => load(d)).toThrow(/校验失败/);
  });

  it("secrets.extensions 支持 env:NAME 解析", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    writeFile(
      d,
      "secrets.yaml",
      `
extensions:
  "gateway.search:weibo":
    cookie: env:WEIBO_COOKIE
`,
    );
    const { secrets } = load(d, { WEIBO_COOKIE: "cookie-value" });
    expect(secrets.extensions["gateway.search:weibo"]).toEqual({ cookie: "cookie-value" });
  });
});

describe("search.deepseek（通用上游）", () => {
  it("默认关闭，raw 模式与默认地址 / 超时", () => {
    const deepseek = defaultSettings().search.deepseek;

    expect(deepseek).toEqual({
      enabled: false,
      mode: "raw",
      limit: 10,
      api: {
        base_url: "https://api.deepseek.com/v1/tools",
        need_content: false,
        localization: "",
        timeout_ms: 20000,
      },
      harness: {
        base_url: "https://api.deepseek.com/anthropic/v1",
        model: "deepseek-flash",
        max_tokens: 4096,
        api_version: "2023-06-01",
        timeout_ms: 60000,
      },
    });
  });

  it("未知 search.deepseek 字段被 strict 拒绝", () => {
    const cases = [
      "search:\n  deepseek:\n    bogus: 1\n",
      "search:\n  deepseek:\n    api:\n      bogus: 1\n",
      "search:\n  deepseek:\n    harness:\n      bogus: 1\n",
    ];

    for (const text of cases) {
      const d = tempDir();
      writeFile(d, "gateway.yaml", text);
      expect(() => load(d), text).toThrow(/校验失败/);
    }
  });

  it("secrets.yaml 的 search.deepseek.api_key 可加载", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    writeFile(d, "secrets.yaml", "search:\n  deepseek:\n    api_key: ds-file-key\n");

    const { secrets } = load(d);
    expect(secrets.search.deepseek.api_key).toBe("ds-file-key");
  });

  it("DEEPSEEK_API_KEY 环境变量覆盖 secrets.yaml，空值不覆盖", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "gateway:\n  host: 127.0.0.1\n");
    writeFile(d, "secrets.yaml", "search:\n  deepseek:\n    api_key: ds-file-key\n");

    expect(load(d, { DEEPSEEK_API_KEY: "ds-env-key" }).secrets.search.deepseek.api_key).toBe(
      "ds-env-key",
    );
    expect(load(d, { DEEPSEEK_API_KEY: "" }).secrets.search.deepseek.api_key).toBe("ds-file-key");
  });

  it("gateway.yaml 出现 search.deepseek.api_key → 拒绝", () => {
    const d = tempDir();
    writeFile(d, "gateway.yaml", "search:\n  deepseek:\n    api_key: leaked\n");

    expect(() => load(d)).toThrow(/gateway\.yaml 不再接受密钥/);
    expect(() => load(d)).toThrow(/search\.deepseek\.api_key/);
    expect(() => load(d)).toThrow(/secrets\.yaml 的 search\.deepseek\.api_key/);
  });
});
