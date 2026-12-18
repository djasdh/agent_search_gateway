import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadExtensions, type LoadedExtensions } from "../../src/extensions/loader.js";
import { createExtensionServices } from "../../src/extensions/services.js";
import type { PluginCacheSettings } from "../../src/settings/index.js";

export interface SeedOutput {
  pid: number;
  alphaA: string;
  betaA: string;
}

export interface VerifyOutput {
  pid: number;
  alphaA: string;
  betaA: string;
  alphaB: string;
  alphaAAfter: string;
  disabled: string[];
  unused: string[];
  unusedDb: boolean;
}

const ENABLED: PluginCacheSettings = { enabled: true, max_bytes: 1 << 20, max_entries: 100 };
const DISABLED: PluginCacheSettings = { ...ENABLED, enabled: false };
const ACCOUNTS_A = { alpha: "account-a", beta: "account-a" };

async function withGateway<T>(
  root: string,
  settings: PluginCacheSettings,
  accounts: Record<string, string>,
  run: (loaded: LoadedExtensions) => Promise<T>,
): Promise<T> {
  const services = createExtensionServices(root, settings);
  try {
    const extensionConfig = Object.fromEntries(
      Object.entries(accounts).map(([id, storage_account]) => [id, { storage_account }]),
    );
    const loaded = await loadExtensions(root, { services, extensionConfig });
    if (loaded.errors.length > 0) throw new Error(`扩展加载失败：${JSON.stringify(loaded.errors)}`);
    return await run(loaded);
  } finally {
    services.close();
  }
}

async function invoke(loaded: LoadedExtensions, id: string, path: string): Promise<string> {
  const plugin = loaded.fetch.find((item) => item.id === id);
  if (!plugin) throw new Error(`缺少插件：${id}`);
  const result = await plugin.fetch(new URL(`https://cache.test${path}`), {});
  if (!result.ok || !result.bytes) throw new Error(`插件调用失败：${id}`);
  return result.bytes.toString("utf8");
}

async function seed(root: string): Promise<SeedOutput> {
  return withGateway(root, ENABLED, ACCOUNTS_A, async (loaded) => ({
    pid: process.pid,
    alphaA: await invoke(loaded, "alpha", "/alpha/k"),
    betaA: await invoke(loaded, "beta", "/beta/k"),
  }));
}

async function verify(root: string, unusedRoot: string): Promise<VerifyOutput> {
  const current = await withGateway(root, ENABLED, ACCOUNTS_A, async (loaded) => ({
    alphaA: await invoke(loaded, "alpha", "/alpha/k"),
    betaA: await invoke(loaded, "beta", "/beta/k"),
  }));
  const alphaB = await withGateway(root, ENABLED, { alpha: "account-b" }, (loaded) =>
    invoke(loaded, "alpha", "/alpha/k"));
  const alphaAAfter = await withGateway(root, ENABLED, { alpha: "account-a" }, (loaded) =>
    invoke(loaded, "alpha", "/alpha/k"));
  const disabled = await withGateway(root, DISABLED, { alpha: "account-a" }, async (loaded) => [
    await invoke(loaded, "alpha", "/alpha/k"),
    await invoke(loaded, "alpha", "/alpha/k"),
  ]);
  const unused = await withGateway(unusedRoot, ENABLED, { unused: "account-a" }, async (loaded) => [
    await invoke(loaded, "unused", "/unused/k"),
    await invoke(loaded, "unused", "/unused/k"),
  ]);
  return {
    pid: process.pid,
    ...current,
    alphaB,
    alphaAAfter,
    disabled,
    unused,
    unusedDb: existsSync(join(unusedRoot, "data", "plugin-cache.sqlite")),
  };
}

const [root, unusedRoot, phase] = process.argv.slice(2);
if (!root || !unusedRoot || !phase) throw new Error("参数：root unusedRoot phase");
const output = phase === "seed" ? await seed(root) : await verify(root, unusedRoot);
process.stdout.write(JSON.stringify(output));
