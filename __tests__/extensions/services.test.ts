import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineProviderContext, SourceSearchOptions } from "../../src/engines/provider.js";
import type { PluginCache } from "../../src/extensions/cache.js";
import * as cacheStore from "../../src/extensions/cache-store.js";
import { extensionsDir, loadExtensions, type LoadExtensionsOptions } from "../../src/extensions/loader.js";
import { createExtensionServices, type ExtensionServices, type PluginContext } from "../../src/extensions/services.js";
import { FetchStore } from "../../src/fetch/store.js";
import type { FetchProviderContext } from "../../src/fetch/plugins/types.js";
import type { EmbeddingProvider } from "../../src/search/embedding/provider.js";
import * as embeddingStore from "../../src/search/embedding/store.js";
import { defaultSettings } from "../../src/settings/index.js";
import { FakeEmbeddingProvider } from "../helpers/fakes.js";
import { createSilentLogger } from "../helpers/logger.js";
import { makeSettings } from "../helpers/settings.js";

let root: string;
let db: string;
let indexDb: string;
let services: ExtensionServices;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "asg-services-"));
  db = join(root, "data", "plugin-cache.sqlite");
  indexDb = join(root, "data", "plugin-index.sqlite");
  services = createExtensionServices(root, defaultSettings().plugin_cache);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  services.close();
  rmSync(root, { recursive: true, force: true });
});

function install(id: string, manifest: Record<string, unknown> = {}) {
  const dir = join(extensionsDir(root), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id, name: id, api_version: 2, version: "1.0.0", entry: "index.mjs", services: ["cache"],
    provides: ["search", "fetch"], objects: [{ type: "item", schema: { type: "object" } }], ...manifest,
  }));
}

const host = {
  config: {}, secrets: {}, pluginConfig: { forged: true },
  cache: { get: async () => "伪造", set: async () => {}, delete: async () => {}, remember: async () => "伪造" },
} satisfies EngineProviderContext;
const options = { categories: ["demo"], signal: new AbortController().signal };

/** 构造三入口共用的入口模块；id 从扩展目录名读取。 */
function mockModule(run: (ctx: PluginContext) => Promise<unknown>) {
  const metadata = (ctx: PluginContext) => {
    expect(ctx).not.toHaveProperty("cache");
    expect(ctx).not.toHaveProperty("signal");
    return true;
  };
  return async (url: string) => {
    const id = basename(dirname(fileURLToPath(url)));
    return {
      engine: {
        id: `gateway.search:${id}`, group: "gateway.search", name: id, account: "shared",
        capabilities: (ctx: PluginContext) => metadata(ctx) && [{ category: id }],
        enabled: metadata, available: metadata,
        runtime: {
          kind: "search",
          async search(_query: string, _options: SourceSearchOptions, ctx: PluginContext) {
            await run(ctx);
            return { ok: true, results: [], latencyMs: 0 };
          },
        },
      },
      fetch: {
        match: () => true, enabled: metadata, available: metadata,
        async fetch(_url: URL, ctx: FetchProviderContext) {
          expect(ctx.signal).toBeInstanceOf(AbortSignal);
          await run(ctx);
          return { ok: true };
        },
      },
      resolve: async (_address: string, _options: unknown, ctx: PluginContext) => ({
        type: "item",
        data: await run(ctx),
      }),
    };
  };
}

/** 同一插件从三个真实包装器调用；元数据检测不依赖宿主字段的真假值。 */
async function load(run: (ctx: PluginContext) => Promise<unknown>, opts: LoadExtensionsOptions = {}) {
  const loaded = await loadExtensions(root, {
    services, ...opts,
    importModule: mockModule(run),
  });
  expect(loaded.errors).toEqual([]);
  return loaded;
}

async function callThree(loaded: Awaited<ReturnType<typeof load>>, id: string) {
  await loaded.engines[0]!.runtime!.search("q", options, host);
  await loaded.fetch[0]!.fetch(new URL("https://service.test"), host);
  return await loaded.objects.get(id)!.resolve("key");
}

interface IndexServiceOptions {
  cache?: boolean;
  index?: boolean;
  embedding?: boolean;
  dim?: number;
  provider?: EmbeddingProvider | null;
}

function makeIndexServices(options: IndexServiceOptions = {}) {
  services.close();
  const settings = makeSettings({
    plugin_cache: { enabled: options.cache ?? true, max_bytes: 1 << 20, max_entries: 100 },
    plugin_index: { enabled: options.index ?? true },
    embedding: {
      enabled: options.embedding ?? true, provider: "openai",
      base_url: "http://127.0.0.1:1/v1", model: "fake-model", dim: 0,
    },
    fetch: {
      download_dir: join(root, "downloads"), block_private_ips: false,
      timeout_ms: 2000, max_bytes: 65536,
    },
  });
  const store = new FetchStore(
    join(root, "downloads"),
    settings.fetch.download_ttl_ms,
    settings.fetch.download_max_total_bytes,
  );
  services = createExtensionServices(root, settings.plugin_cache, undefined, {
    settings,
    provider: options.provider === undefined ? new FakeEmbeddingProvider(2) : options.provider,
    dim: options.dim ?? 2,
    store,
    filesBaseUrl: "http://127.0.0.1:3000",
  });
  return { settings, store };
}

async function streamBytes(stream: AsyncIterable<Uint8Array> | undefined): Promise<number[]> {
  return stream ? [...await buffer(stream)] : [];
}

function requireStorageServices(ctx: PluginContext) {
  if (!ctx.index || !ctx.files) throw new Error("缺少 index/files 服务");
  return { index: ctx.index, files: ctx.files };
}

async function writeScopeItem(ctx: PluginContext, id: string, label: string) {
  const { index, files } = requireStorageServices(ctx);
  const file = await files.put(Buffer.from(`bytes-${label}`), {
    name: `${label}.txt`, contentType: "text/plain",
  });
  await index.put({
    ref: `${id}@item=${label}`, key: `item=${label}`, version: "v1", text: `alpha ${label}`,
  });
  return file.ref;
}

async function readScopeItem(ctx: PluginContext, fileRef: string) {
  const { index, files } = requireStorageServices(ctx);
  const meta = files.get(fileRef) ?? null;
  const bytes = await streamBytes(files.openReadStream(fileRef));
  const hits = await index.search("alpha", 10);
  return {
    meta,
    bytes,
    hits: hits.map((hit) => ({ ref: hit.ref, version: hit.version, range: hit.range }))
      .sort((left, right) => left.ref.localeCompare(right.ref)),
  };
}

function sharedScopeModule(id: string) {
  const refs: Record<string, string> = {};
  return {
    engine: {
      id: `gateway.search:${id}`, group: "gateway.search", name: id,
      capabilities: () => [{ category: id }], available: () => true,
      runtime: {
        kind: "search",
        async search(_query: string, _options: SourceSearchOptions, ctx: PluginContext) {
          refs.search = await writeScopeItem(ctx, id, "search");
          return { ok: true, results: [], latencyMs: 0 };
        },
      },
    },
    fetch: {
      match: () => true,
      async fetch(_url: URL, ctx: PluginContext) {
        const ref = await writeScopeItem(ctx, id, "fetch");
        refs.fetch = ref;
        expect((await readScopeItem(ctx, refs.search!)).meta?.name).toBe("search.txt");
        return {
          ok: true, status: 200, contentType: "application/json",
          bytes: Buffer.from(JSON.stringify({ ref })),
        };
      },
    },
    resolve: async (_address: string, _options: unknown, ctx: PluginContext) => {
      const ref = await writeScopeItem(ctx, id, "resolve");
      const first = await readScopeItem(ctx, refs.search!);
      const second = await readScopeItem(ctx, refs.fetch!);
      const self = await readScopeItem(ctx, ref);
      return { type: "item", data: { first, second, self } };
    },
  };
}

interface AccountScopeState {
  label: string;
  shadow?: string;
  lastRef?: string;
}

function accountScopeModule(id: string, state: AccountScopeState) {
  const probe = async (ctx: PluginContext) => {
    const { index, files } = requireStorageServices(ctx);
    const shadow = state.shadow;
    const meta = shadow ? files.get(shadow) ?? null : null;
    const bytes = shadow ? await streamBytes(files.openReadStream(shadow)) : [];
    const hits = await index.search("alpha", 10);
    return { meta, bytes, hits: hits.map((hit) => hit.ref).sort() };
  };
  return {
    resolve: async (address: string, _options: unknown, ctx: PluginContext) => {
      const before = await probe(ctx);
      if (address === "probe") return { type: "item", data: before };
      const ref = await writeScopeItem(ctx, id, state.label);
      state.lastRef = ref;
      return { type: "item", data: { before, ...(await readScopeItem(ctx, ref)) } };
    },
  };
}

describe.skipIf(!cacheStore.cacheStoreAvailable())("插件缓存服务接入", () => {
  it("仅实际调用拿到句柄，三个入口共享数据，返回后句柄立即失效", async () => {
    install("demo");
    const handles: PluginCache[] = [];
    const loaded = await load(async ({ cache }) => {
      handles.push(cache!);
      return cache!.remember("item", 60_000, () => handles.length);
    });
    const engine = loaded.engines[0]!;
    const fetch = loaded.fetch[0]!;
    engine.capabilities(host);
    engine.enabled!(host);
    engine.available(host);
    fetch.enabled!(host);
    fetch.available!(host);
    expect(existsSync(db)).toBe(false);

    await engine.runtime!.search("q", options, host);
    await fetch.fetch(new URL("https://cache.test"), { cache: host.cache, signal: options.signal });
    expect(await loaded.objects.get("demo")!.resolve("key")).toMatchObject({ data: 1 });
    expect(handles).toHaveLength(3);
    for (const cache of handles) {
      expect(Object.keys(cache).sort()).toEqual(["delete", "get", "remember", "set"]);
      await expect(cache.set("item", 0, 1000)).rejects.toMatchObject({ name: "AbortError" });
    }
  });

  it.each([
    { reason: "未声明", declared: undefined },
    { reason: "空声明", declared: [] },
    { reason: "未装配", declared: ["cache"] },
    { reason: "已禁用", declared: ["cache"] },
    { reason: "未使用", declared: ["cache"] },
  ])("$reason 时不创建数据库，宿主传入的缓存不会泄漏", async ({ reason, declared }) => {
    install("demo", { services: declared });
    if (reason === "已禁用") {
      services.close();
      services = createExtensionServices(root, { ...defaultSettings().plugin_cache, enabled: false });
    }
    const loaded = await load(async (ctx) => {
      expect(ctx.cache).not.toBe(host.cache);
      expect("cache" in ctx).toBe(reason === "未使用");
      return null;
    }, { services: reason === "未装配" ? undefined : services });
    await loaded.engines[0]!.runtime!.search("q", options, host);
    await loaded.fetch[0]!.fetch(new URL("https://cache.test"), host);
    await loaded.objects.get("demo")!.resolve("key");
    expect(existsSync(db)).toBe(false);
  });

  it("默认作用域使用补齐默认值的配置和解析后的密钥，忽略对象键顺序", async () => {
    install("demo", { config_schema: { type: "object", properties: {
      limit: { type: "integer", default: 5 }, label: { type: "string" },
    } } });
    const read = async (config: object, token: string) => {
      const loaded = await load(async ({ cache }) => cache!.remember("k", 60_000, () => ++loads), {
        extensionConfig: { demo: { config } },
        extensionSecrets: { demo: { token } }, env: { KEY: "private-credential" },
      });
      return (await loaded.objects.get("demo")!.resolve("key")).data;
    };
    let loads = 0;
    expect(await read({ label: "x" }, "env:KEY")).toBe(1);
    expect(await read({ limit: 5, label: "x" }, "private-credential")).toBe(1);
    expect(await read({ label: "x", limit: 6 }, "env:KEY")).toBe(2);
    expect(await read({ label: "x" }, "other-credential")).toBe(3);
    services.close();
    expect(readFileSync(db).includes("private-credential")).toBe(false);
  });

  it("仅在真正使用缓存后启动周期清扫，close 释放计时器且数据只落在临时目录", async () => {
    services.close();
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    services = createExtensionServices(root, defaultSettings().plugin_cache);
    try {
      expect(services.cache).toBeDefined();
      expect(existsSync(db)).toBe(false);
      expect(vi.getTimerCount(), "仅取得缓存服务时不应启动周期任务").toBe(0);
      await services.cache!.run("scope", new AbortController().signal, async (cache) => {
        await cache.set("item", "value", 1_000);
      });
      expect(db.startsWith(root)).toBe(true);
      expect(vi.getTimerCount(), "实际使用缓存后应启动一个周期清扫计时器").toBe(1);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(vi.getTimerCount(), "周期清扫触发后仍应保留重复计时器").toBe(1);
      services.close();
      expect(vi.getTimerCount(), "close 后不得遗留周期计时器").toBe(0);
    } finally {
      services.close();
      vi.useRealTimers();
    }
  });

  it("更换账户或插件时隔离，同一账户可跨重启与凭据轮换复用", async () => {
    install("alpha");
    install("beta");
    const read = async (id: string, account: string, token: string) => {
      const loaded = await load(async ({ cache }) => cache!.remember("k", 60_000, () => ++loads), {
        extensionConfig: { [id]: { storage_account: account } }, extensionSecrets: { [id]: { token } },
      });
      return (await loaded.objects.get(id)!.resolve("key")).data;
    };
    let loads = 0;
    expect(await read("alpha", "a", "key1")).toBe(1);
    services.close();
    services = createExtensionServices(root, defaultSettings().plugin_cache);
    expect(await read("alpha", "a", "key2")).toBe(1);
    expect(await read("alpha", "b", "key2")).toBe(2);
    expect(await read("beta", "a", "key2")).toBe(3);
  });

  it("原始配置 storage_account 无效只隔离该插件且不泄露配置/凭据，其它缓存插件仍可用", async () => {
    install("bad-scope");
    install("good-cache");
    const badConfig = "bad-config-marker";
    const badCredential = "bad-credential-marker";
    const warnings: string[] = [];
    const logger = createSilentLogger();
    logger.warn = (message) => { warnings.push(message); };
    const loaded = await loadExtensions(root, {
      services,
      logger,
      extensionConfig: {
        "bad-scope": { config: { marker: badConfig }, storage_account: "bad account" },
        "good-cache": { config: { marker: "good-config" }, storage_account: "good-account" },
      },
      extensionSecrets: {
        "bad-scope": { token: badCredential },
        "good-cache": { token: "good-credential" },
      },
      importModule: mockModule(async ({ cache }) =>
        cache!.remember("item", 60_000, () => "ok"),
      ),
    });
    expect(loaded.errors).toEqual([
      { id: "bad-scope", error: expect.stringContaining("无法绑定插件存储作用域") },
    ]);
    expect(loaded.engines.map((engine) => engine.id)).toEqual(["gateway.search:good-cache"]);
    expect(loaded.fetch.map((plugin) => plugin.id)).toEqual(["good-cache"]);
    expect([...loaded.objects.keys()]).toEqual(["good-cache"]);
    for (const text of [...warnings, ...loaded.errors.map((item) => item.error)]) {
      expect(text).not.toContain(badConfig);
      expect(text).not.toContain(badCredential);
    }
    expect(existsSync(db)).toBe(false);

    const resolved = await loaded.objects.get("good-cache")!.resolve("key");
    expect(resolved.data).toBe("ok");
    services.close();
    for (const marker of [badConfig, badCredential]) {
      expect(readFileSync(db).includes(marker)).toBe(false);
    }
  });

  it("routing 时元数据钩子与 runtime.search 使用独立新上下文，额外字段不泄漏", async () => {
    install("routing-iso", { provides: ["search"], objects: [] });
    const metadataContexts: Array<Record<string, unknown>> = [];
    let runtimeContext: Record<string, unknown> | undefined;
    let runtimeCategories: readonly string[] | undefined;
    const loaded = await loadExtensions(root, {
      services,
      extensionConfig: {
        "gateway.search:routing-iso": { routing: { category: "routed" } },
      },
      importModule: async (url) => {
        const id = basename(dirname(fileURLToPath(url)));
        const observeMetadata = (ctx: PluginContext) => {
          const record = ctx as Record<string, unknown>;
          metadataContexts.push(record);
          expect(record).not.toHaveProperty("cache");
          record.metadataOnly = id;
          return true;
        };
        return {
          engine: {
            id: `gateway.search:${id}`, group: "gateway.search", name: id,
            capabilities: (ctx: PluginContext) =>
              observeMetadata(ctx) && [{ category: id, own: true, requiresQuery: true }],
            enabled: (ctx: PluginContext) => observeMetadata(ctx),
            available: (ctx: PluginContext) => observeMetadata(ctx),
            timeoutMs: (ctx: PluginContext) => (observeMetadata(ctx) ? 1234 : undefined),
            runtime: {
              kind: "search",
              async search(_query: string, options: SourceSearchOptions, ctx: PluginContext) {
                runtimeContext = ctx as Record<string, unknown>;
                runtimeCategories = options.categories;
                return { ok: true, results: [], latencyMs: 0 };
              },
            },
          },
        };
      },
    });
    expect(loaded.errors).toEqual([]);
    const engine = loaded.engines[0]!;
    expect(engine.capabilities(host).map((cap) => cap.category)).toEqual(["routed"]);
    expect(engine.enabled!(host)).toBe(true);
    expect(engine.available(host)).toBe(true);
    expect(engine.timeoutMs!(host)).toBe(1234);
    await engine.runtime!.search(
      "q",
      { categories: ["routed"], signal: new AbortController().signal },
      host,
    );

    expect(runtimeCategories).toEqual(["routing-iso"]);
    expect(runtimeContext).toBeDefined();
    const actual = runtimeContext!;
    expect(actual).not.toHaveProperty("metadataOnly");
    expect(actual).toHaveProperty("cache");
    expect(actual.cache).not.toBe(host.cache);
    expect(metadataContexts).toHaveLength(5);
    expect(new Set(metadataContexts).size).toBe(metadataContexts.length);
    for (const metadata of metadataContexts) {
      expect(metadata.metadataOnly).toBe("routing-iso");
      expect(metadata).not.toBe(actual);
    }
  });
});

describe("缓存存储不可用降级", () => {
  it("插件声明 cache 时上下文缺省，三个入口仍可调用且不创建数据库", async () => {
    install("demo");
    const spy = vi.spyOn(cacheStore, "cacheStoreAvailable").mockReturnValue(false);
    try {
      expect(services.cache).toBeUndefined();
      const calls: string[] = [];
      const loaded = await load(async (ctx) => {
        expect(ctx).not.toHaveProperty("cache");
        calls.push("called");
        return "ok";
      });
      await loaded.engines[0]!.runtime!.search("q", options, host);
      await loaded.fetch[0]!.fetch(new URL("https://cache.test"), host);
      expect((await loaded.objects.get("demo")!.resolve("key")).data).toBe("ok");
      expect(calls).toHaveLength(3);
      expect(existsSync(db)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("索引服务开关与探测降级", () => {
  it("关闭缓存不影响索引与文件注入，且不创建持久库", async () => {
    const probe = vi.spyOn(embeddingStore, "indexStoreAvailable").mockReturnValue(true);
    install("demo", { services: ["cache", "index", "files"] });
    makeIndexServices({ cache: false, index: true });
    const seen: Array<Record<string, boolean>> = [];
    const loaded = await load(async (ctx) => {
      seen.push({
        cache: "cache" in ctx, index: "index" in ctx,
        files: "files" in ctx, http: "http" in ctx,
      });
      return "ok";
    });
    await callThree(loaded, "demo");
    expect(services.cache).toBeUndefined();
    expect(seen).toEqual(Array.from({ length: 3 }, () => ({
      cache: false, index: true, files: true, http: false,
    })));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(2);
    expect(existsSync(indexDb)).toBe(false);
    expect(existsSync(db)).toBe(false);
  });

  it("关闭索引不探测且不影响缓存与文件", async () => {
    const probe = vi.spyOn(embeddingStore, "indexStoreAvailable").mockReturnValue(true);
    install("demo", { services: ["cache", "index", "files"] });
    makeIndexServices({ cache: true, index: false });
    const seen: Array<Record<string, boolean>> = [];
    const loaded = await load(async (ctx) => {
      seen.push({ cache: "cache" in ctx, index: "index" in ctx, files: "files" in ctx });
      return "ok";
    });
    await callThree(loaded, "demo");
    expect(probe).not.toHaveBeenCalled();
    const cache = cacheStore.cacheStoreAvailable();
    expect(Boolean(services.cache)).toBe(cache);
    expect(seen).toEqual(Array(3).fill({ cache, index: false, files: true }));
    expect(existsSync(indexDb)).toBe(false);
  });

  it("未声明索引时不探测、不注入且不建库", async () => {
    const probe = vi.spyOn(embeddingStore, "indexStoreAvailable").mockReturnValue(true);
    install("demo", { services: ["cache", "files"] });
    makeIndexServices({ index: true });
    const seen: boolean[] = [];
    const loaded = await load(async (ctx) => {
      seen.push("index" in ctx);
      return "ok";
    });
    await callThree(loaded, "demo");
    expect(probe).not.toHaveBeenCalled();
    expect(seen).toEqual([false, false, false]);
    expect(existsSync(indexDb)).toBe(false);
  });

  it.each([
    { name: "embedding 关闭", options: { embedding: false } },
    { name: "provider 缺失", options: { provider: null } },
  ])("$name 时不探测索引且保留文件服务", async ({ options }) => {
    const probe = vi.spyOn(embeddingStore, "indexStoreAvailable").mockReturnValue(true);
    install("demo", { services: ["index", "files"] });
    makeIndexServices(options);
    const seen: Array<Record<string, boolean>> = [];
    const loaded = await load(async (ctx) => {
      seen.push({ index: "index" in ctx, files: "files" in ctx });
      return "ok";
    });
    await callThree(loaded, "demo");
    expect(probe).not.toHaveBeenCalled();
    expect(seen).toEqual(Array.from({ length: 3 }, () => ({
      index: false, files: true,
    })));
    expect(existsSync(indexDb)).toBe(false);
  });

  it("8193 维探测失败只降级索引，按运行期探测一次且不建库", async () => {
    const probe = vi.spyOn(embeddingStore, "indexStoreAvailable");
    install("demo", { services: ["cache", "index", "files"] });
    makeIndexServices({ dim: 8193 });
    const seen: Array<Record<string, boolean>> = [];
    const loaded = await load(async (ctx) => {
      seen.push({ cache: "cache" in ctx, index: "index" in ctx, files: "files" in ctx });
      return "ok";
    });
    await callThree(loaded, "demo");
    expect(services.index).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(8193);
    expect(seen).toEqual(Array(3).fill({ cache: cacheStore.cacheStoreAvailable(), index: false, files: true }));
    expect(existsSync(indexDb)).toBe(false);
  });
});

it("运行期关闭中止未完成的 HTTP 与索引操作并拒绝旧入口", async () => {
  let markHttpStarted!: () => void;
  let markEmbedStarted!: () => void;
  const httpStarted = new Promise<void>((resolve) => { markHttpStarted = resolve; });
  const embedStarted = new Promise<void>((resolve) => { markEmbedStarted = resolve; });
  const state = { httpAborted: false };
  vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
    markHttpStarted();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        state.httpAborted = true;
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
    });
  }));
  const provider = new FakeEmbeddingProvider(2);
  provider.embed = async () => {
    markEmbedStarted();
    return await new Promise(() => {});
  };
  install("life", { provides: [], services: ["http", "index"] });
  makeIndexServices({ provider });
  const loaded = await loadExtensions(root, {
    services,
    importModule: async () => ({
      resolve: async (address: string, _options: unknown, ctx: PluginContext) => {
        if (address === "http") {
          if (!ctx.http) throw new Error("缺少 http 服务");
          const response = await ctx.http.request("https://halt.test/", { timeoutMs: 5000 });
          return { type: "item", data: await response.text() };
        }
        if (!ctx.index) throw new Error("缺少 index 服务");
        await ctx.index.put({ ref: "life@item=x", text: "alpha" });
        return { type: "item", data: "done" };
      },
    }),
  });
  expect(loaded.errors).toEqual([]);
  expect(existsSync(indexDb)).toBe(false);
  const plugin = loaded.objects.get("life")!;
  const httpStopped = expect(plugin.resolve("http")).rejects.toMatchObject({ name: "AbortError" });
  const indexStopped = services.index
    ? expect(plugin.resolve("index")).rejects.toMatchObject({ name: "AbortError" })
    : undefined;
  await Promise.all([httpStarted, indexStopped && embedStarted]);
  services.close();
  await Promise.all([httpStopped, indexStopped]);
  expect(state.httpAborted).toBe(true);
  await expect(plugin.resolve("http")).rejects.toMatchObject({ name: "AbortError" });
});

describe.skipIf(!embeddingStore.indexStoreAvailable(2))("索引与文件共享作用域", () => {
  it("三个入口共享同一 scope 下的 ctx.index 与 ctx.files", async () => {
    install("scope", { services: ["index", "files"] });
    makeIndexServices();
    const loaded = await loadExtensions(root, {
      services,
      importModule: async () => sharedScopeModule("scope"),
    });
    expect(loaded.errors).toEqual([]);
    await loaded.engines[0]!.runtime!.search("q", options, host);
    await loaded.fetch[0]!.fetch(new URL("https://scope.test"), host);
    const resolved = await loaded.objects.get("scope")!.resolve("key");
    const data = resolved.data as {
      first: { meta: { name: string } | null; bytes: number[] };
      second: { meta: { name: string } | null; bytes: number[] };
      self: { meta: { name: string } | null; hits: Array<{ ref: string; version?: string; range: number[] }> };
    };
    expect(data.first).toMatchObject({
      meta: { name: "search.txt" }, bytes: [...Buffer.from("bytes-search")],
    });
    expect(data.second).toMatchObject({
      meta: { name: "fetch.txt" }, bytes: [...Buffer.from("bytes-fetch")],
    });
    expect(data.self.meta).toMatchObject({ name: "resolve.txt" });
    expect(data.self.hits).toEqual([
      { ref: "scope@item=fetch", version: "v1", range: [0, 0] },
      { ref: "scope@item=resolve", version: "v1", range: [0, 0] },
      { ref: "scope@item=search", version: "v1", range: [0, 0] },
    ]);
    expect(existsSync(indexDb)).toBe(true);
  });

  it("切换 storage_account 后索引与文件作用域隔离", async () => {
    install("acct", { provides: [], services: ["index", "files"] });
    makeIndexServices();
    const loadAccount = async (account: string, state: AccountScopeState) => {
      const loaded = await loadExtensions(root, {
        services,
        extensionConfig: { acct: { storage_account: account } },
        importModule: async () => accountScopeModule("acct", state),
      });
      expect(loaded.errors).toEqual([]);
      return loaded.objects.get("acct")!;
    };
    const stateA: AccountScopeState = { label: "a" };
    const pluginA = await loadAccount("account-a", stateA);
    const writtenA = await pluginA.resolve("write");
    expect(writtenA.data).toMatchObject({
      meta: { name: "a.txt" }, bytes: [...Buffer.from("bytes-a")],
    });
    expect((writtenA.data as { hits: Array<{ ref: string }> }).hits.map((hit) => hit.ref))
      .toEqual(["acct@item=a"]);
    const stateB: AccountScopeState = { label: "b", shadow: stateA.lastRef };
    const pluginB = await loadAccount("account-b", stateB);
    expect((await pluginB.resolve("probe")).data).toEqual({ meta: null, bytes: [], hits: [] });
    const writtenB = await pluginB.resolve("write");
    expect(writtenB.data).toMatchObject({
      meta: { name: "b.txt" }, bytes: [...Buffer.from("bytes-b")],
    });
    expect((writtenB.data as { hits: Array<{ ref: string }> }).hits.map((hit) => hit.ref))
      .toEqual(["acct@item=b"]);
    stateA.shadow = stateB.lastRef;
    expect((await pluginA.resolve("probe")).data).toEqual({
      meta: null, bytes: [], hits: ["acct@item=a"],
    });
  });
});
