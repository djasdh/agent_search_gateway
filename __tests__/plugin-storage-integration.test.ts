import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchCandidate } from "../src/engines/provider.js";
import { cacheStoreAvailable } from "../src/extensions/cache-store.js";
import { extensionsDir, loadExtensions } from "../src/extensions/loader.js";
import type { ObjectPlugin, ObjectResolveFunction } from "../src/extensions/objects.js";
import { createExtensionServices, type ExtensionServices, type PluginContext } from "../src/extensions/services.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
import { indexStoreAvailable, type IndexHit } from "../src/search/embedding/store.js";
import type { EmbedKind, EmbedResult } from "../src/search/embedding/types.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";
import { createSilentLogger } from "./helpers/logger.js";
import { makeIndexFixtureSettings } from "./helpers/plugin-index-plugin.js";
const logger = createSilentLogger();
const PLUGIN_ID = "storage-probe", REF = `${PLUGIN_ID}@item=1`;
const TTL = 60_000, DIM = 4;
const roots: string[] = [], servicesList: ExtensionServices[] = [];

/** 包装现有 FakeEmbeddingProvider，可挂起下一次正文向量生成以模拟迟到响应。 */
class GatedEmbedding implements EmbeddingProvider {
  private held?: { started: () => void; released: Promise<void> };
  constructor(private readonly fake: FakeEmbeddingProvider) {}
  get name() { return this.fake.name; }
  get model() { return this.fake.model; }
  dim() { return this.fake.dim(); }
  probe() { return this.fake.probe(); }
  holdNext() {
    let markStarted!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.held = { started: markStarted, released };
    return { started, release };
  }
  async embed(texts: string[], kind: EmbedKind): Promise<EmbedResult> {
    const held = this.held;
    if (held && kind === "passage") {
      this.held = undefined;
      held.started();
      await held.released;
    }
    return this.fake.embed(texts, kind);
  }
}
type Handler = (ctx: PluginContext) => unknown | Promise<unknown>;
function dispatch(handlers: Record<string, Handler>) {
  return (address: string, ctx: PluginContext) => Promise.resolve(handlers[address]!(ctx));
}
function candidate(text: string): SearchCandidate {
  return { ref: REF, key: "item:1", version: "v1", text, range: [0, 0] };
}
function installPlugin(root: string): void {
  const dir = join(extensionsDir(root), PLUGIN_ID);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id: PLUGIN_ID, name: "Storage Probe", version: "1.0.0", api_version: 2, entry: "index.mjs",
    provides: [], services: ["cache", "index"], objects: [{ type: "item", schema: { type: "object" } }],
  }));
}
async function setupPlugin(run: (address: string, ctx: PluginContext) => Promise<unknown>) {
  const root = mkdtempSync(join(tmpdir(), "asg-plugin-storage-"));
  roots.push(root); installPlugin(root);
  const settings = makeIndexFixtureSettings({
    root, embeddingUrl: "http://embed.test/v1", ids: [PLUGIN_ID], accounts: { [PLUGIN_ID]: "account-a" },
  });
  const fake = new FakeEmbeddingProvider(DIM), embedding = new GatedEmbedding(fake);
  const services = createExtensionServices(root, settings.plugin_cache, logger, {
    settings, provider: embedding, dim: DIM, filesBaseUrl: "http://127.0.0.1:1",
  });
  servicesList.push(services);
  const resolve: ObjectResolveFunction = async (address, _options, ctx) => ({ type: "item", data: await run(address, ctx) });
  const loaded = await loadExtensions(root, { services, logger, importModule: async () => ({ resolve }) });
  expect(loaded.errors).toEqual([]);
  const plugin = loaded.objects.get(PLUGIN_ID)!;
  return { root, fake, embedding, services, plugin };
}
async function flush() { await vi.advanceTimersByTimeAsync(0); await Promise.resolve(); }
function storedIndexRows(root: string): number {
  const path = join(root, "data", "plugin-index.sqlite"); if (!existsSync(path)) return 0;
  const db = new (process.getBuiltinModule("node:sqlite")!.DatabaseSync)(path);
  const sql = "SELECT (SELECT COUNT(*) FROM index_segments) + (SELECT COUNT(*) FROM index_vectors) AS n";
  try { return (db.prepare(sql).get() as { n: number }).n; } finally { db.close(); }
}
function dataOf(plugin: ObjectPlugin, address: string) {
  return plugin.resolve(address).then((resolved) => resolved.data);
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => {
  for (const services of servicesList.splice(0)) {
    try { services.close(); } catch { /* 已关闭 */ }
  }
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!cacheStoreAvailable() || !indexStoreAvailable(DIM))(
  "插件缓存与向量索引组合集成（真实 loader、临时 SQLite、虚拟时钟）", () => {
    it("共享 remember 内 put：首个请求取消后另一等待者仍完成且只嵌入一次", async () => {
      let sharedCalls = 0, markSecond!: () => void;
      const secondJoined = new Promise<void>((resolve) => { markSecond = resolve; });
      const setup = await setupPlugin(dispatch({
        "cache-get": async (ctx) => (await ctx.cache!.get("shared")) ?? null,
        find: (ctx) => ctx.index!.search("find", 10),
        shared: (ctx) => {
          const pending = ctx.cache!.remember("shared", TTL, async () => {
            await ctx.index!.put(candidate("alpha"));
            return "cached";
          });
          if (++sharedCalls === 2) markSecond();
          return pending;
        },
      }));
      const hold = setup.embedding.holdNext();
      const firstController = new AbortController();
      const firstError = setup.plugin.resolve("shared", { signal: firstController.signal })
        .then(() => undefined, (error: Error) => error.name);
      await hold.started;
      const second = setup.plugin.resolve("shared", { signal: new AbortController().signal });
      await secondJoined;
      firstController.abort(); expect(await firstError).toBe("AbortError");
      hold.release(); await flush();
      await expect(second).resolves.toMatchObject({ data: "cached" });
      const hits = await dataOf(setup.plugin, "find") as IndexHit[];
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ ref: REF, key: "item:1", version: "v1", text: "alpha" });
      expect(await dataOf(setup.plugin, "cache-get")).toBe("cached");
      expect(setup.fake.calls).toEqual([["alpha"], ["find"]]);
    });
    it("全部等待者退出后，迟到向量与缓存值都不落库", async () => {
      const setup = await setupPlugin(dispatch({
        "cache-get": async (ctx) => (await ctx.cache!.get("late")) ?? null,
        find: (ctx) => ctx.index!.search("find", 10),
        late: (ctx) => ctx.cache!.remember("late", TTL, async () => {
          await ctx.index!.put(candidate("late"));
          return "late-value";
        }),
      }));
      const hold = setup.embedding.holdNext();
      const controller = new AbortController();
      const outcome = setup.plugin.resolve("late", { signal: controller.signal })
        .then(() => "ok", (error: Error) => error.name);
      await hold.started;
      controller.abort(); expect(await outcome).toBe("AbortError");
      hold.release(); await flush();
      expect(await dataOf(setup.plugin, "find")).toEqual([]);
      expect(await dataOf(setup.plugin, "cache-get")).toBeNull();
      expect(storedIndexRows(setup.root)).toBe(0);
      expect(setup.fake.calls).toEqual([["late"], ["find"]]);
    });
    it("缓存 TTL 到期与显式删除不影响索引，index.delete 不清缓存", async () => {
      const setup = await setupPlugin(dispatch({
        remember: (ctx) => ctx.cache!.remember("k", 1_000, async () => {
          await ctx.index!.put(candidate("alpha")); return "cached";
        }),
        set: async (ctx) => { await ctx.cache!.set("k", "fresh", TTL); return "set"; },
        "delete-cache": async (ctx) => { await ctx.cache!.delete("k"); return "deleted-cache"; },
        "delete-index": async (ctx) => { await ctx.index!.delete("item:1"); return "deleted-index"; },
        get: async (ctx) => (await ctx.cache!.get("k")) ?? null,
        find: (ctx) => ctx.index!.search("alpha", 10),
      }));
      const call = (address: string) => dataOf(setup.plugin, address);
      expect(await call("remember")).toBe("cached");
      expect(await call("find") as IndexHit[]).toHaveLength(1);
      expect(await call("get")).toBe("cached");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await call("get")).toBeNull(); expect(await call("find") as IndexHit[]).toHaveLength(1);
      await call("set"); await call("delete-cache");
      expect(await call("get")).toBeNull(); expect(await call("find") as IndexHit[]).toHaveLength(1);
      await call("set"); await call("delete-index");
      expect(await call("get")).toBe("fresh"); expect(await call("find")).toEqual([]);
    });
    it("显式覆盖同键会中止旧 loader 内尚未结束的索引操作", async () => {
      const setup = await setupPlugin(dispatch({
        slow: (ctx) => ctx.cache!.remember("k", TTL, async () => {
          await ctx.index!.put(candidate("old-late")); return "old";
        }),
        overwrite: async (ctx) => { await ctx.cache!.set("k", "fresh", TTL); return "overwritten"; },
        get: async (ctx) => (await ctx.cache!.get("k")) ?? null,
        find: (ctx) => ctx.index!.search("find", 10),
      }));
      const hold = setup.embedding.holdNext();
      const firstError = setup.plugin.resolve("slow").then(() => undefined, (error: Error) => error.name);
      await hold.started;
      expect((await setup.plugin.resolve("overwrite")).data).toBe("overwritten");
      expect(await firstError).toBe("AbortError");
      hold.release(); await flush();
      expect(await dataOf(setup.plugin, "get")).toBe("fresh");
      expect(await dataOf(setup.plugin, "find")).toEqual([]);
      expect(storedIndexRows(setup.root)).toBe(0);
      expect(setup.fake.calls).toEqual([["old-late"], ["find"]]);
    });
    it("运行期 close 中止 loader 内尚未结束的索引操作并阻止迟到落库", async () => {
      const setup = await setupPlugin(dispatch({
        slow: (ctx) => ctx.cache!.remember("k", TTL, async () => {
          await ctx.index!.put(candidate("close-late")); return "closed";
        }),
      }));
      const hold = setup.embedding.holdNext();
      const outcome = setup.plugin.resolve("slow").then(() => "ok", (error: Error) => error.name);
      await hold.started;
      setup.services.close();
      expect(await outcome).toBe("AbortError");
      expect(vi.getTimerCount(), "运行期关闭后不得遗留计时器").toBe(0);
      hold.release(); await flush();
      expect(storedIndexRows(setup.root)).toBe(0);
    });
    it("loader 正常结束会中止未 await 的索引写入，迟到向量不落库", async () => {
      let pendingPut = Promise.resolve("unset");
      const setup = await setupPlugin(dispatch({
        put: (ctx) => ctx.cache!.remember("k", TTL, () => {
          pendingPut = ctx.index!.put(candidate("unawaited"))
            .then(() => "ok", (error: Error) => error.name);
          return "done";
        }),
        get: async (ctx) => (await ctx.cache!.get("k")) ?? null,
        find: (ctx) => ctx.index!.search("find", 10),
      }));
      const hold = setup.embedding.holdNext();
      const response = setup.plugin.resolve("put");
      await hold.started;
      expect((await response).data).toBe("done");
      hold.release(); await flush();
      expect(await pendingPut).toBe("AbortError");
      expect(await dataOf(setup.plugin, "get")).toBe("done");
      expect(await dataOf(setup.plugin, "find")).toEqual([]);
      expect(storedIndexRows(setup.root)).toBe(0);
      expect(setup.fake.calls).toEqual([["unawaited"], ["find"]]);
    });
  },
);
