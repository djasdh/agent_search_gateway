import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginCache } from "../../src/extensions/cache.js";
import { cacheStoreAvailable } from "../../src/extensions/cache-store.js";
import { extensionsDir, loadExtensions } from "../../src/extensions/loader.js";
import type { ObjectResolveFunction } from "../../src/extensions/objects.js";
import {
  createExtensionServices,
  type ExtensionServices,
} from "../../src/extensions/services.js";
import { defaultSettings } from "../../src/settings/index.js";

const roots: string[] = [];
const servicesList: ExtensionServices[] = [];

afterEach(() => {
  for (const services of servicesList.splice(0)) services.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function gate() {
  const value = deferred<void>();
  return { promise: value.promise, open: () => value.resolve(undefined) };
}

async function setupPlugin(resolve: ObjectResolveFunction) {
  const root = mkdtempSync(join(tmpdir(), "asg-cache-lifecycle-"));
  roots.push(root);
  const dir = join(extensionsDir(root), "cache-probe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id: "cache-probe",
    name: "缓存探针",
    version: "1.0.0",
    api_version: 2,
    provides: [],
    entry: "index.mjs",
    services: ["cache"],
    objects: [{ type: "item", schema: { type: "object" } }],
  }));
  const services = createExtensionServices(root, defaultSettings().plugin_cache);
  servicesList.push(services);
  const loaded = await loadExtensions(root, {
    services,
    importModule: async () => ({ resolve }),
  });
  expect(loaded.errors).toEqual([]);
  const plugin = loaded.objects.get("cache-probe");
  expect(plugin).toBeDefined();
  return plugin!;
}

function ensureAbortError(error: unknown): Error {
  if (error instanceof Error && error.name === "AbortError") return error;
  throw error;
}

async function tryStaleWrites(key: string, cache: PluginCache, outcomes: string[]): Promise<void> {
  const attempts: Array<[string, () => Promise<unknown>]> = [
    ["set", () => cache.set(key, "stale", 60_000)],
    ["remember", () => cache.remember(key, 60_000, () => "stale2")],
    ["delete", () => cache.delete(key)],
  ];
  for (const [name, run] of attempts) {
    try {
      await run();
      outcomes.push(`${name}:ok`);
    } catch (error) {
      outcomes.push(`${name}:${error instanceof Error ? error.name : "unknown"}`);
    }
  }
}

describe.skipIf(!cacheStoreAvailable())("缓存生命周期（真实插件入口）", () => {
  it("P01：A 请求取消但 B 请求仍等待时，首 loader 用闭包 ctx.cache 操作其它键仍正常", async () => {
    const started = gate();
    const release = gate();
    let calls = 0;
    const plugin = await setupPlugin(async (address, _options, ctx) => {
      if (address === "read-side") {
        const value = await ctx.cache!.get("side");
        return { type: "item", data: { value: value ?? null } };
      }
      const data = await ctx.cache!.remember("shared", 60_000, async () => {
        calls += 1;
        started.open();
        await release.promise;
        await ctx.cache!.set("side", { n: 1 }, 60_000);
        const side = await ctx.cache!.get("side");
        await ctx.cache!.delete("side");
        const child = await ctx.cache!.remember("child", 60_000, () => "inner");
        return { calls, side, child };
      });
      return { type: "item", data };
    });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = plugin.resolve("key", { signal: firstController.signal });
    const second = plugin.resolve("key", { signal: secondController.signal });
    const firstCaught = first.catch((error) => error);
    await started.promise;
    firstController.abort();
    expect(await firstCaught).toMatchObject({ name: "AbortError" });
    release.open();
    await expect(second).resolves.toMatchObject({
      type: "item",
      data: { calls: 1, side: { n: 1 }, child: "inner" },
    });
    const side = await plugin.resolve("read-side", { signal: new AbortController().signal });
    expect(side).toMatchObject({ data: { value: null } });
    expect(calls).toBe(1);
  }, 2_000);

  it("P02：loader 内注册 EventEmitter，外部异步 emit 后用原句柄 remember 同键报 CacheError", async () => {
    const emitter = new EventEmitter();
    const started = gate();
    const plugin = await setupPlugin(async (address, _options, ctx) => {
      if (address === "retry") {
        const data = await ctx.cache!.remember("em-key", 60_000, () => "fresh");
        return { type: "item", data };
      }
      const data = await ctx.cache!.remember("em-key", 60_000, () => new Promise<unknown>((resolve) => {
        started.open();
        emitter.once("go", () => resolve(ctx.cache!.remember("em-key", 60_000, () => "inner")));
      }));
      return { type: "item", data };
    });
    const pending = plugin.resolve("key", { signal: new AbortController().signal });
    const caught = pending.catch((error) => error);
    await started.promise;
    emitter.emit("go");
    expect(await caught).toMatchObject({ name: "CacheError" });
    const retry = await plugin.resolve("retry", { signal: new AbortController().signal });
    expect(retry).toMatchObject({ type: "item", data: "fresh" });
  }, 2_000);

  it.each(["set", "delete"] as const)("P03：真实入口成功 %s 后，活跃请求的旧 loader 主动重入/写入不能恢复失效数据", async (action) => {
    const key = `p03-${action}`;
    const started = gate();
    const releaseOldLoader = gate();
    const oldLoaderDone = gate();
    const caughtAbort = gate();
    const allowRead = gate();
    const readDone = deferred<unknown>();
    const allowReturn = gate();
    const outcomes: string[] = [];
    const plugin = await setupPlugin(async (address, _options, ctx) => {
      if (address === "action") {
        if (action === "set") await ctx.cache!.set(key, "fresh", 60_000);
        else await ctx.cache!.delete(key);
        await ctx.cache!.set("other", "visible", 60_000);
        return { type: "item", data: "action" };
      }
      if (address === "read") {
        const value = await ctx.cache!.get(key);
        return { type: "item", data: { value: value ?? null } };
      }
      const caught = await ctx.cache!.remember(key, 60_000, async () => {
        started.open();
        await releaseOldLoader.promise;
        await tryStaleWrites(key, ctx.cache!, outcomes);
        oldLoaderDone.open();
        return "late";
      }).then(
        () => { throw new Error("A 请求不应加载成功"); },
        (error: unknown) => error,
      );
      const abortError = ensureAbortError(caught);
      caughtAbort.open();
      await allowRead.promise;
      const other = await ctx.cache!.get("other");
      readDone.resolve(other);
      await allowReturn.promise;
      return { type: "item", data: { caught: abortError.name, other } };
    });
    const loaderController = new AbortController();
    const loader = plugin.resolve("watch", { signal: loaderController.signal });
    const loaderOutcome = loader.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    const premature = loaderOutcome.then(() => {
      throw new Error("A 请求过早结束");
    });
    await started.promise;
    await plugin.resolve("action", { signal: new AbortController().signal });
    await Promise.race([caughtAbort.promise, premature]);
    allowRead.open();
    expect(await Promise.race([readDone.promise, premature])).toBe("visible");
    releaseOldLoader.open();
    await oldLoaderDone.promise;
    expect(outcomes).toEqual(["set:AbortError", "remember:AbortError", "delete:AbortError"]);
    const checked = await plugin.resolve("read", { signal: new AbortController().signal });
    expect(checked).toMatchObject({ data: { value: action === "set" ? "fresh" : null } });
    allowReturn.open();
    expect(await loaderOutcome).toMatchObject({
      ok: true,
      value: { type: "item", data: { caught: "AbortError", other: "visible" } },
    });
    expect(loaderController.signal.aborted).toBe(false);
  }, 2_000);

  it("P03：嵌套任务被外部独立请求合并后，父请求取消不会误杀子任务", async () => {
    const childStarted = gate();
    const childGate = gate();
    let childAborted = true;
    const plugin = await setupPlugin(async (address, _options, ctx) => {
      if (address === "join-child") {
        const data = await ctx.cache!.remember("child", 60_000, () => {
          throw new Error("不应重新加载");
        });
        return { type: "item", data };
      }
      if (address === "read-child") {
        return { type: "item", data: { value: await ctx.cache!.get("child") } };
      }
      const data = await ctx.cache!.remember("parent", 60_000, () =>
        ctx.cache!.remember("child", 60_000, async (signal) => {
          childAborted = false;
          signal.addEventListener("abort", () => { childAborted = true; }, { once: true });
          childStarted.open();
          await childGate.promise;
          await ctx.cache!.set("child-side", "ok", 60_000);
          return "child-value";
        }));
      return { type: "item", data };
    });
    const parentController = new AbortController();
    const parent = plugin.resolve("parent", { signal: parentController.signal });
    const parentCaught = parent.catch((error) => error);
    await childStarted.promise;
    const external = plugin.resolve("join-child", { signal: new AbortController().signal });
    await Promise.resolve();
    parentController.abort();
    expect(await parentCaught).toMatchObject({ name: "AbortError" });
    expect(childAborted).toBe(false);
    childGate.open();
    await expect(external).resolves.toMatchObject({ type: "item", data: "child-value" });
    const read = await plugin.resolve("read-child", { signal: new AbortController().signal });
    expect(read).toMatchObject({ data: { value: "child-value" } });
  }, 2_000);
});
