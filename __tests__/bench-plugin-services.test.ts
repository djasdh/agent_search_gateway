import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyOverrides, createFormalRuntimeFactory } from "../bench/runtime.js";
import type { SearchRuntimeHandle } from "../bench/types.js";
import { BrowserPool } from "../src/browser/pool.js";
import { extensionsDir } from "../src/extensions/loader.js";
import { filesBaseUrl } from "../src/extensions/runtime-resources.js";
import { FetchStore } from "../src/fetch/store.js";
import { indexStoreAvailable } from "../src/search/embedding/store.js";
import type { Settings } from "../src/settings/index.js";
import { createSilentLogger } from "./helpers/logger.js";
import { deepMerge, makeSecrets, makeSettings, type DeepPartial } from "./helpers/settings.js";

const EMBEDDING = [1, 0, 0, 0];
const FILE_TEXT = "fixture-network-image";
const roots: string[] = [];
const servers: Server[] = [];

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readRequestJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

async function handleEmbedding(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readRequestJson(req);
  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  const data = inputs.map((_, index) => ({ index, embedding: EMBEDDING }));
  sendJson(res, 200, { data });
}

function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/v1/embeddings") {
    void handleEmbedding(req, res);
    return;
  }
  if (url.pathname === "/hello") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("network-ok");
    return;
  }
  if (url.pathname === "/image.png") {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.end(FILE_TEXT);
    return;
  }
  sendJson(res, 404, { error: "not found" });
}

async function startServer(): Promise<string> {
  const server = createServer(handleRequest);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("本地测试服务地址不可用");
  return `http://127.0.0.1:${address.port}`;
}

async function stopServers(): Promise<void> {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  await stopServers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "asg-bench-plugin-services-"));
  roots.push(root);
  return root;
}

function makeConfig(root: string, baseUrl: string, overrides: DeepPartial<Settings> = {}): Settings {
  const base: DeepPartial<Settings> = {
    ad_filter: { enabled: false, level: "off" },
    flaresolverr: { enabled: false },
    browser: { enabled: true },
    fetch: {
      block_private_ips: false,
      timeout_ms: 3000,
      max_bytes: 65536,
      max_download_bytes: 65536,
      download_dir: join(root, "downloads"),
    },
    embedding: {
      enabled: true,
      provider: "openai",
      base_url: `${baseUrl}/v1`,
      model: "fixture-embed",
      dim: 0,
      timeout_ms: 3000,
    },
    plugin_index: { enabled: true },
  };
  return makeSettings(deepMerge(base, overrides));
}

function installPlugin(
  root: string,
  id: string,
  entry: string,
  services?: string[],
  group: "search" | "reverse_image" = "search",
): string {
  const dir = join(extensionsDir(root), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "asg-extension.json"),
    JSON.stringify({
      id,
      name: id,
      version: "1.0.0",
      api_version: 2,
      entry: "index.mjs",
      provides: ["search"],
      ...(services ? { services } : {}),
      search_engines: [{ id: `gateway.${group}:${id}`, name: id }],
    }),
  );
  const entryPath = join(dir, "index.mjs");
  writeFileSync(entryPath, entry);
  return entryPath;
}

function servicePluginEntry(baseUrl: string): string {
  return [
    "export const probe = { calls: [] };",
    `const base = ${JSON.stringify(baseUrl)};`,
    "async function readAll(stream) {",
    "  const chunks = [];",
    "  for await (const chunk of stream) chunks.push(Buffer.from(chunk));",
    "  return Buffer.concat(chunks).toString('utf8');",
    "}",
    "async function observe(query, ctx) {",
    "  const item = {",
    "    query,",
    "    hasIndex: Boolean(ctx.index && typeof ctx.index.put === 'function' && typeof ctx.index.search === 'function'),",
    "    hasHttp: Boolean(ctx.http && typeof ctx.http.request === 'function'),",
    "    hasFiles: Boolean(ctx.files && typeof ctx.files.download === 'function'),",
    "    hasBrowser: Boolean(ctx.browser && typeof ctx.browser.render === 'function'),",
    "  };",
    "  await ctx.index.put({",
    "    ref: 'web@https://example.invalid/doc',",
    "    key: 'doc:1',",
    "    version: 'v1',",
    "    text: 'alpha beta gamma',",
    "  });",
    "  const hits = await ctx.index.search('alpha', 3);",
    "  item.hits = hits.map((hit) => ({ ref: hit.ref, text: hit.text }));",
    "  const response = await ctx.http.request(base + '/hello');",
    "  item.http = { status: response.status, text: await response.text() };",
    "  const file = await ctx.files.download(base + '/image.png', { name: 'net.png' });",
    "  const meta = ctx.files.get(file.ref);",
    "  const bytes = await readAll(ctx.files.openReadStream(file.ref));",
    "  item.file = {",
    "    ref: file.ref, name: file.name, contentType: file.contentType,",
    "    size: file.size, url: file.url,",
    "  };",
    "  item.meta = meta;",
    "  item.bytes = bytes;",
    "  probe.calls.push(item);",
    "  return { ok: true, latencyMs: 0, results: [{ ref: 'web@https://example.invalid/result', text: `ok:${query}` }] };",
    "}",
    "export const engine = {",
    "  id: 'gateway.search:bench-services',",
    "  group: 'gateway.search',",
    "  name: 'bench-services',",
    "  kind: 'gateway',",
    "  capabilities: () => [{ category: 'bench-services', own: true, requiresQuery: true }],",
    "  available: () => true,",
    "  runtime: { kind: 'search', search: (query, options, ctx) => observe(query, ctx) },",
    "};",
    "",
  ].join("\n");
}

function disabledPluginEntry(): string {
  return [
    "export const probe = { calls: [] };",
    "export const engine = {",
    "  id: 'gateway.search:bench-disabled',",
    "  group: 'gateway.search',",
    "  name: 'bench-disabled',",
    "  kind: 'gateway',",
    "  capabilities: () => [{ category: 'bench-disabled', own: true, requiresQuery: true }],",
    "  available: () => true,",
    "  runtime: { kind: 'search', async search(query, options, ctx) {",
    "    probe.calls.push({",
    "      query,",
    "      hasIndex: Boolean(ctx.index),",
    "      hasCache: Boolean(ctx.cache),",
    "      hasHttp: Boolean(ctx.http && typeof ctx.http.request === 'function'),",
    "      hasFiles: Boolean(ctx.files && typeof ctx.files.put === 'function'),",
    "    });",
    "    return { ok: true, latencyMs: 0, results: [] };",
    "  } },",
    "};",
    "",
  ].join("\n");
}

function reversePluginEntry(otherRef: string): string {
  return [
    "export const probe = { calls: [] };",
    `const otherRef = ${JSON.stringify(otherRef)};`,
    "async function readAll(stream) {",
    "  const chunks = [];",
    "  for await (const chunk of stream) chunks.push(Buffer.from(chunk));",
    "  return Buffer.concat(chunks).toString('utf8');",
    "}",
    "export const engine = {",
    "  id: 'gateway.reverse_image:bench-reverse',",
    "  group: 'gateway.reverse_image',",
    "  name: 'bench-reverse',",
    "  kind: 'gateway',",
    "  capabilities: () => [{ category: 'search_by_image', own: false, requiresQuery: false }],",
    "  available: () => true,",
    "  runtime: { kind: 'reverse_image', async search(query, options, ctx) {",
    "    const meta = ctx.files ? ctx.files.get(query) : undefined;",
    "    const other = ctx.files ? ctx.files.get(otherRef) : undefined;",
    "    const stream = meta && ctx.files ? ctx.files.openReadStream(query) : undefined;",
    "    const bytes = stream ? await readAll(stream) : '';",
    "    probe.calls.push({ query, categories: options.categories, meta, other, bytes });",
    "    return { ok: true, latencyMs: 0, results: [{ ref: 'web@https://example.invalid/reverse', text: 'reverse-ok' }] };",
    "  } },",
    "};",
    "",
  ].join("\n");
}

async function createBenchRuntime(root: string, settings: Settings): Promise<SearchRuntimeHandle> {
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const secrets = makeSecrets({ embedding: { api_key: "fixture-embed-secret" } });
  const logger = createSilentLogger();
  return await createFormalRuntimeFactory().create({
    loaded: { settings, secrets, warnings: [], configPath: "", secretsPath: "" },
    settings,
    secrets,
    logger,
    overrides: applyOverrides(settings, {}).applied,
    runDir: root,
    metricsSink() {},
  });
}

async function readPluginProbe(file: string): Promise<{ probe: { calls: Array<Record<string, unknown>> } }> {
  return (await import(pathToFileURL(file).href)) as { probe: { calls: Array<Record<string, unknown>> } };
}

describe.skipIf(!indexStoreAvailable())("正式 bench 插件基础设施服务", () => {
  it("经 search 与 single 注入自研向量索引、HTTP 与网络文件服务，且维度取自同次探针", async () => {
    const root = makeRoot();
    const baseUrl = await startServer();
    const entryPath = installPlugin(
      root,
      "bench-services",
      servicePluginEntry(baseUrl),
      ["index", "http", "files", "browser"],
    );
    const settings = makeConfig(root, baseUrl);
    const runtime = await createBenchRuntime(root, settings);
    try {
      expect(runtime.status.dependencies.embedding).toMatchObject({
        enabledActual: true,
        probed: true,
        probeOk: true,
      });
      const searched = await runtime.search({
        query: "alpha",
        categories: "bench-services",
        engines: "gateway.search:bench-services",
      });
      expect(searched.ok).toBe(true);
      const single = await runtime.single!({
        sourceId: "gateway.search:bench-services",
        query: "beta",
        categories: "bench-services",
      });
      expect(single.ok).toBe(true);
      const probe = await readPluginProbe(entryPath);
      expect(probe.probe.calls).toHaveLength(2);
      for (const call of probe.probe.calls) {
        expect(call).toMatchObject({
          hasIndex: true,
          hasHttp: true,
          hasFiles: true,
          hasBrowser: true,
          http: { status: 200, text: "network-ok" },
          bytes: FILE_TEXT,
          file: { name: "net.png", contentType: "image/png", size: FILE_TEXT.length },
        });
        expect(call.meta).toMatchObject({ name: "net.png", contentType: "image/png", size: FILE_TEXT.length });
        expect(call.hits).toEqual([expect.objectContaining({ ref: "web@https://example.invalid/doc" })]);
      }
      expect(existsSync(join(root, "data", "plugin-index.sqlite"))).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it("禁用开关时缺省 index/cache 且不建库，重复关闭幂等释放浏览器池", async () => {
    const root = makeRoot();
    const baseUrl = await startServer();
    const entryPath = installPlugin(
      root,
      "bench-disabled",
      disabledPluginEntry(),
      ["cache", "index", "http", "files"],
    );
    const settings = makeConfig(root, baseUrl, {
      plugin_cache: { enabled: false },
      plugin_index: { enabled: false },
      embedding: { enabled: false },
      browser: { enabled: false },
    });
    const closeAll = vi.spyOn(BrowserPool.prototype, "closeAll");
    const runtime = await createBenchRuntime(root, settings);
    try {
      const single = await runtime.single!({
        sourceId: "gateway.search:bench-disabled",
        query: "q",
        categories: "bench-disabled",
      });
      expect(single.ok).toBe(true);
      const probe = await readPluginProbe(entryPath);
      expect(probe.probe.calls).toEqual([
        { query: "q", hasIndex: false, hasCache: false, hasHttp: true, hasFiles: true },
      ]);
      expect(existsSync(join(root, "data", "plugin-index.sqlite"))).toBe(false);
      expect(existsSync(join(root, "data", "plugin-cache.sqlite"))).toBe(false);
    } finally {
      await runtime.close();
    }
    await runtime.close();
    expect(closeAll).toHaveBeenCalledTimes(1);
  });

  it("plugin_index 关闭时向量探针仍成功但不注入索引、不建库且普通路径可用", async () => {
    const root = makeRoot();
    const baseUrl = await startServer();
    const entryPath = installPlugin(
      root,
      "bench-disabled",
      disabledPluginEntry(),
      ["cache", "index", "http", "files"],
    );
    const settings = makeConfig(root, baseUrl, {
      plugin_cache: { enabled: true },
      plugin_index: { enabled: false },
      browser: { enabled: false },
    });
    const runtime = await createBenchRuntime(root, settings);
    try {
      expect(runtime.status.dependencies.embedding).toMatchObject({
        enabledActual: true,
        probed: true,
        probeOk: true,
      });
      const single = await runtime.single!({
        sourceId: "gateway.search:bench-disabled",
        query: "q",
        categories: "bench-disabled",
      });
      expect(single.ok).toBe(true);
      const probe = await readPluginProbe(entryPath);
      expect(probe.probe.calls).toEqual([
        { query: "q", hasIndex: false, hasCache: true, hasHttp: true, hasFiles: true },
      ]);
      expect(existsSync(join(root, "data", "plugin-index.sqlite"))).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it("embedding 探针失败时禁用索引并保留普通路径，不泄露密钥或本地路径", async () => {
    const root = makeRoot();
    const baseUrl = "http://127.0.0.1:1";
    const entryPath = installPlugin(
      root,
      "bench-disabled",
      disabledPluginEntry(),
      ["cache", "index", "http", "files"],
    );
    const settings = makeConfig(root, baseUrl, {
      plugin_cache: { enabled: true },
      browser: { enabled: false },
      embedding: { timeout_ms: 300 },
    });
    const logger = createSilentLogger();
    const messages: string[] = [];
    logger.info = (message) => messages.push(`info:${message}`);
    logger.warn = (message) => messages.push(`warn:${message}`);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const secrets = makeSecrets({ embedding: { api_key: "fixture-embed-secret" } });
    const runtime = await createFormalRuntimeFactory().create({
      loaded: {
        settings,
        secrets,
        warnings: [`secrets.yaml 权限过宽: ${join(root, "secrets.yaml")}`],
        configPath: "",
        secretsPath: "",
      },
      settings,
      secrets,
      logger,
      overrides: applyOverrides(settings, {}).applied,
      runDir: root,
      metricsSink() {},
    });
    try {
      expect(runtime.status.dependencies.embedding).toMatchObject({
        enabledActual: false,
        probed: true,
        probeOk: false,
      });
      expect(runtime.status.warnings.join("\n")).toContain("embedding 初始化失败");
      const single = await runtime.single!({
        sourceId: "gateway.search:bench-disabled",
        query: "q",
        categories: "bench-disabled",
      });
      expect(single.ok).toBe(true);
      const probe = await readPluginProbe(entryPath);
      expect(probe.probe.calls).toEqual([
        { query: "q", hasIndex: false, hasCache: true, hasHttp: true, hasFiles: true },
      ]);
      expect(existsSync(join(root, "data", "plugin-index.sqlite"))).toBe(false);
      const text = [
        messages.join("\n"),
        runtime.status.warnings.join("\n"),
        runtime.status.dependencies.embedding?.detail ?? "",
      ].join("\n");
      expect(text).not.toContain(root);
      expect(text).not.toContain("fixture-embed-secret");
    } finally {
      await runtime.close();
    }
  });

  it("IPv6 网关主机下载地址带方括号，通配地址回落回环", () => {
    const root = makeRoot();
    const ipv6 = makeConfig(root, "http://127.0.0.1:1", { gateway: { host: "::1", port: 4321 } });
    const wildcard = makeConfig(root, "http://127.0.0.1:1", { gateway: { host: "::", port: 4321 } });
    expect(filesBaseUrl(ipv6.gateway)).toBe("http://[::1]:4321");
    expect(filesBaseUrl(wildcard.gateway)).toBe("http://127.0.0.1:4321");
  });

  it("反图请求内经 request-plan 授权读取本地图片且拒绝未授权引用", async () => {
    const root = makeRoot();
    const settings = makeConfig(root, "http://127.0.0.1:1", {
      embedding: { enabled: false },
      plugin_index: { enabled: false },
      browser: { enabled: false },
      search: {
        reverse_image: {
          enabled: true,
          category: "search_by_image",
          sources: ["bench-reverse"],
        },
      },
    });
    const store = new FetchStore(
      settings.fetch.download_dir,
      settings.fetch.download_ttl_ms,
      settings.fetch.download_max_total_bytes,
    );
    const bytes = Buffer.from("reverse-image-bytes");
    const file = store.put(bytes, { contentType: "image/png", sourceUrl: "" });
    const other = store.put(Buffer.from("other-image"), { contentType: "image/png", sourceUrl: "" });
    const entryPath = installPlugin(
      root,
      "bench-reverse",
      reversePluginEntry(`file@${other.id}`),
      undefined,
      "reverse_image",
    );
    const runtime = await createBenchRuntime(root, settings);
    try {
      const outcome = await runtime.search({
        query: `file@${file.id}`,
        categories: "search_by_image",
      });
      expect(outcome.ok).toBe(true);
      const probe = await readPluginProbe(entryPath);
      expect(probe.probe.calls).toEqual([
        expect.objectContaining({
          query: `file@${file.id}`,
          categories: ["search_by_image"],
          meta: expect.objectContaining({ ref: `file@${file.id}`, contentType: "image/png", size: bytes.length }),
          other: undefined,
          bytes: "reverse-image-bytes",
        }),
      ]);
    } finally {
      await runtime.close();
    }
  });
});
