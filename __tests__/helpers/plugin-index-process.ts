import type { EngineProviderContext } from "../../src/engines/provider.js";
import { loadExtensions, type LoadedExtensions } from "../../src/extensions/loader.js";
import {
  createBrowserPool,
  createFetchStoreRuntime,
  extensionRuntimeResources,
  probeEmbeddingProvider,
} from "../../src/extensions/runtime-resources.js";
import { createExtensionServices } from "../../src/extensions/services.js";
import type { EmbeddingProvider } from "../../src/search/embedding/provider.js";
import type { Settings } from "../../src/settings/index.js";
import { createSilentLogger } from "./logger.js";
import { makeIndexFixtureSettings } from "./plugin-index-plugin.js";
import { makeSecrets } from "./settings.js";

export interface ProcessHit {
  ref?: unknown;
  text?: unknown;
  version?: unknown;
  range?: unknown;
  similarity?: unknown;
}

export interface SeedOutput {
  pid: number;
}

export interface VerifyOutput {
  pid: number;
  alphaA: ProcessHit[];
  betaA: ProcessHit[];
  alphaB: ProcessHit[];
}

type ExtensionConfig = Record<string, { storage_account: string }>;

const logger = createSilentLogger();

function accountConfig(alphaAccount: string, betaAccount: string): ExtensionConfig {
  return {
    alpha: { storage_account: alphaAccount },
    beta: { storage_account: betaAccount },
  };
}

async function withGateway<T>(
  root: string,
  settings: Settings,
  provider: EmbeddingProvider,
  dim: number,
  extensionConfig: ExtensionConfig,
  run: (loaded: LoadedExtensions) => Promise<T>,
): Promise<T> {
  const pool = createBrowserPool(settings, makeSecrets(), logger);
  const storeRuntime = createFetchStoreRuntime(settings, logger, { sweep: false });
  const resources = extensionRuntimeResources({
    settings, provider, dim, pool, store: storeRuntime.store,
  });
  const services = createExtensionServices(root, settings.plugin_cache, logger, resources);
  try {
    const loaded = await loadExtensions(root, { services, logger, extensionConfig });
    if (loaded.errors.length > 0) throw new Error(`扩展加载失败：${JSON.stringify(loaded.errors)}`);
    return await run(loaded);
  } finally {
    services.close();
    storeRuntime.close();
    await pool.closeAll().catch(() => {});
  }
}

async function invokeEngine(loaded: LoadedExtensions, id: string, query: string): Promise<unknown[]> {
  const engine = loaded.engines.find((item) => item.id === `gateway.search:${id}`);
  if (!engine?.runtime) throw new Error(`缺少插件搜索引擎：${id}`);
  const ctx: EngineProviderContext = { config: {}, secrets: {} };
  const result = await engine.runtime.search(
    query, { categories: [id], signal: new AbortController().signal }, ctx,
  );
  if (!result.ok) throw new Error(`插件执行失败：${JSON.stringify(result.error)}`);
  return result.results;
}

async function findHits(loaded: LoadedExtensions, id: string, query: string): Promise<ProcessHit[]> {
  const results = await invokeEngine(loaded, id, `find:${query}`) as Array<{ text?: unknown }>;
  const text = typeof results[0]?.text === "string" ? results[0].text : "";
  if (!text.startsWith("RESULT:")) throw new Error(`插件未返回结果载荷：${text}`);
  const payload = JSON.parse(text.slice("RESULT:".length)) as { hits?: unknown };
  return Array.isArray(payload.hits) ? (payload.hits as ProcessHit[]) : [];
}

function seed(
  root: string,
  settings: Settings,
  provider: EmbeddingProvider,
  dim: number,
): Promise<SeedOutput> {
  return withGateway(root, settings, provider, dim, accountConfig("account-a", "account-a"), async (loaded) => {
    await invokeEngine(loaded, "alpha", "seed");
    await invokeEngine(loaded, "alpha", "seed-again");
    return { pid: process.pid };
  });
}

async function verify(
  root: string,
  settings: Settings,
  provider: EmbeddingProvider,
  dim: number,
): Promise<VerifyOutput> {
  const first = await withGateway(
    root, settings, provider, dim, accountConfig("account-a", "account-a"), async (loaded) => ({
      alphaA: await findHits(loaded, "alpha", "第二条"),
      betaA: await findHits(loaded, "beta", "第二条"),
    }),
  );
  const alphaB = await withGateway(
    root, settings, provider, dim, accountConfig("account-b", "account-a"),
    (loaded) => findHits(loaded, "alpha", "第二条"),
  );
  return { pid: process.pid, ...first, alphaB };
}

const [root, phase, embeddingUrl] = process.argv.slice(2);
if (!root || !phase || !embeddingUrl) throw new Error("参数：root phase embeddingUrl");
const settings = makeIndexFixtureSettings({ root, embeddingUrl, ids: ["alpha", "beta"] });
const { provider, probe, dim } = await probeEmbeddingProvider(settings.embedding, "", logger);
if (!probe.ok || dim <= 0) throw new Error(probe.detail ?? "embedding 探针失败");
const output = phase === "seed"
  ? await seed(root, settings, provider, dim)
  : await verify(root, settings, provider, dim);
process.stdout.write(JSON.stringify(output));
