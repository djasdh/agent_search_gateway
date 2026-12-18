import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineProvider } from "../src/engines/provider.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import { cacheStoreAvailable } from "../src/extensions/cache-store.js";
import { extensionsDir, loadExtensions } from "../src/extensions/loader.js";
import type { ObjectResolveFunction } from "../src/extensions/objects.js";
import { createExtensionServices, type ExtensionServices } from "../src/extensions/services.js";
import { createFetchService } from "../src/fetch/service.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { createSilentLogger } from "./helpers/logger.js";
import { fetchServiceDeps, makeSecrets, makeSettings } from "./helpers/settings.js";

const logger = createSilentLogger();
const roots: string[] = [];
const servicesList: ExtensionServices[] = [];
const PLUGIN_ID = "deadline-probe";
const TTL = 60_000;

function fakeNow() {
  vi.useFakeTimers();
  return vi.spyOn(performance, "now").mockReturnValue(0);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function item(data: unknown) {
  return { type: "item", data };
}

function pluginRef(address: string) {
  return `${PLUGIN_ID}@${address}`;
}

async function setupPlugin(
  resolve: ObjectResolveFunction,
  options: { engine?: EngineProvider } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "asg-cache-deadline-"));
  roots.push(root);
  const dir = join(extensionsDir(root), PLUGIN_ID);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id: PLUGIN_ID,
    name: "期限探针",
    version: "1.0.0",
    api_version: 2,
    provides: options.engine ? ["search"] : [],
    ...(options.engine ? { search_engines: [{ id: options.engine.id, name: "期限探针" }] } : {}),
    entry: "index.mjs",
    services: ["cache"],
    objects: [{ type: "item", schema: { type: "object" } }],
  }));
  const settings = makeSettings({
    ad_filter: { enabled: false, level: "off" },
    browser: { enabled: false },
    flaresolverr: { enabled: false },
    fetch: {
      timeout_ms: 500,
      max_bytes: 65536,
      block_private_ips: false,
      download_dir: join(root, "downloads"),
    },
    search: { request_timeout_ms: 1_500 },
  });
  const services = createExtensionServices(root, settings.plugin_cache, logger);
  servicesList.push(services);
  const loaded = await loadExtensions(root, {
    services,
    importModule: async () => ({ ...(options.engine ? { engine: options.engine } : {}), resolve }),
    logger,
  });
  expect(loaded.errors).toEqual([]);
  const deps = fetchServiceDeps(settings);
  deps.plugins.objects = loaded.objects;
  return { svc: createFetchService(deps, logger), loaded, settings };
}

async function capture(fn: () => Promise<unknown>) {
  try {
    await fn();
    return { ok: true };
  } catch (error) {
    return { ok: false, name: error instanceof Error ? error.name : "unknown" };
  }
}

afterEach(() => {
  try {
    for (const services of servicesList.splice(0)) services.close();
    expect(vi.getTimerCount(), "close 后不得遗留计时器").toBe(0);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
});

describe.skipIf(!cacheStoreAvailable())("插件缓存请求期限与迟到保护（真实插件入口）", () => {
  it("唯一等待者微任务先超期时不写缓存，重试真实执行 loader", async () => {
    const now = fakeNow();
    let loads = 0;
    const { svc } = await setupPlugin(async (_address, _options, ctx) => {
      const data = await ctx.cache!.remember("k", TTL, () => {
        loads += 1;
        if (loads === 1) {
          now.mockReturnValue(550);
          return "迟到";
        }
        return "新值";
      });
      return item(data);
    });

    await expect(svc.resolve(pluginRef("k"))).resolves.toMatchObject({
      ok: false,
      code: "OBJECT_TIMEOUT",
    });
    await expect(svc.resolve(pluginRef("k"))).resolves.toMatchObject({
      ok: true,
      data: "新值",
    });
    expect(loads).toBe(2);
  });

  it("请求已过期后显式 set/delete 均不可改动旧数据", async () => {
    const now = fakeNow();
    const attempts: Array<{ ok: boolean; name?: string }> = [];
    const attemptsDone = deferred<void>();
    const { svc } = await setupPlugin(async (address, _options, ctx) => {
      if (address === "seed") {
        await ctx.cache!.set("old", "旧值", TTL);
        return item("seeded");
      }
      if (address === "read") return item(await ctx.cache!.get("old"));
      now.mockReturnValue(550);
      attempts.push(await capture(() => ctx.cache!.set("old", "新值", TTL)));
      attempts.push(await capture(() => ctx.cache!.delete("old")));
      attemptsDone.resolve(undefined);
      return item("late");
    });

    await expect(svc.resolve(pluginRef("seed"))).resolves.toMatchObject({
      ok: true,
      data: "seeded",
    });
    await expect(svc.resolve(pluginRef("mutate"))).resolves.toMatchObject({
      ok: false,
      code: "OBJECT_TIMEOUT",
    });
    await attemptsDone.promise;
    expect(attempts).toEqual([
      { ok: false, name: "AbortError" },
      { ok: false, name: "AbortError" },
    ]);
    await expect(svc.resolve(pluginRef("read"))).resolves.toMatchObject({
      ok: true,
      data: "旧值",
    });
  });

  it.each([
    { label: "首个等待者超期、第二仍生效", at: 550, secondValid: true },
    { label: "两个等待者都超期", at: 850, secondValid: false },
  ])("两个真实请求共享加载：$label", async ({ at, secondValid }) => {
    const now = fakeNow();
    const gate = deferred<string>();
    const started = deferred<void>();
    let loads = 0;
    const { svc } = await setupPlugin(async (address, _options, ctx) => {
      if (address === "read") return item({ value: await ctx.cache!.get("shared") });
      const data = await ctx.cache!.remember("shared", TTL, () => {
        loads += 1;
        started.resolve(undefined);
        return gate.promise;
      });
      return item(data);
    });

    const first = svc.resolve(pluginRef("shared"));
    await started.promise;
    expect(loads).toBe(1);
    now.mockReturnValue(300);
    const second = svc.resolve(pluginRef("shared"));
    await vi.advanceTimersByTimeAsync(0);
    expect(loads).toBe(1);

    now.mockReturnValue(at);
    gate.resolve("共享值");
    await vi.advanceTimersByTimeAsync(0);
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome).toMatchObject({ ok: false, code: "OBJECT_TIMEOUT" });

    if (secondValid) {
      expect(secondOutcome).toMatchObject({ ok: true, data: "共享值" });
      await expect(svc.resolve(pluginRef("read"))).resolves.toMatchObject({
        ok: true,
        data: { value: "共享值" },
      });
      expect(loads).toBe(1);
      return;
    }
    expect(secondOutcome).toMatchObject({ ok: false, code: "OBJECT_TIMEOUT" });
    await expect(svc.resolve(pluginRef("read"))).resolves.toMatchObject({
      ok: true,
      data: { value: undefined },
    });
    await expect(svc.resolve(pluginRef("shared"))).resolves.toMatchObject({
      ok: true,
      data: "共享值",
    });
    expect(loads).toBe(2);
  });

  it("父 loader 超期且子加载无独立等待者时不留下子键", async () => {
    const now = fakeNow();
    const gate = deferred<string>();
    const started = deferred<void>();
    let childLoads = 0;
    const { svc } = await setupPlugin(async (address, _options, ctx) => {
      if (address === "read") {
        const parent = await ctx.cache!.get("parent");
        const child = await ctx.cache!.get("child");
        return item({ parent, child });
      }
      const data = await ctx.cache!.remember("parent", TTL, () =>
        ctx.cache!.remember("child", TTL, () => {
          childLoads += 1;
          started.resolve(undefined);
          return gate.promise;
        }));
      return item(data);
    });

    const pending = svc.resolve(pluginRef("parent"));
    await started.promise;
    now.mockReturnValue(550);
    gate.resolve("孩子迟到");
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toMatchObject({ ok: false, code: "OBJECT_TIMEOUT" });
    await expect(svc.resolve(pluginRef("read"))).resolves.toMatchObject({
      ok: true,
      data: { parent: undefined, child: undefined },
    });
    expect(childLoads).toBe(1);
  });

  it("首个等待者同步超期后，后来请求不复用旧任务并启动新 loader", async () => {
    const now = fakeNow();
    const oldGate = deferred<string>();
    const started = deferred<void>();
    let loads = 0;
    const { svc } = await setupPlugin(async (address, _options, ctx) => {
      if (address === "read") return item(await ctx.cache!.get("shared"));
      const data = await ctx.cache!.remember("shared", TTL, () => {
        loads += 1;
        if (loads === 1) {
          started.resolve(undefined);
          return oldGate.promise;
        }
        return "新值";
      });
      return item(data);
    });

    const first = svc.resolve(pluginRef("shared"));
    await started.promise;
    now.mockReturnValue(550);
    const second = svc.resolve(pluginRef("shared"));
    await vi.advanceTimersByTimeAsync(0);
    oldGate.resolve("迟到旧值");
    await vi.advanceTimersByTimeAsync(0);
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome).toMatchObject({ ok: false, code: "OBJECT_TIMEOUT" });
    expect(secondOutcome).toMatchObject({ ok: true, data: "新值" });
    expect(loads).toBe(2);
    await expect(svc.resolve(pluginRef("read"))).resolves.toMatchObject({
      ok: true,
      data: "新值",
    });
  });

  it("单源短期限同步超期时 single 超时且不写迟到缓存，新调用仍可读写", async () => {
    const now = fakeNow();
    const sourceId = `gateway.search:${PLUGIN_ID}`;
    let loads = 0;
    const engine: EngineProvider = {
      id: sourceId,
      group: "gateway.search",
      name: PLUGIN_ID,
      kind: "gateway",
      displayName: "期限探针",
      capabilities: () => [{ category: "general", requiresQuery: true }],
      timeoutMs: () => 100,
      available: () => true,
      runtime: {
        kind: "search",
        async search(_query, _options, ctx) {
          const data = await ctx.cache!.remember("k", TTL, () => {
            loads += 1;
            if (loads === 1) {
              now.mockReturnValue(150);
              return "迟到";
            }
            return "新值";
          });
          return {
            ok: true,
            latencyMs: 1,
            results: [{ ref: pluginRef("item"), text: String(data), score: 0.9 }],
          };
        },
      },
    };
    const { svc, loaded, settings } = await setupPlugin(
      async (_address, _options, ctx) => item({ value: (await ctx.cache!.get("k")) ?? null }),
      { engine },
    );
    setExternalEngineProviders(loaded.engines);
    try {
      const search = createRuntimeSearchService(settings, makeSecrets(), logger, {
        objectPlugins: loaded.objects,
      });
      const single = await search.single({ sourceId, query: "跨入口期限" });
      expect(single).toMatchObject({
        ok: false,
        code: ErrorCodes.SEARCH_TIMEOUT,
        metric: { called: true, status: "timeout" },
      });
      expect(loads).toBe(1);
      await expect(svc.resolve(pluginRef("read"))).resolves.toMatchObject({
        ok: true,
        data: { value: null },
      });
      const fresh = await search.single({ sourceId, query: "新调用" });
      expect(fresh).toMatchObject({
        ok: true,
        finalCount: 1,
        metric: { called: true, status: "success" },
      });
      expect(loads).toBe(2);
      await expect(svc.resolve(pluginRef("read"))).resolves.toMatchObject({
        ok: true,
        data: { value: "新值" },
      });
    } finally {
      resetExternalEngineProvidersForTests();
    }
  });

  it.each([
    { action: "remember", seed: null, after: null, retry: "新值" },
    { action: "set", seed: "旧值", after: "旧值", retry: "新值" },
    { action: "delete", seed: "旧值", after: "旧值", retry: null },
  ])("真实事务写入后跨期回滚：$action", async ({ action, seed, after, retry }) => {
    const now = fakeNow();
    const { svc } = await setupPlugin(async (address, _options, ctx) => {
      if (address === "read") return item((await ctx.cache!.get("k")) ?? null);
      if (address === "seed") {
        await ctx.cache!.set("k", "旧值", TTL);
        return item("seeded");
      }
      if (address === "remember") return item(await ctx.cache!.remember("k", TTL, () => "新值"));
      if (address === "set") {
        await ctx.cache!.set("k", "新值", TTL);
        return item("set");
      }
      if (address === "delete") {
        await ctx.cache!.delete("k");
        return item("deleted");
      }
      return item(address);
    });
    if (seed !== null) await svc.resolve(pluginRef("seed"));
    const { StatementSync } = process.getBuiltinModule("node:sqlite")!;
    const originalRun = StatementSync.prototype.run;
    let triggered = false;
    // 执行真实 SQL 后模拟同步耗时，事务仍有机会在 COMMIT 前回滚。
    const spy = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
      this: import("node:sqlite").StatementSync,
      ...args: Parameters<typeof originalRun>
    ) {
      const result = originalRun.apply(this, args);
      const sql = this.sourceSQL;
      const target = sql.includes("INSERT INTO cache(") || sql.includes("DELETE FROM cache WHERE scope = ? AND key = ?");
      if (!triggered && target) {
        triggered = true;
        now.mockReturnValue(550);
      }
      return result;
    });
    let first;
    try {
      first = await svc.resolve(pluginRef(action));
    } finally {
      spy.mockRestore();
    }
    expect(first).toMatchObject({ ok: false, code: "OBJECT_TIMEOUT" });
    expect(triggered).toBe(true);
    await expect(svc.resolve(pluginRef("read"))).resolves.toMatchObject({ ok: true, data: after });
    await expect(svc.resolve(pluginRef(action))).resolves.toMatchObject({ ok: true });
    await expect(svc.resolve(pluginRef("read"))).resolves.toMatchObject({ ok: true, data: retry });
  });
});
