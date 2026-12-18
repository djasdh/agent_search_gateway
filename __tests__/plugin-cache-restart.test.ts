import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cacheStoreAvailable } from "../src/extensions/cache-store.js";
import { extensionsDir } from "../src/extensions/loader.js";
import type { SeedOutput, VerifyOutput } from "./helpers/plugin-cache-process.js";

const TSX_CLI = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const PROCESS_PATH = fileURLToPath(new URL("./helpers/plugin-cache-process.ts", import.meta.url));
const roots: string[] = [];

const CACHED_ENTRY = `
let loads = 0;
export const fetch = {
  match: () => true,
  async fetch(url, ctx) {
    const value = !ctx.cache
      ? "nocache:" + url.pathname + ":" + process.pid + ":" + (++loads)
      : await ctx.cache.remember("shared", 600000, () =>
          url.pathname + ":" + process.pid + ":" + (++loads));
    return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from(value, "utf8") };
  },
};
`;

const UNUSED_ENTRY = `
let calls = 0;
export const fetch = {
  match: () => true,
  async fetch(url) {
    const text = url.pathname + ":" + process.pid + ":" + (++calls);
    return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from(text, "utf8") };
  },
};
`;

function writePlugin(root: string, id: string, entry: string): void {
  const dir = join(extensionsDir(root), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id, name: id, version: "1.0.0", api_version: 2,
    provides: ["fetch"], entry: "index.mjs", services: ["cache"],
  }));
  writeFileSync(join(dir, "index.mjs"), entry);
}

function runChild<T>(root: string, unusedRoot: string, phase: string): T {
  const child = spawnSync(process.execPath, [TSX_CLI, PROCESS_PATH, root, unusedRoot, phase], {
    cwd: root,
    encoding: "utf8",
    timeout: 15_000,
  });
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout) as T;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!cacheStoreAvailable())("插件持久缓存真实进程重启（A-08/C-03）", () => {
  it("独立 Node 进程重启后按插件与账户隔离复用，关闭缓存不命中，未使用不建库", () => {
    const base = mkdtempSync(join(tmpdir(), "asg-plugin-cache-restart-"));
    roots.push(base);
    const root = join(base, "gateway");
    const unusedRoot = join(base, "unused");
    mkdirSync(root, { recursive: true });
    mkdirSync(unusedRoot, { recursive: true });
    writePlugin(root, "alpha", CACHED_ENTRY);
    writePlugin(root, "beta", CACHED_ENTRY);
    writePlugin(unusedRoot, "unused", UNUSED_ENTRY);

    const seed = runChild<SeedOutput>(root, unusedRoot, "seed");
    const alphaSeed = `/alpha/k:${seed.pid}:1`;
    const betaSeed = `/beta/k:${seed.pid}:1`;
    expect({ alphaA: seed.alphaA, betaA: seed.betaA }).toEqual({ alphaA: alphaSeed, betaA: betaSeed });
    expect(existsSync(join(root, "data", "plugin-cache.sqlite"))).toBe(true);

    const verify = runChild<VerifyOutput>(root, unusedRoot, "verify");
    expect(verify.pid).not.toBe(seed.pid);
    expect(verify.alphaA).toBe(alphaSeed);
    expect(verify.betaA).toBe(betaSeed);
    expect(verify.alphaB).toBe(`/alpha/k:${verify.pid}:1`);
    expect(verify.alphaAAfter).toBe(alphaSeed);
    expect(verify.disabled).toHaveLength(2);
    expect(verify.disabled[0]).toMatch(new RegExp(`^nocache:/alpha/k:${verify.pid}:\\d+$`));
    expect(verify.disabled[1]).toMatch(new RegExp(`^nocache:/alpha/k:${verify.pid}:\\d+$`));
    expect(verify.disabled[1]).not.toBe(verify.disabled[0]);
    expect(verify.unused).toEqual([`/unused/k:${verify.pid}:1`, `/unused/k:${verify.pid}:2`]);
    expect(verify.unusedDb).toBe(false);
    expect(existsSync(join(unusedRoot, "data", "plugin-cache.sqlite"))).toBe(false);
  }, 20_000);
});
