import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { allProviders, resetExternalEngineProvidersForTests } from "../../src/engines/registry.js";
import {
  ExtensionLoader,
  type LoadExtensionsOptions,
} from "../../src/extensions/loader.js";
import { parseManifest, type ExtensionManifest } from "../../src/extensions/manifest.js";
import type { ObjectPlugin } from "../../src/extensions/objects.js";
import { AdapterError } from "../../src/extensions/repository/index.js";
import {
  createAdapterRuntime,
  ensureAdapterLoaded,
  type AdapterRuntime,
} from "../../src/extensions/runtime.js";
import type { AdapterReceipt, PersistedAdapter } from "../../src/extensions/adapter-install.js";
import { createFetchProviderRegistry, type FetchProviderRegistry } from "../../src/fetch/plugins/index.js";
import { createSilentLogger } from "../helpers/logger.js";
import { defaultSecrets, defaultSettings } from "../../src/settings/index.js";
import { createRuntimeSearchService } from "../../src/search/runtime-service.js";
import { startMcpHttpFixture } from "../helpers/stateless-loopback.js";
import { searchCapabilityCatalog } from "../../src/capabilities/tool.js";

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];
const TEST_ENV_NAMES = [
  "ASG_ADAPTER_OVERRIDE_TOKEN",
  "ASG_ADAPTER_DIRECT_TOKEN",
  "ASG_ADAPTER_OLD_TOKEN",
  "ASG_ADAPTER_MISSING_TRANSPORT_ENV",
] as const;

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asg-adapter-runtime-"));
  roots.push(root);
  return root;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

interface TestPackage {
  id: string;
  provides?: Array<"search" | "fetch">;
  objects?: string[];
  entry: string;
  privateYaml?: string;
  requires?: { commands?: string[]; credentials?: string[] };
  configSchema?: Record<string, unknown>;
}

function privateYamlFor(pkg: TestPackage, sourceKey = "shared_source"): string {
  return [
    "search:",
    "  sources:",
    `    ${sourceKey}:`,
    "      type: mcp",
    "      adapter_only: true",
    "      tool: echo",
    "      transport:",
    "        type: stdio",
    "        command: /bin/true",
    "extensions:",
    `  ${pkg.id}:`,
    "    mcp_sources:",
    `      - ${sourceKey}`,
    "",
  ].join("\n");
}

function capabilitiesFor(pkg: TestPackage): unknown[] {
  const provides = pkg.provides ?? ["fetch"];
  const capabilities: unknown[] = [];
  if (provides.includes("search")) {
    capabilities.push({
      tool: "search",
      sourceId: `gateway.search:${pkg.id}`,
      capability: { category: "dynnews", requiresQuery: true },
    });
  }
  if (provides.includes("fetch")) {
    capabilities.push({
      tool: "fetch",
      sourceId: pkg.id,
      capability: { name: "page" },
    });
  }
  if (pkg.objects !== undefined && pkg.objects.length > 0) {
    capabilities.push({
      tool: "object",
      sourceId: pkg.id,
      capability: { type: pkg.objects[0], searchable: true },
    });
  }
  return capabilities;
}

function manifestObject(pkg: TestPackage): Record<string, unknown> {
  const provides = pkg.provides ?? ["fetch"];
  return {
    id: pkg.id,
    name: `Demo ${pkg.id}`,
    version: "1.0.0",
    api_version: 2,
    provides,
    entry: "index.mjs",
    services: ["mcp"],
    ...(pkg.configSchema !== undefined ? { config_schema: pkg.configSchema } : {}),
    ...(pkg.objects !== undefined
      ? {
          objects: pkg.objects.map((type) => ({
            type,
            schema: { type: "object", properties: {} },
          })),
        }
      : {}),
  };
}

function writePackage(repoDir: string, pkg: TestPackage): Record<string, unknown> {
  const dir = path.join(repoDir, "adapters", pkg.id);
  fs.mkdirSync(dir, { recursive: true });
  const manifestText = JSON.stringify(manifestObject(pkg));
  const gatewayText = pkg.privateYaml ?? privateYamlFor(pkg);
  const requires = {
    commands: pkg.requires?.commands ?? [],
    credentials: pkg.requires?.credentials ?? [],
  };
  const adapterText = JSON.stringify({
    schema_version: 1,
    id: pkg.id,
    version: "1.0.0",
    kind: "extension",
    gateway_min: "0.6.2",
    requires,
    files: {
      "asg-extension.json": sha256(manifestText),
      "index.mjs": sha256(pkg.entry),
      "gateway.yaml": sha256(gatewayText),
    },
  });
  fs.writeFileSync(path.join(dir, "asg-extension.json"), manifestText, "utf8");
  fs.writeFileSync(path.join(dir, "index.mjs"), pkg.entry, "utf8");
  fs.writeFileSync(path.join(dir, "gateway.yaml"), gatewayText, "utf8");
  fs.writeFileSync(path.join(dir, "adapter.json"), adapterText, "utf8");
  return {
    adapterId: pkg.id,
    platforms: ["demo"],
    objects: pkg.objects ?? [],
    status: "passed",
    version: "1.0.0",
    name: `Demo ${pkg.id}`,
    gatewayMin: "0.6.2",
    packageSha256: sha256(adapterText),
    requires,
    capabilities: capabilitiesFor(pkg),
  };
}

function setupRepo(root: string, packages: TestPackage[]): string {
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(path.join(repoDir, "catalog"), { recursive: true });
  const entries = packages.map((pkg) => writePackage(repoDir, pkg));
  fs.writeFileSync(
    path.join(repoDir, "repository.json"),
    JSON.stringify({ schema_version: 1, name: "Test Repo", catalog: "catalog/index.json" }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "catalog", "index.json"),
    JSON.stringify(entries),
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "repositories.yaml"),
    [
      "version: 1",
      "repositories:",
      "  local:",
      "    type: local",
      `    path: ${JSON.stringify(repoDir)}`,
      "    enabled: true",
      "",
    ].join("\n"),
    "utf8",
  );
  return repoDir;
}

interface RuntimeTestOptions {
  extensionConfig?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  importModule?: LoadExtensionsOptions["importModule"];
}

function loaderOptions(options: RuntimeTestOptions): LoadExtensionsOptions {
  return {
    ...(options.extensionConfig !== undefined ? { extensionConfig: options.extensionConfig } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.importModule !== undefined ? { importModule: options.importModule } : {}),
  };
}

function runtimeFor(
  root: string,
  options: RuntimeTestOptions = {},
): { loader: ExtensionLoader; registry: FetchProviderRegistry; runtime: AdapterRuntime } {
  const loader = new ExtensionLoader(root, loaderOptions(options));
  const registry = createFetchProviderRegistry([]);
  return { loader, registry, runtime: createAdapterRuntime({ root, loader, fetchRegistry: registry }) };
}

async function loadBeforeInstall(
  root: string,
  options: RuntimeTestOptions = {},
): Promise<{ loader: ExtensionLoader; registry: FetchProviderRegistry; runtime: AdapterRuntime }> {
  const context = runtimeFor(root, options);
  await context.loader.scan();
  return context;
}

function envWithout(...names: string[]): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of names) delete env[name];
  return env;
}

function privateTransportYaml(
  id: string,
  transport: Record<string, unknown>,
  sourceKey = "private_upstream",
): string {
  return stringifyYaml({
    search: {
      sources: {
        [sourceKey]: {
          type: "mcp",
          adapter_only: true,
          tool: "lookup",
          transport,
          timeout_ms: 5000,
        },
      },
    },
    extensions: { [id]: { mcp_sources: [sourceKey] } },
  });
}

function categoryFor(id: string): string {
  return `cat_${id.replace(/[^a-zA-Z0-9]/g, "_")}`;
}
function mixedAdapterEntry(id: string, counterKey?: string): string {
  const markCall = counterKey
    ? `globalThis[${JSON.stringify(counterKey)}] = (globalThis[${JSON.stringify(counterKey)}] ?? 0) + 1;`
    : "";
  const reset = counterKey ? `globalThis[${JSON.stringify(counterKey)}] = 0;` : "";
  return [
    reset,
    "export const fetch = {",
    "  platform: 'demo',",
    "  capabilities: [{ name: 'page' }],",
    "  match: () => true,",
    "  async fetch() { return { ok: true, status: 200, contentType: 'text/plain', bytes: Buffer.from('ok') }; },",
    "};",
    "export const engine = {",
    `  id: 'gateway.search:${id}',`,
    "  group: 'gateway.search',",
    `  name: '${id}',`,
    "  kind: 'gateway',",
    `  displayName: '${id}',`,
    `  capabilities: () => [{ category: '${categoryFor(id)}', own: true, requiresQuery: true }],`,
    "  available: () => true,",
    "  runtime: {",
    "    kind: 'search',",
    `    async search() { ${markCall} return { ok: true, results: [{ ref: 'web@https://example.com/u', text: 'should not run' }], latencyMs: 0 }; },`,
    "  },",
    "};",
    "export const resolve = async () => ({ type: 'note', data: {} });",
    "",
  ].join("\n");
}

function localDiscoverRow(
  result: Awaited<ReturnType<typeof searchCapabilityCatalog>>,
  tool: "search" | "fetch" | "object",
  sourceId: string,
) {
  const item = result.structuredContent.results.find(
    (entry) => entry.tool === tool && entry.sourceId === sourceId,
  );
  expect(item).toBeDefined();
  expect(Object.keys(item!).sort()).toEqual([
    "available", "capability", "displayName", "sourceId", "tool",
  ]);
  return item!;
}

function mcpSearchEntry(id: string): string {
  const category = categoryFor(id);
  return [
    "const PRIVATE_SOURCE = 'private_upstream';",
    "export const engine = {",
    `  id: 'gateway.search:${id}',`,
    "  group: 'gateway.search',",
    `  name: '${id}',`,
    "  kind: 'gateway',",
    `  displayName: '${id}',`,
    `  capabilities: () => [{ category: '${category}', own: true, requiresQuery: true }],`,
    "  available: () => true,",
    "  runtime: {",
    "    kind: 'search',",
    "    async search(query, _options, ctx) {",
    "      const result = await ctx.mcp.call(PRIVATE_SOURCE, { q: query });",
    "      const hits = result?.structuredContent?.hits;",
    "      const results = Array.isArray(hits) ? hits.map((hit, index) => ({",
    "        ref: `web@https://example.com/${index}`,",
    "        text: String(hit.summary ?? hit.url ?? ''),",
    "        score: 0.9,",
    "      })) : [];",
    "      return { ok: true, latencyMs: 1, results };",
    "    },",
    "  },",
    "};",
    "",
  ].join("\n");
}

interface HeaderForwardProxy {
  url: string;
  headers: IncomingHttpHeaders[];
  close(): Promise<void>;
}

function forwardedHeadersOf(req: {
  headers: IncomingHttpHeaders;
}): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || ["host", "connection", "content-length"].includes(name)) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, value);
  }
  return headers;
}

async function forwardToTarget(
  req: IncomingMessage,
  res: ServerResponse,
  targetUrl: string,
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const upstream = await fetch(targetUrl, {
    method: req.method,
    headers: forwardedHeadersOf(req),
    ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
  });
  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.delete("content-encoding");
  responseHeaders.delete("content-length");
  res.writeHead(upstream.status, Object.fromEntries(responseHeaders.entries()));
  res.end(Buffer.from(await upstream.arrayBuffer()));
}

async function startHeaderForwardProxy(targetUrl: string): Promise<HeaderForwardProxy> {
  const headers: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    headers.push({ ...req.headers });
    void forwardToTarget(req, res, targetUrl).catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    headers,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    },
  };
}

async function expectInMemorySearchAndResolve(
  searchService: ReturnType<typeof createRuntimeSearchService>,
  objectPlugin: ObjectPlugin,
  registry: FetchProviderRegistry,
): Promise<void> {
  const params = {
    query: "dyn",
    engines: "gateway.search:dyn-adapter",
    categories: "dynnews",
    numResults: 1,
  };
  const outcome = await searchService.search(params);
  expect(outcome.ok).toBe(true);
  expect(outcome.results?.[0]?.text).toContain("dyn hit");
  const resolved = await objectPlugin.resolve("note=1");
  expect(resolved.type).toBe("note");
  expect(registry.find(new URL("https://dyn.example/after"), {})?.id).toBe("dyn-adapter");
}

function fetchEntry(id: string, hostname: string): string {
  return [
    "export const fetch = {",
    '  platform: "demo",',
    '  capabilities: [{ name: "page" }],',
    `  match: (url) => url.hostname === ${JSON.stringify(hostname)},`,
    '  async fetch() { return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from("ok") }; },',
    "};",
    "",
  ].join("\n");
}

const DYN_ENTRY = [
  'export const fetch = {',
  '  platform: "demo",',
  '  capabilities: [{ name: "page" }],',
  '  match: (url) => url.hostname === "dyn.example",',
  '  async fetch() { return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from("ok") }; },',
  "};",
  "export const engine = {",
  '  id: "gateway.search:dyn-adapter",',
  '  group: "gateway.search",',
  '  name: "dyn-adapter",',
  '  kind: "gateway",',
  '  displayName: "Dyn",',
  "  capabilities: () => [{ category: 'dynnews', own: true, requiresQuery: true }],",
  "  available: () => true,",
  "  runtime: {",
  '    kind: "search",',
  '    search: async () => ({ ok: true, results: [{ ref: "web@https://example.com/dyn", text: "dyn hit" }], latencyMs: 0 }),',
  "  },",
  "};",
  "export const resolve = async (address) => ({ type: 'note', data: { value: address } });",
  "",
].join("\n");

const SHARED_ENGINE_ENTRY = [
  "export const fetch = {",
  '  platform: "demo",',
  "  capabilities: [{ name: 'page' }],",
  "  match: (url) => url.hostname === 'shared.example',",
  '  async fetch() { return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from("ok") }; },',
  "};",
  "export const engine = {",
  '  id: "gateway.search:shared",',
  '  group: "gateway.search",',
  '  name: "shared",',
  '  kind: "gateway",',
  "  capabilities: () => [{ category: 'shared_cat', own: true, requiresQuery: true }],",
  "  available: () => true,",
  "  runtime: { kind: 'search', search: async () => ({ ok: true, results: [], latencyMs: 0 }) },",
  "};",
  "",
].join("\n");

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  resetExternalEngineProvidersForTests();
  delete process.env.ASG_ADAPTER_MISSING_CREDENTIAL;
  for (const name of TEST_ENV_NAMES) delete process.env[name];
  delete (globalThis as Record<string, unknown>).__asgUnavailableEngineCalls;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("AdapterRuntime 动态安装与可见性", () => {
  it("严格返回安装字典，并让既有对象表、搜索与抓取注册表立即可见新能力", async () => {
    const root = tempRoot();
    setupRepo(root, [
      { id: "dyn-adapter", provides: ["search", "fetch"], objects: ["note"], entry: DYN_ENTRY },
    ]);
    const { loader, registry, runtime } = await loadBeforeInstall(root);
    const objectsRef = loader.result.objects;
    const searchService = createRuntimeSearchService(
      defaultSettings(),
      defaultSecrets(),
      createSilentLogger(),
      { objectPlugins: objectsRef },
    );

    const ack = await runtime.install("local:dyn-adapter");
    expect(Object.keys(ack).sort()).toEqual([
      "available", "changed", "id", "installed", "loaded", "packageSha256", "repository", "version",
    ]);
    expect(ack).toMatchObject({
      id: "dyn-adapter",
      repository: "local",
      version: "1.0.0",
      installed: true,
      loaded: true,
      available: true,
      changed: true,
    });
    expect(typeof ack.packageSha256).toBe("string");
    expect(runtime.loaded.get("dyn-adapter")).toMatchObject({ available: true });
    expect(objectsRef.has("dyn-adapter")).toBe(true);
    expect(loader.result.objects.get("dyn-adapter")?.objects[0]?.type).toBe("note");
    expect(registry.find(new URL("https://dyn.example/a"), {})?.id).toBe("dyn-adapter");
    expect(allProviders().some((provider) => provider.id === "gateway.search:dyn-adapter")).toBe(true);

    const outcome = await searchService.search({
      query: "dyn",
      engines: "gateway.search:dyn-adapter",
      categories: "dynnews",
      numResults: 1,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.results?.[0]?.text).toContain("dyn hit");

    const objectPlugin = objectsRef.get("dyn-adapter");
    expect(objectPlugin).toBeDefined();
    fs.rmSync(path.join(root, "repo"), { recursive: true, force: true });
    fs.rmSync(path.join(root, "repositories.yaml"), { force: true });
    fs.renameSync(
      path.join(root, "data", "extensions"),
      path.join(root, "data", "extensions-hidden"),
    );
    await expectInMemorySearchAndResolve(searchService, objectPlugin!, registry);
  });

  it("缺少命令/凭据/必要配置仍加载，返回 available=false 与三数组 missing", async () => {
    const root = tempRoot();
    setupRepo(root, [
      {
        id: "needs-deps",
        entry: fetchEntry("needs-deps", "needs.example"),
        requires: {
          commands: ["asg-definitely-missing-command"],
          credentials: ["ASG_ADAPTER_MISSING_CREDENTIAL"],
        },
      },
      {
        id: "needs-config",
        entry: fetchEntry("needs-config", "config.example"),
        configSchema: {
          type: "object",
          properties: { endpoint: { type: "string" } },
          required: ["endpoint"],
        },
      },
    ]);
    delete process.env.ASG_ADAPTER_MISSING_CREDENTIAL;
    const { runtime } = await loadBeforeInstall(root);

    const depsAck = await runtime.install("local:needs-deps");
    expect(depsAck.available).toBe(false);
    expect(depsAck.missing).toEqual({
      commands: ["asg-definitely-missing-command"],
      credentials: ["ASG_ADAPTER_MISSING_CREDENTIAL"],
      configuration: [],
    });
    expect(runtime.loaded.get("needs-deps")?.available).toBe(false);

    const configAck = await runtime.install("local:needs-config");
    expect(configAck.available).toBe(false);
    expect(configAck.missing).toMatchObject({
      commands: [],
      credentials: [],
      configuration: ["extensions.needs-config.config.endpoint"],
    });
  });
});

describe("AdapterRuntime 冲突与失败完整性", () => {
  it("注册前冲突检查拒绝同一搜索源 ID，且不留下半注册状态而保留磁盘安装", async () => {
    const root = tempRoot();
    setupRepo(root, [
      { id: "engine-alpha", provides: ["search", "fetch"], entry: SHARED_ENGINE_ENTRY },
      { id: "engine-beta", provides: ["search", "fetch"], entry: SHARED_ENGINE_ENTRY },
    ]);
    const { loader, registry, runtime } = await loadBeforeInstall(root);
    await runtime.install("local:engine-alpha");
    expect(registry.list().map((item) => item.id)).toEqual(["engine-alpha"]);

    const error = await runtime.install("local:engine-beta").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).code).toBe("ADAPTER_CONFLICT");
    expect(loader.result.engines).toHaveLength(1);
    expect(registry.list().map((item) => item.id)).toEqual(["engine-alpha"]);
    expect(runtime.loaded.has("engine-beta")).toBe(false);
    expect(fs.existsSync(path.join(root, "data", "extensions", "engine-beta"))).toBe(true);
  });

  it("入口导入失败抛 ADAPTER_LOAD_FAILED，磁盘安装保留且无部分注册", async () => {
    const root = tempRoot();
    setupRepo(root, [
      {
        id: "broken-import",
        provides: ["search", "fetch"],
        entry: 'throw new Error("导入即失败");\n',
      },
    ]);
    const { loader, registry, runtime } = await loadBeforeInstall(root);
    const error = await runtime.install("local:broken-import").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).code).toBe("ADAPTER_LOAD_FAILED");
    expect(loader.result.fetch).toEqual([]);
    expect(loader.result.engines).toEqual([]);
    expect(registry.list()).toEqual([]);
    expect(runtime.loaded.has("broken-import")).toBe(false);
    expect(fs.existsSync(path.join(root, "data", "extensions", "broken-import"))).toBe(true);
  });
});

describe("私有 MCP 配置与作用域", () => {
  it("不同适配器同名私有来源互不冲突，且 ctx.mcp 只允许 mcp_sources 白名单", async () => {
    const root = tempRoot();
    const denyEntry = [
      "export const engine = {",
      '  id: "gateway.search:mcp-deny",',
      '  group: "gateway.search",',
      '  name: "mcp-deny",',
      '  kind: "gateway",',
      "  capabilities: () => [{ category: 'mcp_scope', own: true, requiresQuery: true }],",
      "  available: () => true,",
      "  runtime: {",
      '    kind: "search",',
      "    search: async (_q, _o, ctx) => {",
      '      try { await ctx.mcp.call("other_source", {}); }',
      '      catch (error) { return { ok: false, error: { kind: "api", message: String(error.code) }, latencyMs: 0 }; }',
      '      return { ok: true, results: [], latencyMs: 0 };',
      "    },",
      "  },",
      "};",
      "",
    ].join("\n");
    const denyYaml = [
      "search:",
      "  sources:",
      "    allowed_source:",
      "      type: mcp",
      "      adapter_only: true",
      "      tool: echo",
      "      transport:",
      "        type: stdio",
      "        command: /bin/true",
      "    other_source:",
      "      type: mcp",
      "      adapter_only: true",
      "      tool: echo",
      "      transport:",
      "        type: stdio",
      "        command: /bin/true",
      "extensions:",
      "  mcp-deny:",
      "    mcp_sources:",
      "      - allowed_source",
      "",
    ].join("\n");
    setupRepo(root, [
      { id: "scope-one", entry: fetchEntry("scope-one", "one.example") },
      { id: "scope-two", entry: fetchEntry("scope-two", "two.example") },
      {
        id: "mcp-deny",
        provides: ["search"],
        entry: denyEntry,
        privateYaml: denyYaml,
      },
    ]);
    const { loader, runtime } = await loadBeforeInstall(root);
    await runtime.install("local:scope-one");
    await runtime.install("local:scope-two");
    await runtime.install("local:mcp-deny");
    expect(runtime.loaded.has("scope-one")).toBe(true);
    expect(runtime.loaded.has("scope-two")).toBe(true);

    const engine = loader.result.engines.find((item) => item.id === "gateway.search:mcp-deny");
    expect(engine).toBeDefined();
    const result = await engine!.runtime!.search(
      "q",
      { categories: ["mcp_scope"], recallLimit: 1, signal: new AbortController().signal },
      { config: {}, secrets: {} },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain("MCP_SOURCE_DENIED");
  });

  it("用户 bindings 未知来源在导入前报 ADAPTER_CONFIG_INVALID，且不注册该适配器", async () => {
    const root = tempRoot();
    setupRepo(root, [{ id: "bind-check", entry: fetchEntry("bind-check", "bind.example") }]);
    let imports = 0;
    const { loader, registry, runtime } = await loadBeforeInstall(root, {
      extensionConfig: {
        "bind-check": {
          bindings: {
            not_declared: {
              transport: { type: "stdio", command: "/bin/true" },
            },
          },
        },
      },
      importModule: async (url) => {
        imports += 1;
        return import(url);
      },
    });
    const error = await runtime.install("local:bind-check").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).code).toBe("ADAPTER_CONFIG_INVALID");
    expect(imports).toBe(0);
    expect(loader.result.fetch).toEqual([]);
    expect(registry.list()).toEqual([]);
    expect(runtime.loaded.has("bind-check")).toBe(false);
  });
});

describe("正式 loader 启动校验收据与 single-flight", () => {
  it("新宿主启动通过同一 loader 读取有效收据，损坏文件按完整性失败跳过", async () => {
    const root = tempRoot();
    setupRepo(root, [{ id: "persisted-one", entry: fetchEntry("persisted-one", "persist.example") }]);
    const first = await loadBeforeInstall(root);
    await first.runtime.install("local:persisted-one");

    const secondLoader = new ExtensionLoader(root);
    const second = await secondLoader.scan();
    expect(second.errors).toEqual([]);
    expect(secondLoader.loadedAdapters.has("persisted-one")).toBe(true);
    expect(second.fetch.map((item) => item.id)).toEqual(["persisted-one"]);
    const secondRuntime = createAdapterRuntime({ root, loader: secondLoader });
    expect(secondRuntime.loaded.get("persisted-one")).toMatchObject({
      available: true,
      receipt: { id: "persisted-one", version: "1.0.0" },
    });

    const entryPath = path.join(root, "data", "extensions", "persisted-one", "index.mjs");
    fs.writeFileSync(entryPath, `${fs.readFileSync(entryPath, "utf8")}\n// tampered\n`, "utf8");
    const thirdLoader = new ExtensionLoader(root);
    const third = await thirdLoader.scan();
    expect(third.fetch).toEqual([]);
    expect(third.errors).toHaveLength(1);
    expect(third.errors[0]).toMatchObject({
      id: "persisted-one",
      error: expect.stringContaining("摘要"),
    });
    expect(thirdLoader.loadedAdapters.has("persisted-one")).toBe(false);
  });

  it("同包并发加载合并为一次，导入失败无部分注册，已加载不同摘要报冲突", async () => {
    const root = tempRoot();
    const dir = path.join(root, "data", "extensions", "single-adapter");
    fs.mkdirSync(dir, { recursive: true });
    const manifest = parseManifest(
      JSON.stringify({
        id: "single-adapter",
        name: "Single",
        version: "1.0.0",
        api_version: 2,
        provides: ["search", "fetch"],
        entry: "index.mjs",
        services: ["mcp"],
      }),
    );
    const gatewayText = privateYamlFor({ id: "single-adapter", entry: "" });
    fs.writeFileSync(path.join(dir, "gateway.yaml"), gatewayText, "utf8");
    const receipt: AdapterReceipt = {
      schemaVersion: 1,
      id: "single-adapter",
      version: "1.0.0",
      repository: "local",
      origin: { type: "local", path: "/tmp/repo" },
      revision: "a".repeat(64),
      packageSha256: "b".repeat(64),
      installedAt: "2026-12-21T00:00:00Z",
    };
    const persisted: PersistedAdapter = {
      receipt,
      dir,
      manifest,
      requires: { commands: [], credentials: [] },
      changed: true,
    };
    let imports = 0;
    const loader = new ExtensionLoader(root, {
      importModule: async () => {
        imports += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return {
          fetch: { match: () => true, async fetch() { return { ok: true }; } },
          engine: {
            id: "gateway.search:single",
            group: "gateway.search",
            name: "single",
            kind: "gateway",
            capabilities: () => [{ category: "single_cat", own: true, requiresQuery: true }],
            available: () => true,
            runtime: { kind: "search", search: async () => ({ ok: true, results: [], latencyMs: 0 }) },
          },
        };
      },
    });
    const registry = createFetchProviderRegistry([]);
    const runtime = createAdapterRuntime({ root, loader, fetchRegistry: registry });
    const [first, second] = await Promise.all([
      ensureAdapterLoaded(runtime, persisted),
      ensureAdapterLoaded(runtime, persisted),
    ]);
    expect(imports).toBe(1);
    expect(first).toBe(second);
    expect(loader.result.fetch).toHaveLength(1);
    expect(registry.list()).toHaveLength(1);

    const changedReceipt = { ...receipt, packageSha256: "c".repeat(64) };
    const conflict = await ensureAdapterLoaded(runtime, { ...persisted, receipt: changedReceipt })
      .catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(AdapterError);
    expect((conflict as AdapterError).code).toBe("ADAPTER_CONFLICT");
    expect(loader.result.fetch).toHaveLength(1);

    const failedDir = path.join(root, "data", "extensions", "failed-load");
    fs.mkdirSync(failedDir, { recursive: true });
    const failedManifest: ExtensionManifest = parseManifest(
      JSON.stringify({
        id: "failed-load",
        name: "Failed",
        version: "1.0.0",
        api_version: 2,
        provides: ["search", "fetch"],
        entry: "index.mjs",
        services: ["mcp"],
      }),
    );
    fs.writeFileSync(
      path.join(failedDir, "gateway.yaml"),
      privateYamlFor({ id: "failed-load", entry: "" }),
      "utf8",
    );
    const failingLoader = new ExtensionLoader(root, {
      importModule: async () => {
        throw new Error("async boom");
      },
    });
    const failingRuntime = createAdapterRuntime({ root, loader: failingLoader });
    const failure = await ensureAdapterLoaded(failingRuntime, {
      receipt: { ...receipt, id: "failed-load", packageSha256: "d".repeat(64) },
      dir: failedDir,
      manifest: failedManifest,
      requires: { commands: [], credentials: [] },
      changed: true,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AdapterError);
    expect((failure as AdapterError).code).toBe("ADAPTER_LOAD_FAILED");
    expect(failingLoader.result.fetch).toEqual([]);
    expect(failingLoader.result.engines).toEqual([]);
    expect(failingLoader.result.objects.size).toBe(0);
    expect(failingRuntime.loaded.has("failed-load")).toBe(false);
  });
});

describe("生效 transport 的依赖检测与覆盖", () => {
  it("覆盖替换旧命令与 env 占位，缺失命令按生效 transport 报告", async () => {
    const root = tempRoot();
    const oldCommandYaml = privateTransportYaml("cmd-override", {
      type: "stdio",
      command: "asg-old-missing-command",
      env: { TOKEN: "env:ASG_ADAPTER_MISSING_TRANSPORT_ENV" },
    });
    const missingCommandYaml = privateTransportYaml("cmd-missing", {
      type: "stdio",
      command: "asg-old-missing-command",
    });
    setupRepo(root, [
      {
        id: "cmd-override",
        entry: fetchEntry("cmd-override", "cmd-override.example"),
        privateYaml: oldCommandYaml,
        requires: {
          commands: ["asg-old-missing-command"],
          credentials: ["ASG_ADAPTER_MISSING_TRANSPORT_ENV"],
        },
      },
      {
        id: "cmd-missing",
        entry: fetchEntry("cmd-missing", "cmd-missing.example"),
        privateYaml: missingCommandYaml,
        requires: { commands: ["asg-old-missing-command"], credentials: [] },
      },
    ]);
    const { runtime } = await loadBeforeInstall(root, {
      env: envWithout("ASG_ADAPTER_MISSING_TRANSPORT_ENV"),
      extensionConfig: {
        "cmd-override": {
          bindings: {
            private_upstream: { transport: { type: "stdio", command: process.execPath } },
          },
        },
        "cmd-missing": {
          bindings: {
            private_upstream: {
              transport: { type: "stdio", command: "/path/to/missing-python" },
            },
          },
        },
      },
    });
    const okAck = await runtime.install("local:cmd-override");
    expect(okAck).toMatchObject({ available: true, loaded: true });
    expect(okAck).not.toHaveProperty("missing");

    const badAck = await runtime.install("local:cmd-missing");
    expect(badAck.available).toBe(false);
    expect(badAck.missing).toEqual({
      commands: ["/path/to/missing-python"],
      credentials: [],
      configuration: [],
    });
  });

  it("包内 env 占位缺失计入 credentials，/path/to/... 必要配置计入 configuration", async () => {
    const root = tempRoot();
    setupRepo(root, [
      {
        id: "env-placeholder",
        entry: fetchEntry("env-placeholder", "env-placeholder.example"),
        privateYaml: privateTransportYaml("env-placeholder", {
          type: "stdio",
          command: process.execPath,
          env: { TOKEN: "env:ASG_ADAPTER_MISSING_TRANSPORT_ENV" },
        }),
        requires: { credentials: ["ASG_ADAPTER_MISSING_TRANSPORT_ENV"] },
      },
      {
        id: "config-placeholder",
        entry: fetchEntry("config-placeholder", "config-placeholder.example"),
        configSchema: {
          type: "object",
          properties: { endpoint: { type: "string" } },
          required: ["endpoint"],
        },
      },
    ]);
    const { runtime } = await loadBeforeInstall(root, {
      env: envWithout("ASG_ADAPTER_MISSING_TRANSPORT_ENV"),
      extensionConfig: {
        "config-placeholder": {
          config: { endpoint: "/path/to/mcp_server.py" },
        },
      },
    });
    const envAck = await runtime.install("local:env-placeholder");
    expect(envAck.available).toBe(false);
    expect(envAck.missing).toEqual({
      commands: [],
      credentials: ["ASG_ADAPTER_MISSING_TRANSPORT_ENV"],
      configuration: [],
    });

    const configAck = await runtime.install("local:config-placeholder");
    expect(configAck.available).toBe(false);
    expect(configAck.missing).toMatchObject({
      commands: [],
      credentials: [],
      configuration: ["extensions.config-placeholder.config.endpoint"],
    });
  });

  it("引擎声明的必要配置为 /path/to/... 占位时计入 configuration", async () => {
    const root = tempRoot();
    const entry = [
      "export const engine = {",
      "  id: 'gateway.search:engine-config-placeholder',",
      "  group: 'gateway.search',",
      "  name: 'engine-config-placeholder',",
      "  kind: 'gateway',",
      "  requiresV2: ['config:extensions.engine-config-placeholder.config.server_path'],",
      "  capabilities: () => [{ category: 'dynnews', own: true, requiresQuery: true }],",
      "  available: () => true,",
      "  runtime: { kind: 'search', async search() { return { ok: true, results: [], latencyMs: 0 }; } },",
      "};",
      "",
    ].join("\n");
    setupRepo(root, [
      {
        id: "engine-config-placeholder",
        provides: ["search"],
        entry,
      },
    ]);
    const { runtime } = await loadBeforeInstall(root, {
      extensionConfig: {
        "engine-config-placeholder": {
          config: { server_path: "/path/to/mcp_server.py" },
        },
      },
    });
    const ack = await runtime.install("local:engine-config-placeholder");
    expect(ack.available).toBe(false);
    expect(ack.missing).toMatchObject({
      commands: [],
      credentials: [],
      configuration: ["extensions.engine-config-placeholder.config.server_path"],
    });
  });

  it("transport args 中的 /path/to/... 占位计入 configuration", async () => {
    const root = tempRoot();
    setupRepo(root, [
      {
        id: "args-placeholder",
        entry: fetchEntry("args-placeholder", "args-placeholder.example"),
        privateYaml: privateTransportYaml("args-placeholder", {
          type: "stdio",
          command: process.execPath,
          args: ["/path/to/mcp_server.py"],
        }),
      },
    ]);
    const { runtime } = await loadBeforeInstall(root);
    const ack = await runtime.install("local:args-placeholder");
    expect(ack.available).toBe(false);
    expect(ack.missing).toEqual({
      commands: [],
      credentials: [],
      configuration: [
        "extensions.args-placeholder.bindings.private_upstream.transport.args.0",
      ],
    });
  });

  it("Windows 可执行命令按 PATHEXT 解析扩展名", async () => {
    const root = tempRoot();
    setupRepo(root, [
      {
        id: "win-command",
        entry: fetchEntry("win-command", "win-command.example"),
        privateYaml: privateTransportYaml("win-command", {
          type: "stdio",
          command: "demo-win-tool",
        }),
        requires: { commands: ["demo-win-tool"] },
      },
    ]);
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const executable = path.join(binDir, "demo-win-tool.CMD");
    fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", "utf8");
    fs.chmodSync(executable, 0o755);
    const { runtime } = await loadBeforeInstall(root, {
      env: { ...process.env, PATH: binDir, PATHEXT: ".CMD" },
    });
    const ack = await runtime.install("local:win-command");
    expect(ack).toMatchObject({ available: true, loaded: true });
  });
});

describe("旧 V2 兼容与新冲突策略边界", () => {
  it("旧无收据目录仍允许同名覆盖内置 provider，V1 收据包拒绝内置冲突", async () => {
    const root = tempRoot();
    const legacyDir = path.join(root, "data", "extensions", "legacy-builtin");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "asg-extension.json"),
      JSON.stringify({
        id: "legacy-builtin",
        name: "Legacy Builtin Override",
        version: "1.0.0",
        api_version: 2,
        provides: ["search"],
        entry: "index.mjs",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(legacyDir, "index.mjs"),
      [
        "export const engine = {",
        "  id: 'gateway.reverse_image:baidu',",
        "  group: 'gateway.reverse_image',",
        "  name: 'baidu',",
        "  kind: 'gateway',",
        "  capabilities: () => [],",
        "  available: () => true,",
        "  runtime: { kind: 'reverse_image', async search() { return { ok: true, results: [], latencyMs: 0 }; } },",
        "};",
        "",
      ].join("\n"),
      "utf8",
    );
    const legacy = await new ExtensionLoader(root).scan();
    expect(legacy.errors).toEqual([]);
    expect(legacy.engines.map((item) => item.id)).toEqual(["gateway.reverse_image:baidu"]);

    const v1Root = tempRoot();
    setupRepo(v1Root, [
      {
        id: "v1-builtin",
        provides: ["search"],
        entry: [
          "export const engine = {",
          "  id: 'gateway.reverse_image:baidu',",
          "  group: 'gateway.reverse_image',",
          "  name: 'baidu',",
          "  kind: 'gateway',",
          "  capabilities: () => [],",
          "  available: () => true,",
          "  runtime: { kind: 'reverse_image', async search() { return { ok: true, results: [], latencyMs: 0 }; } },",
          "};",
          "",
        ].join("\n"),
      },
    ]);
    const { runtime } = await loadBeforeInstall(v1Root);
    const error = await runtime.install("local:v1-builtin").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).code).toBe("ADAPTER_CONFLICT");
    expect(runtime.loaded.has("v1-builtin")).toBe(false);
  });
});

describe("私有 MCP 实际回环", () => {
  it("经真实 MCP 回环验证 env 占位解析与 bindings 完整覆盖 transport/header", { timeout: 20_000 }, async () => {
    const root = tempRoot();
    const upstream = await startMcpHttpFixture({
      respond: (args) => ({
        kind: "ok",
        hits: [{
          id: "1",
          title: "loop",
          summary: `loop ${String(args.q ?? "")}`,
          marker: "loop-marker",
          relatedId: "1",
        }],
      }),
    });
    closers.push(() => upstream.close());
    const proxy = await startHeaderForwardProxy(upstream.url);
    closers.push(() => proxy.close());
    const directYaml = privateTransportYaml("mcp-direct", {
      type: "http",
      url: proxy.url,
      headers: { Authorization: "env:ASG_ADAPTER_DIRECT_TOKEN" },
    });
    const overrideYaml = privateTransportYaml("mcp-override", {
      type: "http",
      url: "http://127.0.0.1:1/old-upstream",
      headers: { "X-Old-Header": "env:ASG_ADAPTER_OLD_TOKEN" },
    });
    setupRepo(root, [
      {
        id: "mcp-direct",
        provides: ["search"],
        entry: mcpSearchEntry("mcp-direct"),
        privateYaml: directYaml,
        requires: { credentials: ["ASG_ADAPTER_DIRECT_TOKEN"] },
      },
      {
        id: "mcp-override",
        provides: ["search"],
        entry: mcpSearchEntry("mcp-override"),
        privateYaml: overrideYaml,
        requires: { credentials: ["ASG_ADAPTER_OLD_TOKEN"] },
      },
    ]);
    const env = envWithout("ASG_ADAPTER_OLD_TOKEN");
    env.ASG_ADAPTER_DIRECT_TOKEN = "direct-loop-test-token";
    env.ASG_ADAPTER_OVERRIDE_TOKEN = "override-loop-test-token";
    const { loader, runtime } = await loadBeforeInstall(root, {
      env,
      extensionConfig: {
        "mcp-override": {
          bindings: {
            private_upstream: {
              transport: {
                type: "http",
                url: proxy.url,
                headers: { Authorization: "env:ASG_ADAPTER_OVERRIDE_TOKEN" },
              },
            },
          },
        },
      },
    });
    const searchService = createRuntimeSearchService(
      defaultSettings(),
      defaultSecrets(),
      createSilentLogger(),
      { objectPlugins: loader.result.objects },
    );
    const directAck = await runtime.install("local:mcp-direct");
    expect(directAck).toMatchObject({ available: true, loaded: true });
    const directOutcome = await searchService.search({
      query: "direct-q",
      engines: "gateway.search:mcp-direct",
      categories: categoryFor("mcp-direct"),
      numResults: 1,
    });
    expect(directOutcome.ok).toBe(true);
    expect(proxy.headers.length).toBeGreaterThan(0);
    expect(proxy.headers.every((item) => item.authorization === "direct-loop-test-token")).toBe(true);

    proxy.headers.length = 0;
    const overrideAck = await runtime.install("local:mcp-override");
    expect(overrideAck).toMatchObject({ available: true, loaded: true });
    expect(overrideAck).not.toHaveProperty("missing");
    const overrideOutcome = await searchService.search({
      query: "override-q",
      engines: "gateway.search:mcp-override",
      categories: categoryFor("mcp-override"),
      numResults: 1,
    });
    expect(overrideOutcome.ok, overrideOutcome.text).toBe(true);
    expect(proxy.headers.length).toBeGreaterThan(0);
    expect(proxy.headers.every((item) => item.authorization === "override-loop-test-token")).toBe(true);
    expect(proxy.headers.every((item) => item["x-old-header"] === undefined)).toBe(true);
  });
});

describe("V1 可用性透传到本地发现与默认调度", () => {
  it("缺少运行条件时 search/fetch/object 发现均为 available=false，满足条件为 true，且字段集不变", async () => {
    const root = tempRoot();
    const counterKey = "__asgUnavailableEngineCalls";
    setupRepo(root, [
      {
        id: "avail-false",
        provides: ["search", "fetch"],
        objects: ["note"],
        entry: mixedAdapterEntry("avail-false", counterKey),
        requires: { commands: ["asg-missing-for-discovery"] },
      },
      {
        id: "avail-true",
        provides: ["search", "fetch"],
        objects: ["note"],
        entry: mixedAdapterEntry("avail-true"),
      },
    ]);
    const { loader, registry, runtime } = await loadBeforeInstall(root);
    const falseAck = await runtime.install("local:avail-false");
    const trueAck = await runtime.install("local:avail-true");
    expect(falseAck.available).toBe(false);
    expect(trueAck.available).toBe(true);

    const common = {
      settings: defaultSettings(),
      secrets: defaultSecrets(),
      logger: createSilentLogger(),
      fetchProviders: registry.list(),
      objectPlugins: loader.result.objects,
      limit: 20,
    };
    const [searchFalse, fetchFalse, objectFalse] = await Promise.all([
      searchCapabilityCatalog({ ...common, query: "gateway.search:avail-false", tool: "search", match: "exact" }),
      searchCapabilityCatalog({ ...common, query: "avail-false", tool: "fetch", match: "exact" }),
      searchCapabilityCatalog({ ...common, query: "note", tool: "object", match: "exact" }),
    ]);
    expect(localDiscoverRow(searchFalse, "search", "gateway.search:avail-false").available).toBe(false);
    expect(localDiscoverRow(fetchFalse, "fetch", "avail-false").available).toBe(false);
    expect(localDiscoverRow(objectFalse, "object", "avail-false").available).toBe(false);

    const [searchTrue, fetchTrue, objectTrue] = await Promise.all([
      searchCapabilityCatalog({ ...common, query: "gateway.search:avail-true", tool: "search", match: "exact" }),
      searchCapabilityCatalog({ ...common, query: "avail-true", tool: "fetch", match: "exact" }),
      searchCapabilityCatalog({ ...common, query: "note", tool: "object", match: "exact" }),
    ]);
    expect(localDiscoverRow(searchTrue, "search", "gateway.search:avail-true").available).toBe(true);
    expect(localDiscoverRow(fetchTrue, "fetch", "avail-true").available).toBe(true);
    expect(localDiscoverRow(objectTrue, "object", "avail-true").available).toBe(true);

    const searchService = createRuntimeSearchService(
      defaultSettings(),
      defaultSecrets(),
      createSilentLogger(),
      { objectPlugins: loader.result.objects },
    );
    const outcome = await searchService.search({
      query: "default route should skip",
      categories: categoryFor("avail-false"),
    });
    expect(outcome.ok).toBe(false);
    expect((globalThis as Record<string, unknown>)[counterKey]).toBe(0);
  });
});
