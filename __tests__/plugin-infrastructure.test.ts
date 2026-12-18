import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserPool } from "../src/browser/pool.js";
import type {
  EngineProviderContext, GatewaySearchResult, SourceCapability, SourceSearchOptions,
} from "../src/engines/provider.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import type { PluginCache } from "../src/extensions/cache.js";
import { cacheStoreAvailable } from "../src/extensions/cache-store.js";
import type { PluginFile, PluginFiles } from "../src/extensions/files.js";
import type { PluginHttp } from "../src/extensions/http.js";
import {
  extensionsDir, loadExtensions, type LoadedExtensions, type LoadExtensionsOptions,
} from "../src/extensions/loader.js";
import type { ObjectPluginResolveOptions, ObjectResolveFunction } from "../src/extensions/objects.js";
import type { PluginBrowser, PluginFetch } from "../src/extensions/pages.js";
import { createReverseImageFiles } from "../src/extensions/runtime-resources.js";
import { createExtensionServices, type ExtensionServices, type PluginContext } from "../src/extensions/services.js";
import type { PluginIndex } from "../src/extensions/vector-index.js";
import type { FetchProviderContext, FetchProviderResult } from "../src/fetch/plugins/types.js";
import { createFetchProviderRegistry } from "../src/fetch/plugins/registry.js";
import { createFetchService, type FetchService } from "../src/fetch/service.js";
import { FetchStore } from "../src/fetch/store.js";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import { defaultSettings, type Settings } from "../src/settings/index.js";
import { createSilentLogger } from "./helpers/logger.js";
import { abortError, makeFetchStub, responseWithStream } from "./helpers/network.js";
import {
  browserPoolDeps, deepMerge, fetchServiceDeps, makeSecrets, makeSettings, type DeepPartial,
} from "./helpers/settings.js";

const logger = createSilentLogger();
const FILES_BASE = "http://127.0.0.1:1234";
const SERVICE_KEYS = ["cache", "http", "fetch", "browser", "files", "index"] as const;
const ALL_SERVICES = ["cache", "index", "http", "fetch", "files", "browser"];
const META_STAGES = [
  "search.capabilities", "search.enabled", "search.available", "search.timeoutMs",
  "fetch.enabled", "fetch.available",
];
const disabledDomainFilter: DomainFilter = {
  enabled: false, blocked: new Set(), allowlist: new Set(), count: 0,
};

const roots: string[] = [];
const servicesList: ExtensionServices[] = [];

afterEach(() => {
  for (const services of servicesList.splice(0).reverse()) {
    try { services.close(); } catch { /* 已关闭 */ }
  }
  resetExternalEngineProvidersForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type RuntimeContext = PluginContext | EngineProviderContext | FetchProviderContext;
type FilesView = NonNullable<EngineProviderContext["files"]>;
type ForgedHost = EngineProviderContext & { files: PluginFiles };
type ModuleMap = Map<string, Record<string, unknown>>;

interface Observation { stage: string; ctx: RuntimeContext }
interface ModuleCallbacks {
  capabilities?: () => readonly SourceCapability[];
  metadata?: (stage: string, ctx: RuntimeContext) => void;
  search?: (
    query: string, options: SourceSearchOptions, ctx: EngineProviderContext,
  ) => Promise<GatewaySearchResult> | GatewaySearchResult;
  fetch?: (url: URL, ctx: FetchProviderContext) => Promise<FetchProviderResult> | FetchProviderResult;
  resolve?: ObjectResolveFunction;
  match?: (url: URL) => boolean;
  engineGroup?: "gateway.search" | "gateway.reverse_image";
  runtimeKind?: "search" | "reverse_image";
}

function infraSettings(overrides: DeepPartial<Settings> = {}): Settings {
  return makeSettings(deepMerge({
    gateway: { host: "127.0.0.1", port: 1234 },
    fetch: { block_private_ips: false, timeout_ms: 2000 },
  }, overrides));
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "asg-plugin-infra-"));
  roots.push(root);
  return root;
}

function tempStore(root: string): FetchStore {
  return new FetchStore(join(root, "data", "downloads"), 60_000, 1024 * 1024);
}

function makeServices(root: string, settings: Settings, store: FetchStore, withPool = false): ExtensionServices {
  const pool = withPool ? new BrowserPool(browserPoolDeps(settings, makeSecrets()), logger) : undefined;
  const services = createExtensionServices(root, settings.plugin_cache, logger, {
    settings, provider: null, dim: 0, store, filesBaseUrl: FILES_BASE,
    ...(pool ? { pool } : {}),
  });
  servicesList.push(services);
  return services;
}

function createEnv(overrides: DeepPartial<Settings> = {}, withPool = false) {
  const root = tempRoot();
  const store = tempStore(root);
  const settings = infraSettings(overrides);
  return {
    root, store, settings,
    services: makeServices(root, settings, store, withPool),
    modules: new Map() as ModuleMap,
  };
}

function engineExport(id: string, callbacks: ModuleCallbacks, observe: (stage: string, ctx: RuntimeContext) => void) {
  const group = callbacks.engineGroup ?? "gateway.search";
  return {
    id: `${group}:${id}`, group, name: id, kind: "gateway", displayName: id,
    capabilities: (ctx: RuntimeContext) => {
      observe("search.capabilities", ctx);
      return callbacks.capabilities?.() ?? [{ category: id, own: true, requiresQuery: true }];
    },
    enabled: (ctx: RuntimeContext) => { observe("search.enabled", ctx); return true; },
    available: (ctx: RuntimeContext) => { observe("search.available", ctx); return true; },
    timeoutMs: (ctx: RuntimeContext) => { observe("search.timeoutMs", ctx); return undefined; },
    runtime: {
      kind: callbacks.runtimeKind ?? "search",
      search: async (query: string, options: SourceSearchOptions, ctx: EngineProviderContext) => {
        observe("search", ctx);
        if (!callbacks.search) throw new Error("未配置 search");
        return await callbacks.search(query, options, ctx);
      },
    },
  };
}

function fetchExport(callbacks: ModuleCallbacks, observe: (stage: string, ctx: RuntimeContext) => void) {
  return {
    match: (url: URL) => callbacks.match?.(url) ?? true,
    enabled: (ctx: RuntimeContext) => { observe("fetch.enabled", ctx); return true; },
    available: (ctx: RuntimeContext) => { observe("fetch.available", ctx); return true; },
    fetch: async (url: URL, ctx: FetchProviderContext) => {
      observe("fetch", ctx);
      if (!callbacks.fetch) throw new Error("未配置 fetch");
      return await callbacks.fetch(url, ctx);
    },
  };
}

function resolveExport(callbacks: ModuleCallbacks, observe: (stage: string, ctx: RuntimeContext) => void) {
  return async (address: string, options: ObjectPluginResolveOptions, ctx: PluginContext) => {
    observe("resolve", ctx);
    if (!callbacks.resolve) throw new Error("未配置 resolve");
    return await callbacks.resolve(address, options, ctx);
  };
}

function installPlugin(
  env: ReturnType<typeof createEnv>, id: string, manifest: Record<string, unknown>, callbacks: ModuleCallbacks = {},
): void {
  const dir = join(extensionsDir(env.root), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id, name: id, version: "1.0.0", api_version: 2, entry: "index.mjs", ...manifest,
  }));
  const observe = (stage: string, ctx: RuntimeContext) => callbacks.metadata?.(stage, ctx);
  env.modules.set(id, {
    engine: engineExport(id, callbacks, observe),
    fetch: fetchExport(callbacks, observe),
    resolve: resolveExport(callbacks, observe),
  });
}

async function loadWithModules(
  env: ReturnType<typeof createEnv>, extra: Partial<LoadExtensionsOptions> = {},
): Promise<LoadedExtensions> {
  const loaded = await loadExtensions(env.root, {
    services: env.services, logger, ...extra,
    importModule: async (url) => {
      const id = basename(dirname(fileURLToPath(url)));
      const mod = env.modules.get(id);
      if (!mod) throw new Error(`未注册模块：${id}`);
      return mod;
    },
  });
  expect(loaded.errors).toEqual([]);
  return loaded;
}

function objectDecl(): Array<Record<string, unknown>> {
  return [{ type: "item", schema: { type: "object" } }];
}

function buildFetchService(settings: Settings, store: FetchStore, loaded: LoadedExtensions): FetchService {
  return createFetchService({
    ...fetchServiceDeps(settings),
    files_base_url: FILES_BASE,
    plugins: { registry: createFetchProviderRegistry(loaded.fetch), objects: loaded.objects },
  }, logger, undefined, store);
}

function buildSearchService(settings: Settings, loaded: LoadedExtensions, files?: EngineProviderContext["files"]) {
  return createRuntimeSearchService(settings, makeSecrets(), logger, {
    domainFilter: disabledDomainFilter, objectPlugins: loaded.objects, ...(files ? { files } : {}),
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function readStream(stream: AsyncIterable<Uint8Array> | undefined): Promise<Buffer> {
  const chunks: Buffer[] = [];
  if (!stream) return Buffer.concat(chunks);
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function expectNoServices(ctx: RuntimeContext): void {
  for (const key of SERVICE_KEYS) expect(ctx).not.toHaveProperty(key);
}

function expectNoForgedHost(ctx: RuntimeContext, forged: ForgedHost): void {
  expect(Reflect.get(ctx, "config")).not.toEqual(forged.config);
  expect(Reflect.get(ctx, "secrets")).not.toEqual(forged.secrets);
  for (const key of SERVICE_KEYS) expect(Reflect.get(ctx, key)).not.toBe(Reflect.get(forged, key));
}

function expectFullServiceSet(ctx: RuntimeContext, cacheAvailable: boolean): void {
  if (cacheAvailable) {
    expect(ctx.cache).toMatchObject({
      get: expect.any(Function), set: expect.any(Function),
      delete: expect.any(Function), remember: expect.any(Function),
    });
  } else {
    expect(ctx).not.toHaveProperty("cache");
  }
  expect(ctx.http).toMatchObject({ request: expect.any(Function) });
  expect(ctx.fetch).toMatchObject({ page: expect.any(Function), extract: expect.any(Function) });
  expect(ctx.browser).toMatchObject({ render: expect.any(Function) });
  expect(ctx.files).toMatchObject({
    put: expect.any(Function), download: expect.any(Function),
    get: expect.any(Function), openReadStream: expect.any(Function),
  });
  expect(ctx.files).not.toHaveProperty("write");
  expect(ctx).not.toHaveProperty("index");
}

function expectOnlyHttpService(ctx: RuntimeContext): void {
  for (const key of SERVICE_KEYS) {
    if (key === "http") expect(ctx.http).toMatchObject({ request: expect.any(Function) });
    else expect(ctx).not.toHaveProperty(key);
  }
}

function expectStagesSanitized(observations: Observation[], stages: string[], forged: ForgedHost): void {
  for (const stage of stages) {
    const found = observations.filter((item) => item.stage === stage);
    expect(found.length).toBeGreaterThan(0);
    for (const item of found) {
      expectNoServices(item.ctx);
      expectNoForgedHost(item.ctx, forged);
    }
  }
}

function expectRuntimeFullContexts(observations: Observation[], forged: ForgedHost, cacheAvailable: boolean): void {
  for (const stage of ["search", "fetch", "resolve"]) {
    const found = observations.filter((item) => item.stage === stage);
    expect(found.length).toBeGreaterThan(0);
    for (const item of found) {
      expectFullServiceSet(item.ctx, cacheAvailable);
      expectNoForgedHost(item.ctx, forged);
      expect(item.ctx.pluginConfig).toEqual({ marker: "own-config" });
      expect(item.ctx.pluginSecrets).toEqual({ token: "own-secret" });
    }
  }
}

function forbidden(): never {
  throw new Error("伪造宿主服务不应被调用");
}

function forgedHostContext(): ForgedHost {
  const cache: PluginCache = {
    get: async () => forbidden(), set: async () => forbidden(),
    delete: async () => forbidden(), remember: async () => forbidden(),
  };
  const http: PluginHttp = { request: async () => forbidden() };
  const fetch: PluginFetch = { page: async () => forbidden(), extract: async () => forbidden() };
  const files: PluginFiles = {
    put: async () => forbidden(), download: async () => forbidden(),
    get: () => forbidden(), openReadStream: () => forbidden(),
  };
  const browser: PluginBrowser = { render: async () => forbidden() };
  const index: PluginIndex = {
    put: async () => forbidden(), search: async () => forbidden(), delete: async () => forbidden(),
  };
  return {
    config: { marker: "host-config" }, secrets: { token: "host-secret" }, logger,
    cache, http, fetch, files, browser, index,
  };
}

interface FilesFlowData {
  put: PluginFile;
  download: PluginFile;
  putMeta: PluginFile | null;
  downloadMeta: PluginFile | null;
  putBytes: number[];
  downloadBytes: number[];
  hasWrite: boolean;
}

function makeFilesFlowResolver(getAlphaRef: () => string): ObjectResolveFunction {
  return async (address, _options, ctx) => {
    const files = ctx.files;
    if (!files) throw new Error("缺少 files 服务");
    if (address !== "flow") {
      const ref = getAlphaRef();
      return { type: "item", data: { meta: files.get(ref) ?? null, hasStream: files.openReadStream(ref) !== undefined } };
    }
    const put = await files.put(new Uint8Array([1, 2, 3, 4]), {
      name: "put.bin", contentType: "application/octet-stream",
    });
    const putMeta = files.get(put.ref) ?? null;
    const putBytes = await readStream(files.openReadStream(put.ref));
    const download = await files.download("https://files.test/pic.png", {
      name: "remote.png", headers: { "X-Files": "yes" }, timeoutMs: 1000,
    });
    const downloadMeta = files.get(download.ref) ?? null;
    const downloadBytes = await readStream(files.openReadStream(download.ref));
    return {
      type: "item",
      data: {
        put, download, putMeta, downloadMeta,
        putBytes: [...putBytes], downloadBytes: [...downloadBytes], hasWrite: "write" in files,
      },
    };
  };
}

async function readReverseProbe(files: FilesView, query: string, otherRef: string): Promise<Record<string, unknown>> {
  const meta = files.get(query) ?? null;
  const bytes = await readStream(files.openReadStream(query));
  const otherMeta = files.get(otherRef) ?? null;
  const otherStream = files.openReadStream(otherRef);
  return {
    meta, bytes: [...bytes], otherMeta, otherStream: otherStream !== undefined,
    put: typeof files.put, download: typeof files.download,
    get: typeof files.get, openReadStream: typeof files.openReadStream, write: "write" in files,
  };
}

async function expectRejectsWithNames(run: () => Promise<unknown>, names: string[]): Promise<void> {
  let caught: unknown;
  try { await run(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  expect(names).toContain(caught instanceof Error ? caught.name : "");
}

describe("插件网络文件授权与链路集成", () => {
  it("加载器与正式链路：三入口按声明注入，元数据钩子无服务且伪造宿主机字段不泄漏", async () => {
    const env = createEnv({
      plugin_cache: { enabled: true, max_bytes: 1024 * 1024, max_entries: 100 },
      plugin_index: { enabled: true },
    }, true);
    const observations: Observation[] = [];
    const metadata = (stage: string, ctx: RuntimeContext) => observations.push({ stage, ctx });
    installPlugin(env, "infra-a", {
      provides: ["search", "fetch"], objects: objectDecl(), services: ALL_SERVICES,
    }, {
      metadata,
      search: async () => ({ ok: true, results: [{ ref: "web@https://hit.test/a", text: "hit" }], latencyMs: 0 }),
      fetch: async () => ({ ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from("fetch-ok") }),
      resolve: async () => ({ type: "item", data: "resolved" }),
    });
    const partialObservations: Observation[] = [];
    installPlugin(env, "infra-b", {
      provides: [], objects: objectDecl(), services: ["http"],
    }, {
      metadata: (stage, ctx) => partialObservations.push({ stage, ctx }),
      resolve: async () => ({ type: "item", data: "partial" }),
    });
    const loaded = await loadWithModules(env, {
      extensionConfig: { "infra-a": { config: { marker: "own-config" } } },
      extensionSecrets: { "infra-a": { token: "env:OWN_TOKEN" } },
      env: { OWN_TOKEN: "own-secret" },
    });
    const forged = forgedHostContext();
    const engine = loaded.engines[0]!;
    const fetchProvider = loaded.fetch[0]!;
    engine.capabilities(forged);
    engine.enabled?.(forged);
    engine.available(forged);
    engine.timeoutMs?.(forged);
    fetchProvider.enabled?.(forged);
    fetchProvider.available?.(forged);
    await engine.runtime!.search("direct", { categories: ["infra-a"], signal: new AbortController().signal }, forged);
    const forgedFetchCtx: FetchProviderContext = { ...forged, signal: new AbortController().signal };
    await fetchProvider.fetch(new URL("https://direct.test/x"), forgedFetchCtx);
    expectStagesSanitized(observations, META_STAGES, forged);

    const stub = makeFetchStub(() => { throw new Error("真实插件链路不应访问网络"); });
    vi.stubGlobal("fetch", stub.fetch);
    setExternalEngineProviders(loaded.engines);
    const search = buildSearchService(env.settings, loaded);
    const searchOutcome = await search.search({ query: "hello", categories: "infra-a" });
    expect(searchOutcome.ok, searchOutcome.text).toBe(true);
    expect(searchOutcome.results).toHaveLength(1);
    const fetchService = buildFetchService(env.settings, env.store, loaded);
    const fetchOutcome = await fetchService.fetch({ url: "https://infra.test/page" });
    expect(fetchOutcome.ok, fetchOutcome.text).toBe(true);
    expect(fetchOutcome.text).toContain("fetch-ok");
    expect(await fetchService.resolve("infra-a@item")).toMatchObject({ ok: true, type: "item", data: "resolved" });
    expect(await fetchService.resolve("infra-b@item")).toMatchObject({ ok: true, type: "item", data: "partial" });
    expect(stub.calls).toHaveLength(0);
    expectRuntimeFullContexts(observations, forged, cacheStoreAvailable());
    const partialResolve = partialObservations.filter((item) => item.stage === "resolve");
    expect(partialResolve).toHaveLength(1);
    expectOnlyHttpService(partialResolve[0]!.ctx);
  });

  it("未声明或不可用时不注入：cache.enabled 独立、browser 需 pool.enabled、index 默认关闭", async () => {
    expect(defaultSettings().plugin_index.enabled).toBe(false);
    const env = createEnv({ plugin_cache: { enabled: false, max_bytes: 1024 * 1024, max_entries: 100 } });
    const observations: Observation[] = [];
    installPlugin(env, "infra-off", {
      provides: ["search", "fetch"], objects: objectDecl(), services: ALL_SERVICES,
    }, {
      metadata: (stage, ctx) => observations.push({ stage, ctx }),
      resolve: async () => ({ type: "item", data: "ok" }),
    });
    const loaded = await loadWithModules(env);
    const fetchService = buildFetchService(env.settings, env.store, loaded);
    expect(await fetchService.resolve("infra-off@item")).toMatchObject({ ok: true, data: "ok" });
    const ctx = observations.find((item) => item.stage === "resolve")!.ctx;
    expect(ctx.http).toMatchObject({ request: expect.any(Function) });
    expect(ctx.fetch).toMatchObject({ page: expect.any(Function) });
    expect(ctx.files).toMatchObject({ put: expect.any(Function) });
    for (const key of ["cache", "browser", "index"]) expect(ctx).not.toHaveProperty(key);
    expect(existsSync(join(env.root, "data", "plugin-cache.sqlite"))).toBe(false);
  });

  it("文件服务完成 put/download→get→openReadStream→file@ resolve，并拒绝跨作用域读取", async () => {
    const env = createEnv();
    let alphaRef = "";
    const resolveFiles = makeFilesFlowResolver(() => alphaRef);
    installPlugin(env, "files-a", { provides: [], objects: objectDecl(), services: ["files"] }, { resolve: resolveFiles });
    installPlugin(env, "files-b", { provides: [], objects: objectDecl(), services: ["files"] }, { resolve: resolveFiles });
    const loaded = await loadWithModules(env);
    const stub = makeFetchStub(() => new Response(new Uint8Array([9, 8, 7]), {
      status: 200, headers: { "Content-Type": "image/png" },
    }));
    vi.stubGlobal("fetch", stub.fetch);
    const fetchService = buildFetchService(env.settings, env.store, loaded);
    const outcome = await fetchService.resolve("files-a@flow");
    expect(outcome.ok, outcome.text).toBe(true);
    const data = outcome.data as FilesFlowData;
    alphaRef = data.put.ref;
    expect(alphaRef).toMatch(/^file@[0-9a-f]{64}$/);
    expect(data.hasWrite).toBe(false);
    expect(data.put).toMatchObject({
      ref: alphaRef, name: "put.bin", contentType: "application/octet-stream", size: 4,
      url: `${FILES_BASE}/files/${alphaRef.slice(5)}`,
    });
    expect(data.putMeta).toMatchObject({
      ref: alphaRef, name: "put.bin", contentType: "application/octet-stream", size: 4,
    });
    expect(data.putBytes).toEqual([1, 2, 3, 4]);
    expect(data.download).toMatchObject({
      name: "remote.png", contentType: "image/png", size: 3,
      url: `${FILES_BASE}/files/${data.download.ref.slice(5)}`,
    });
    expect(data.downloadMeta).toMatchObject({
      ref: data.download.ref, name: "remote.png", contentType: "image/png", size: 3,
    });
    expect(data.downloadBytes).toEqual([9, 8, 7]);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]!.url).toBe("https://files.test/pic.png");
    expect(new Headers(stub.calls[0]!.init.headers).get("x-files")).toBe("yes");
    expect(await fetchService.resolve(alphaRef)).toMatchObject({
      ok: true, type: "file", version: alphaRef.slice(5),
      data: { ref: alphaRef, id: alphaRef.slice(5), contentType: "application/octet-stream", size: 4 },
    });
    expect(await fetchService.resolve(data.download.ref)).toMatchObject({
      ok: true, type: "file", data: { contentType: "image/png", size: 3 },
    });
    const denied = await fetchService.resolve("files-b@probe");
    expect(denied.ok, denied.text).toBe(true);
    expect(denied.data).toEqual({ meta: null, hasStream: false });
  });

  it("反图临时只读 ctx.files 与已声明文件服务协同，且只暴露当次引用", async () => {
    const env = createEnv({
      searxng: { url: "http://127.0.0.1:1", timeout_ms: 100 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        reverse_image: {
          enabled: true, category: "search_by_image", sources: ["rev-svc", "rev-ro"],
          publish: { enabled: false },
        },
      },
    });
    const queryFile = env.store.put(Buffer.from("reverse-image-bytes"), {
      contentType: "image/png", sourceUrl: "https://origin.test/a.png",
    });
    const otherFile = env.store.put(Buffer.from("other-bytes"), {
      contentType: "image/png", sourceUrl: "https://origin.test/b.png",
    });
    const queryRef = `file@${queryFile.id}`;
    const otherRef = `file@${otherFile.id}`;
    const observed: Record<string, Record<string, unknown>> = {};
    const retained: Record<string, FilesView | undefined> = {};
    const searchOf = (role: string): ModuleCallbacks["search"] => async (query, _options, ctx) => {
      const files = ctx.files;
      if (!files) throw new Error("缺少反图 files 视图");
      retained[role] = files;
      observed[role] = await readReverseProbe(files, query, otherRef);
      return { ok: true, results: [{ ref: `web@https://${role}.test/hit`, text: `${role} hit` }], latencyMs: 0 };
    };
    const reverseMeta = (): SourceCapability[] => [{ category: "search_by_image", requiresQuery: false }];
    installPlugin(env, "rev-svc", {
      provides: ["search"], services: ["files"],
      search_engines: [{ id: "gateway.reverse_image:rev-svc", name: "rev-svc" }],
    }, {
      engineGroup: "gateway.reverse_image", runtimeKind: "reverse_image",
      capabilities: reverseMeta, search: searchOf("rev-svc"),
    });
    installPlugin(env, "rev-ro", {
      provides: ["search"],
      search_engines: [{ id: "gateway.reverse_image:rev-ro", name: "rev-ro" }],
    }, {
      engineGroup: "gateway.reverse_image", runtimeKind: "reverse_image",
      capabilities: reverseMeta, search: searchOf("rev-ro"),
    });
    const loaded = await loadWithModules(env);
    const stub = makeFetchStub(() => { throw new Error("反图插件链路不应访问外部网络"); });
    vi.stubGlobal("fetch", stub.fetch);
    setExternalEngineProviders(loaded.engines);
    const search = buildSearchService(env.settings, loaded, createReverseImageFiles(env.store, 1024 * 1024));
    const outcome = await search.search({ query: queryRef, categories: "search_by_image" });
    expect(outcome.ok, outcome.text).toBe(true);
    const expected = {
      meta: { ref: queryRef, contentType: "image/png", size: 19 },
      bytes: [...Buffer.from("reverse-image-bytes")], otherMeta: null, otherStream: false,
      get: "function", openReadStream: "function", write: false,
    };
    expect(observed["rev-svc"]).toMatchObject({ ...expected, put: "function", download: "function" });
    expect(observed["rev-ro"]).toMatchObject({ ...expected, put: "undefined", download: "undefined" });
    expect(stub.calls).toHaveLength(0);
    expect(retained["rev-svc"]?.get(queryRef)).toBeUndefined();
    expect(retained["rev-ro"]?.get(queryRef)).toBeUndefined();
  });

  it("ctx.fetch.page 不递归进入同 URL 插件，取消时及时中止上游并释放迟到响应", async () => {
    const env = createEnv();
    const providerCalls = { count: 0 };
    const held = deferred<Response>();
    const fetchStarted = deferred<void>();
    const lateBody = { canceled: false };
    installPlugin(env, "loop-fetch", {
      provides: ["fetch"], objects: objectDecl(), services: ["fetch"],
    }, {
      match: () => true,
      fetch: async () => {
        providerCalls.count += 1;
        return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from("provider-ok") };
      },
      resolve: async (address, options, ctx) => {
        const guest = ctx.fetch;
        if (!guest) throw new Error("缺少 fetch 服务");
        if (address === "page") {
          const text = await guest.page("https://loop.test/page", { render: "never", maxChars: 2000, timeoutMs: 1000 });
          const extracted = await guest.extract("<h1>Title</h1><p>ExtractBody</p>");
          return { type: "item", data: { text, extracted } };
        }
        const text = await guest.page("https://loop.test/cancel", {
          render: "never", signal: options.signal, timeoutMs: 5000,
        });
        return { type: "item", data: { text } };
      },
    });
    const loaded = await loadWithModules(env);
    const html = "<html><body><article><h1>Title</h1><p>DirectBody content here</p></article></body></html>";
    const upstream = { aborted: false };
    const stub = makeFetchStub((url, init) => {
      if (url === "https://loop.test/cancel") {
        fetchStarted.resolve();
        init.signal?.addEventListener("abort", () => { upstream.aborted = true; }, { once: true });
        return held.promise; // 模拟忽略取消、迟到才返回的底层请求
      }
      return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
    });
    vi.stubGlobal("fetch", stub.fetch);
    const fetchService = buildFetchService(env.settings, env.store, loaded);
    const page = await fetchService.resolve("loop-fetch@page");
    expect(page.ok, page.text).toBe(true);
    expect(page.data).toMatchObject({
      text: expect.stringContaining("DirectBody"), extracted: expect.stringContaining("ExtractBody"),
    });
    expect(providerCalls.count).toBe(0);
    expect(stub.calls).toHaveLength(1);
    const outer = await fetchService.fetch({ url: "https://loop.test/outer" });
    expect(outer.ok, outer.text).toBe(true);
    expect(providerCalls.count).toBe(1);

    const controller = new AbortController();
    const pending = fetchService.resolve("loop-fetch@cancel", { signal: controller.signal });
    await fetchStarted.promise;
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, code: "OBJECT_ABORTED" });
    expect(upstream.aborted).toBe(true);
    held.resolve(responseWithStream(undefined, { hang: true, onCancel: () => { lateBody.canceled = true; } }));
    await tick();
    expect(lateBody.canceled).toBe(true);
    expect(providerCalls.count).toBe(1);
  });

  it.skipIf(!cacheStoreAvailable())(
    "cache.remember 共享 loader 调用 ctx.http：首请求取消不误杀等待者，全部退出才中止上游",
    async () => {
      const env = createEnv();
      const state = { loads: 0 };
      installPlugin(env, "shared-http", {
        provides: [], objects: objectDecl(), services: ["cache", "http"],
      }, {
        resolve: async (address, _options, ctx) => {
          const cache = ctx.cache;
          const http = ctx.http;
          if (!cache || !http) throw new Error("缺少 cache/http 服务");
          const data = await cache.remember(address, 60_000, async (sharedSignal) => {
            state.loads += 1;
            const response = await http.request(`https://shared.test/${address}`, {
              signal: sharedSignal, timeoutMs: 4000,
            });
            return { body: await response.text() };
          });
          return { type: "item", data };
        },
      });
      const loaded = await loadWithModules(env);
      const fetchService = buildFetchService(env.settings, env.store, loaded);
      const started = deferred<void>();
      const allStarted = deferred<void>();
      const release = deferred<Response>();
      const aborts = { keep: 0, stop: 0 };
      const stub = makeFetchStub((url, init) => {
        const signal = init.signal;
        if (url.endsWith("/keep")) {
          started.resolve();
          return new Promise<Response>((resolve, reject) => {
            signal?.addEventListener("abort", () => { aborts.keep += 1; reject(abortError()); }, { once: true });
            release.promise.then(resolve, reject);
          });
        }
        allStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => { aborts.stop += 1; reject(abortError()); }, { once: true });
        });
      });
      vi.stubGlobal("fetch", stub.fetch);
      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = fetchService.resolve("shared-http@keep", { signal: firstController.signal });
      await started.promise;
      const second = fetchService.resolve("shared-http@keep", { signal: secondController.signal });
      await tick();
      firstController.abort();
      expect(await first).toMatchObject({ ok: false, code: "OBJECT_ABORTED" });
      expect(aborts.keep).toBe(0);
      release.resolve(new Response(JSON.stringify({ value: 7 }), {
        status: 200, headers: { "Content-Type": "application/json" },
      }));
      expect(await second).toMatchObject({ ok: true, data: { body: "{\"value\":7}" } });
      expect(state.loads).toBe(1);
      expect(aborts.keep).toBe(0);
      expect(stub.calls).toHaveLength(1);

      const c1 = new AbortController();
      const c2 = new AbortController();
      const pending1 = fetchService.resolve("shared-http@stop", { signal: c1.signal });
      await allStarted.promise;
      const pending2 = fetchService.resolve("shared-http@stop", { signal: c2.signal });
      await tick();
      c1.abort();
      expect(await pending1).toMatchObject({ ok: false, code: "OBJECT_ABORTED" });
      expect(aborts.stop).toBe(0);
      c2.abort();
      expect(await pending2).toMatchObject({ ok: false, code: "OBJECT_ABORTED" });
      expect(aborts.stop).toBe(1);
      expect(stub.calls.filter((call) => call.url.endsWith("/stop"))).toHaveLength(1);
      expect(state.loads).toBe(2);
    },
  );

  it.skipIf(!cacheStoreAvailable())("完结与 services.close 后缓存、HTTP、抓取和文件句柄失效", async () => {
    const env = createEnv();
    const saved: Record<string, PluginContext> = {};
    const holdStarted = deferred<void>();
    const holdGate = deferred<void>();
    installPlugin(env, "handles", {
      provides: [], objects: objectDecl(), services: ["cache", "http", "fetch", "files"],
    }, {
      resolve: async (address, _options, ctx) => {
        saved[address] = ctx;
        if (address === "hold") {
          holdStarted.resolve();
          await holdGate.promise;
        }
        return { type: "item", data: address };
      },
    });
    const loaded = await loadWithModules(env);
    const stub = makeFetchStub(() => new Response("late"));
    vi.stubGlobal("fetch", stub.fetch);
    const fetchService = buildFetchService(env.settings, env.store, loaded);
    expect(await fetchService.resolve("handles@complete")).toMatchObject({ ok: true });
    const complete = saved.complete!;
    await expect(complete.cache!.get("k")).rejects.toMatchObject({ name: "AbortError" });
    await expect(complete.http!.request("https://stale.test", { timeoutMs: 500 }))
      .rejects.toMatchObject({ name: "AbortError" });
    await expect(complete.fetch!.page("https://stale.test/p", { render: "never" }))
      .rejects.toMatchObject({ name: "AbortError" });
    await expect(complete.files!.put(new Uint8Array([1]), { contentType: "application/octet-stream" }))
      .rejects.toMatchObject({ name: "AbortError" });

    const held = fetchService.resolve("handles@hold");
    await holdStarted.promise;
    env.services.close();
    const hold = saved.hold!;
    const names = ["AbortError", "CacheError"];
    await expectRejectsWithNames(() => hold.cache!.get("k"), names);
    await expectRejectsWithNames(() => hold.http!.request("https://stale.test", { timeoutMs: 500 }), names);
    await expectRejectsWithNames(() => hold.fetch!.page("https://stale.test/p", { render: "never" }), names);
    await expectRejectsWithNames(
      () => hold.files!.put(new Uint8Array([1]), { contentType: "application/octet-stream" }), names,
    );
    expect(stub.calls).toHaveLength(0);
    holdGate.resolve(undefined);
    await held;
  });

  it("虚拟时钟驱动 ctx.http 请求期限，超时中止上游且不触发外网", async () => {
    vi.useFakeTimers();
    try {
      const env = createEnv({ fetch: { block_private_ips: false, timeout_ms: 15000 } });
      installPlugin(env, "clock-http", {
        provides: [], objects: objectDecl(), services: ["http"],
      }, {
        resolve: async (_address, _options, ctx) => {
          const http = ctx.http;
          if (!http) throw new Error("缺少 http 服务");
          const response = await http.request("https://slow-clock.test/data", { timeoutMs: 50 });
          return { type: "item", data: await response.text() };
        },
      });
      const loaded = await loadWithModules(env);
      const state = { aborted: false };
      const stub = makeFetchStub((_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => { state.aborted = true; reject(abortError()); }, { once: true });
      }));
      vi.stubGlobal("fetch", stub.fetch);
      const fetchService = buildFetchService(env.settings, env.store, loaded);
      const pending = fetchService.resolve("clock-http@wait");
      await vi.advanceTimersByTimeAsync(1);
      expect(stub.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ ok: false, code: "FETCH_TIMEOUT" });
      expect(state.aborted).toBe(true);
      expect(stub.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
