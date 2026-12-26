import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheStoreAvailable } from "../src/extensions/cache-store.js";
import { extensionsDir, loadExtensions } from "../src/extensions/loader.js";
import { createExtensionServices, type ExtensionServices } from "../src/extensions/services.js";
import type { FetchProvider, FetchProviderContext } from "../src/fetch/plugins/types.js";
import { createFetchProviderRegistry } from "../src/fetch/plugins/registry.js";
import { createFetchService } from "../src/fetch/service.js";
import { Logger } from "../src/logger.js";
import { defaultSettings } from "../src/settings/index.js";
import { hangUntilAbort, makeFetchStub } from "./helpers/network.js";
import { fetchServiceDeps, makeSettings } from "./helpers/settings.js";

const logger = new Logger("error");
let root: string;
let services: ExtensionServices;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "asg-fetch-signal-"));
  services = createExtensionServices(root, defaultSettings().plugin_cache);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  services.close();
  rmSync(root, { recursive: true, force: true });
});
interface Probe {
  metadata: Array<{ hook: string; keys: string[] }>;
  fetch: Array<{ keys: string[]; signal?: AbortSignal }>;
  calls: number; loaderCalls: number; loaderSignals: AbortSignal[];
  started: Promise<void>; stopped: Promise<void>;
  markStarted: () => void; markStopped: () => void;
}
function makeProbe(): Probe {
  let markStarted!: () => void;
  let markStopped!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const stopped = new Promise<void>((resolve) => { markStopped = resolve; });
  return { metadata: [], fetch: [], calls: 0, loaderCalls: 0, loaderSignals: [], started, stopped, markStarted, markStopped };
}
function install(servicesDeclared?: string[]): void {
  const dir = join(extensionsDir(root), "signal-probe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id: "signal-probe", name: "Signal Probe", version: "1.0.0", api_version: 2,
    provides: ["fetch"], entry: "index.mjs",
    ...(servicesDeclared ? { services: servicesDeclared } : {}),
    config_schema: { type: "object", properties: { marker: { type: "string", default: "m" } } },
  }));
}
async function load(module: Record<string, unknown>): Promise<FetchProvider> {
  const loaded = await loadExtensions(root, {
    services, importModule: async () => module,
    extensionConfig: { "signal-probe": { config: { marker: "own" } } },
    extensionSecrets: { "signal-probe": { cookie: "own" } },
  });
  expect(loaded.errors).toEqual([]);
  return loaded.fetch[0]!;
}
function createSvc(provider: FetchProvider, timeoutMs = 5000) {
  const deps = fetchServiceDeps(makeSettings({
    ad_filter: { enabled: false, level: "off" }, browser: { enabled: false },
    fetch: { timeout_ms: timeoutMs, max_bytes: 65536, block_private_ips: false, download_dir: join(root, "dl") },
  }));
  deps.plugins.registry = createFetchProviderRegistry([provider]);
  return createFetchService(deps, logger);
}
function metadataHook(probe: Probe, hook: string) {
  return (ctx: Record<string, unknown>): boolean => {
    probe.metadata.push({ hook, keys: Object.keys(ctx).sort() });
    return true;
  };
}
function expectHostIsolation(provider: FetchProvider, probe: Probe, declareCache: boolean): void {
  const host = {
    pluginConfig: { marker: "host" },
    signal: AbortSignal.abort(), cache: { get: async () => "host" },
    settings: { fetch: { timeout_ms: 1 } }, secrets: { demo: "host" }, logger: { debug: () => {} },
  };
  expect(provider.enabled!(host)).toBe(true);
  expect(provider.available!(host)).toBe(true);
  expect(probe.metadata.length).toBeGreaterThanOrEqual(3);
  for (const item of probe.metadata) expect(item.keys).toEqual(["pluginConfig", "pluginSecrets"]);
  expect(probe.fetch[0]!.keys).toEqual([...(declareCache ? ["cache"] : []), "pluginConfig", "pluginSecrets", "signal"]);
  expect(probe.fetch[0]!.signal).toBeInstanceOf(AbortSignal);
}
function pendingModule(probe: Probe): Record<string, unknown> {
  const fetch: FetchProvider["fetch"] = async (url, ctx) => {
    probe.calls += 1;
    probe.fetch.push({ keys: Object.keys(ctx).sort(), signal: ctx.signal });
    probe.markStarted();
    try {
      const res = await globalThis.fetch(url, { signal: ctx.signal });
      return { ok: true, status: res.status, contentType: "text/plain", bytes: Buffer.from(await res.text()) };
    } catch (error) {
      if (!ctx.signal?.aborted) throw error;
      probe.markStopped();
      return { ok: false, errorCode: "PLUGIN_ABORTED", errorMessage: "aborted" };
    }
  };
  return {
    fetch: {
      match: (url: URL) => url.hostname === "signal.test",
      enabled: metadataHook(probe, "enabled"), available: metadataHook(probe, "available"), fetch,
    },
  };
}
async function setupPending(declareCache: boolean, timeoutMs = 5000) {
  install(declareCache ? ["cache"] : undefined);
  const probe = makeProbe();
  const provider = await load(pendingModule(probe));
  const stub = makeFetchStub((_url, init) => hangUntilAbort(init.signal));
  vi.stubGlobal("fetch", stub.fetch);
  return { probe, provider, stub, svc: createSvc(provider, timeoutMs) };
}
const cacheCases = cacheStoreAvailable() ? [false, true] : [false];
const stopCases = cacheCases.flatMap((declareCache) => [false, true].map((timeout) => ({ declareCache, timeout })));

describe("fetch 插件请求级 signal（loadExtensions → FetchService）", () => {
  it.each(stopCases)("声明 cache=$declareCache 超时=$timeout：取消/超时中止插件自身网络", async ({ declareCache, timeout }) => {
    const { probe, provider, stub, svc } = await setupPending(declareCache, timeout ? 100 : 5000);
    const controller = new AbortController();
    vi.useFakeTimers();
    const pending = svc.fetch({ url: "https://signal.test/request", signal: controller.signal });
    await probe.started;
    expectHostIsolation(provider, probe, declareCache);
    expect(stub.calls[0]!.init.signal).toBe(probe.fetch[0]!.signal!);
    if (timeout) await vi.advanceTimersByTimeAsync(100);
    else controller.abort();
    expect(await pending).toMatchObject({
      ok: false, code: "FETCH_TIMEOUT", text: expect.stringContaining(timeout ? "超时" : "取消"),
    });
    await probe.stopped;
    expect(probe.fetch[0]!.signal!.aborted).toBe(true);
    expect(stub.calls[0]!.init.signal!.aborted).toBe(true);
    expect(probe.calls).toBe(1);
    if (timeout) expect(vi.getTimerCount()).toBe(0);
  });
  it.skipIf(!cacheStoreAvailable())("声明 cache：共享等待者取消独立，缓存只加载一次", async () => {
    install(["cache"]);
    const probe = makeProbe();
    const provider = await load({
      fetch: {
        match: (url: URL) => url.hostname === "cache-signal.test",
        enabled: metadataHook(probe, "enabled"), available: metadataHook(probe, "available"),
        async fetch(url: URL, ctx: FetchProviderContext) {
          probe.calls += 1;
          probe.fetch.push({ keys: Object.keys(ctx).sort(), signal: ctx.signal });
          probe.markStarted();
          try {
            const value = await ctx.cache!.remember(url.pathname, 60000, async (sharedSignal) => {
              probe.loaderCalls += 1;
              probe.loaderSignals.push(sharedSignal);
              return await (await globalThis.fetch(url, { signal: sharedSignal })).text();
            });
            return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from(String(value)) };
          } catch {
            return { ok: false, errorCode: "CACHE_FAILED", errorMessage: "failed" };
          }
        },
      },
    });
    const svc = createSvc(provider);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const stub = makeFetchStub(async (_url, init) => {
      await Promise.race([gate, hangUntilAbort(init.signal)]);
      return new Response("shared-value");
    });
    vi.stubGlobal("fetch", stub.fetch);
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = svc.fetch({ url: "https://cache-signal.test/shared", signal: firstController.signal });
    const second = svc.fetch({ url: "https://cache-signal.test/shared", signal: secondController.signal });
    await probe.started;
    expectHostIsolation(provider, probe, true);
    expect(probe).toMatchObject({ calls: 2, loaderCalls: 1 });
    expect(stub.calls).toHaveLength(1);
    const sharedSignal = probe.loaderSignals[0]!;
    expect(stub.calls[0]!.init.signal).toBe(sharedSignal);
    expect(probe.fetch[0]!.signal).not.toBe(probe.fetch[1]!.signal);
    firstController.abort();
    expect(await first).toMatchObject({ ok: false, code: "FETCH_TIMEOUT", text: expect.stringContaining("取消") });
    await Promise.resolve();
    expect(probe.fetch[0]!.signal?.aborted).toBe(true);
    expect(probe.fetch[1]!.signal?.aborted).toBe(false);
    expect(sharedSignal.aborted).toBe(false);
    expect(stub.calls[0]!.init.signal?.aborted).toBe(false);
    let secondSettled = false;
    void second.finally(() => { secondSettled = true; });
    await Promise.resolve();
    expect(secondSettled).toBe(false);
    release();
    expect(await second).toEqual({ ok: true, text: "shared-value", source: "signal-probe", url: "https://cache-signal.test/shared", offset: 0, next_offset: null, truncated: false });
    expect(await svc.fetch({ url: "https://cache-signal.test/shared" })).toEqual({ ok: true, text: "shared-value", source: "signal-probe", url: "https://cache-signal.test/shared", offset: 0, next_offset: null, truncated: false });
    expect(probe).toMatchObject({ calls: 3, loaderCalls: 1 });
    expect(stub.calls).toHaveLength(1);
  });
});
