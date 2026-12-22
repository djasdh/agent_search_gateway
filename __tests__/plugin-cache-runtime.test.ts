import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyOverrides, createFormalRuntimeFactory } from "../bench/runtime.js";
import { cacheStoreAvailable } from "../src/extensions/cache-store.js";
import { extensionsDir } from "../src/extensions/loader.js";
import { Logger } from "../src/logger.js";
import { closeGatewayRuntime, createServer } from "../src/server.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";

// 用插件自身的门闩控制并发先后：第五次实际进入后才允许共享 loader 返回。
const entry = `
  let calls = 0, loads = 0, release, markStarted, markCancelled;
  const gate = new Promise(resolve => { release = resolve; });
  export const started = new Promise(resolve => { markStarted = resolve; });
  export const cancelled = new Promise(resolve => { markCancelled = resolve; });
  export const fetch = {
    match: url => url.hostname === 'cache.test',
    async fetch(url, { cache }) {
      const n = ++calls;
      const value = cache.remember(url.pathname, 60000, async signal => {
        const count = ++loads;
        if (url.pathname === '/slow' && count === 1) {
          markStarted();
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          markCancelled();
          return '迟到的旧值';
        }
        if (url.pathname === '/shared') await gate;
        return '加载' + count;
      });
      if (n === 5) release();
      return { ok: true, contentType: 'text/plain', bytes: Buffer.from('调用' + n + ':' + await value) };
    },
  };
  export const probe = { loads: () => loads, calls: () => calls };
  export const engine = {
    id: 'gateway.search:probe', group: 'gateway.search', name: 'probe',
    capabilities: () => [{ category: 'probe', own: true }],
    runtime: {
      kind: 'search',
      async search(query, options, { cache }) {
        const text = await cache.get('/shared');
        const results = text ? [{ ref: 'web@https://cache.test/shared', text }] : [];
        return { ok: true, latencyMs: 0, results };
      },
    },
  };
`;

const logger = new Logger("error");
const secrets = makeSecrets();
const clients: Client[] = [];
let root: string;
let modulePath: string;
let settings: ReturnType<typeof makeSettings>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "asg-cache-mcp-"));
  const dir = join(extensionsDir(root), "cache-probe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id: "cache-probe", name: "缓存探针", version: "1.0.0", api_version: 2,
    entry: "index.mjs", provides: ["fetch", "search"], services: ["cache"],
  }));
  modulePath = join(dir, "index.mjs");
  writeFileSync(modulePath, entry);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  settings = makeSettings({
    ad_filter: { enabled: false, level: "off" }, browser: { enabled: false },
    fetch: { download_dir: join(root, "downloads") },
  });
});

async function session(): Promise<Client> {
  const server = await createServer(settings, secrets, logger);
  const client = new Client({ name: "cache-test", version: "1" });
  clients.push(client);
  const [outbound, inbound] = InMemoryTransport.createLinkedPair();
  await server.connect(inbound);
  await client.connect(outbound);
  return client;
}

async function stop() {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await closeGatewayRuntime();
}

afterEach(async () => {
  await stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!cacheStoreAvailable())("网关插件持久缓存", () => {
  it("五个 MCP 会话共享一次加载，正式 bench、重启与 TTL 边界都复用真实存储", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    expect(vi.getTimerCount(), "测试开始不应有遗留计时器").toBe(0);
    const fetch = (client: Client) => client.callTool({ name: "fetch", arguments: { target: "https://cache.test/shared" } });
    const sessions = await Promise.all(Array.from({ length: 5 }, session));
    expect(vi.getTimerCount(), "会话运行期只保留 fetch 产物清扫计时器").toBe(1);
    const results = await Promise.all(sessions.map(fetch));
    expect(results.map((r) => r.content)).toEqual([1, 2, 3, 4, 5].map((n) => [
      { type: "text", text: `调用${n}:加载1\n\n来源：cache-probe` },
    ]));
    const probe = await import(pathToFileURL(modulePath).href) as {
      probe: { loads(): number; calls(): number };
    };
    expect(probe.probe.loads(), "五个会话共享一次真实 loader").toBe(1);
    expect(probe.probe.calls()).toBe(5);
    expect(vi.getTimerCount(), "SDK 请求超时计时器应随响应清理，仅剩两类后台清扫").toBe(2);
    await stop();
    expect(vi.getTimerCount(), "关闭会话与网关运行时后不得遗留后台计时器").toBe(0);

    const runtime = await createFormalRuntimeFactory().create({
      loaded: { settings, secrets, warnings: [], configPath: "", secretsPath: "" },
      settings, secrets, logger, overrides: applyOverrides(settings, {}).applied, runDir: root, metricsSink() {},
    });
    try {
      const single = await runtime.single!({ query: "probe", sourceId: "gateway.search:probe" });
      expect(single).toMatchObject({ ok: true, finalCount: 1, metric: { called: true, rawCount: 1 } });
      expect(probe.probe.loads(), "正式 bench 应直接读回持久缓存").toBe(1);
      expect(vi.getTimerCount(), "正式 bench 使用缓存后只启动缓存清扫计时器").toBe(1);
    } finally {
      await runtime.close();
    }
    expect(vi.getTimerCount(), "正式 bench 关闭后不得遗留计时器").toBe(0);
    expect(probe.probe.loads()).toBe(1);

    const client = await session();
    expect(vi.getTimerCount()).toBe(1);
    expect((await fetch(client)).content).toEqual([
      { type: "text", text: "调用6:加载1\n\n来源：cache-probe" },
    ]);
    expect(probe.probe.loads(), "重启后的新会话仍命中缓存").toBe(1);
    expect(vi.getTimerCount(), "新会话使用缓存后仍只保留两类后台清扫").toBe(2);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(Date.now()).toBe(1_059_999);
    expect((await fetch(client)).content).toEqual([
      { type: "text", text: "调用7:加载1\n\n来源：cache-probe" },
    ]);
    expect(probe.probe.loads(), "到期前一毫秒仍不得重新加载").toBe(1);
    expect(vi.getTimerCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(Date.now()).toBe(1_060_000);
    expect((await fetch(client)).content).toEqual([
      { type: "text", text: "调用8:加载2\n\n来源：cache-probe" },
    ]);
    expect(probe.probe.loads(), "到期边界恰好触发一次真实重载").toBe(2);
    expect(probe.probe.calls()).toBe(8);
    expect(vi.getTimerCount()).toBe(2);
    await stop();
    expect(vi.getTimerCount(), "测试收尾不得遗留计时器").toBe(0);
  });

  it("MCP 取消通知能终止唯一等待者，忽略中止的加载结果不能写回", async () => {
    const client = await session();
    const probe = await import(pathToFileURL(modulePath).href);
    const call = { name: "fetch", arguments: { target: "https://cache.test/slow" } };
    const controller = new AbortController();
    const pending = client.callTool(call, undefined, { signal: controller.signal });
    await probe.started;
    controller.abort();
    await expect(pending).rejects.toThrow();
    await probe.cancelled;
    expect((await client.callTool(call)).content).toEqual([
      { type: "text", text: "调用2:加载2\n\n来源：cache-probe" },
    ]);
  });
});
