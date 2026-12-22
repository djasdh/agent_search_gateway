import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineProviderContext } from "../src/engines/provider.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import { loadExtensions } from "../src/extensions/loader.js";
import { parseManifest } from "../src/extensions/manifest.js";
import {
  createBrowserPool,
  createFetchStoreRuntime,
  extensionRuntimeResources,
  probeEmbeddingProvider,
} from "../src/extensions/runtime-resources.js";
import { createExtensionServices, type ExtensionServices } from "../src/extensions/services.js";
import { createFetchService } from "../src/fetch/service.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
import { indexStoreAvailable } from "../src/search/embedding/store.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import type { SearchMetrics } from "../src/search/service-types.js";
import { closeGatewayRuntime, createServer } from "../src/server.js";
import { defaultSettings, type Settings } from "../src/settings/index.js";
import { createSilentLogger } from "./helpers/logger.js";
import { startEmbeddingServer, type EmbeddingFixture } from "./helpers/plugin-index-embedding.js";
import { makeIndexFixtureSettings, writeIndexPlugin } from "./helpers/plugin-index-plugin.js";
import { fetchServiceDeps, makeSecrets } from "./helpers/settings.js";

const logger = createSilentLogger();
const clients: Client[] = [];
const servicesList: ExtensionServices[] = [];
const embeddingFixtures: EmbeddingFixture[] = [];
const roots: string[] = [];
const networkServers: Array<() => Promise<void>> = [];
const pools: Array<ReturnType<typeof createBrowserPool>> = [];
const storeRuntimes: Array<ReturnType<typeof createFetchStoreRuntime>> = [];

interface IndexHitPayload {
  ref: string;
  text: string;
  key?: string;
  version?: string;
  range: [number, number];
  similarity: number;
}

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  return root;
}

async function startEmbedding(): Promise<EmbeddingFixture> {
  const fixture = await startEmbeddingServer();
  embeddingFixtures.push(fixture);
  return fixture;
}

async function startNetwork(): Promise<{ url: string }> {
  const server = createHttpServer((_req, res) => {
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("NETWORK_OK");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  networkServers.push(() => new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  }));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/page` };
}

async function openSession(settings: Settings): Promise<Client> {
  const server = await createServer(settings, makeSecrets(), logger);
  const client = new Client({ name: "index-test", version: "1" });
  clients.push(client);
  const [outbound, inbound] = InMemoryTransport.createLinkedPair();
  await server.connect(inbound);
  await client.connect(outbound);
  return client;
}

async function stopSessions(): Promise<void> {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await closeGatewayRuntime();
}

function textOf(result: unknown): string {
  if (typeof result !== "object" || result === null) return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (typeof block !== "object" || block === null) return "";
    const item = block as { type?: unknown; text?: unknown };
    return item.type === "text" && typeof item.text === "string" ? item.text : "";
  }).join("\n");
}

async function searchVia(client: Client, query: string, id: string): Promise<unknown> {
  return await client.callTool({
    name: "search",
    arguments: { query, categories: id, engines: `gateway.search:${id}` },
  });
}

function payloadOf(text: string): unknown {
  const line = text.split(/\r?\n/).find((item) => item.includes("RESULT:"));
  if (!line) throw new Error(`未找到结果载荷：${text}`);
  return JSON.parse(line.slice(line.indexOf("RESULT:") + "RESULT:".length).trim()) as unknown;
}

async function payloadVia(client: Client, query: string, id: string): Promise<unknown> {
  const result = await searchVia(client, query, id);
  return payloadOf(textOf(result));
}

async function findHits(client: Client, id: string, query: string): Promise<IndexHitPayload[]> {
  const payload = await payloadVia(client, `find:${query}`, id) as { hits?: unknown };
  expect(Array.isArray(payload.hits)).toBe(true);
  return payload.hits as IndexHitPayload[];
}

function embeddedTexts(fixture: EmbeddingFixture): string[] {
  return fixture.requests.flatMap((request) => request.inputs);
}

function createDirectServices(
  root: string,
  settings: Settings,
  provider: EmbeddingProvider,
  dim: number,
): ExtensionServices {
  const pool = createBrowserPool(settings, makeSecrets(), logger);
  const storeRuntime = createFetchStoreRuntime(settings, logger, { sweep: false });
  pools.push(pool);
  storeRuntimes.push(storeRuntime);
  const resources = extensionRuntimeResources({
    settings, provider, dim, pool, store: storeRuntime.store,
  });
  const services = createExtensionServices(root, settings.plugin_cache, logger, resources);
  servicesList.push(services);
  return services;
}

afterEach(async () => {
  await stopSessions();
  for (const services of servicesList.splice(0)) services.close();
  for (const storeRuntime of storeRuntimes.splice(0)) storeRuntime.close();
  for (const pool of pools.splice(0)) await pool.closeAll().catch(() => {});
  for (const close of networkServers.splice(0)) await close();
  for (const fixture of embeddingFixtures.splice(0)) await fixture.close();
  resetExternalEngineProvidersForTests();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("插件向量索引配置与入口契约", () => {
  it("plugin_index 默认关闭，manifest 接受基础设施服务，MCP 新增能力发现工具且 search 参数含 match/variants", async () => {
    expect(defaultSettings().plugin_index).toEqual({ enabled: false });
    const manifest = parseManifest(JSON.stringify({
      id: "infra-probe", name: "Infra", version: "1.0.0", api_version: 2,
      provides: [], entry: "index.mjs", services: ["cache", "index", "http", "files", "fetch", "browser"],
    }));
    expect(manifest.services).toEqual(["cache", "index", "http", "files", "fetch", "browser"]);

    const root = tempRoot("asg-index-contract-");
    const settings = makeIndexFixtureSettings({
      root, embeddingUrl: "http://127.0.0.1:1/v1", embeddingEnabled: false,
      pluginIndex: false, ids: [],
    });
    const client = await openSession(settings);
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      "fetch", "health", "python", "search", "search_capabilities",
    ]);
    const searchTool = listed.tools.find((tool) => tool.name === "search")!;
    const searchProps = (searchTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(Object.keys(searchProps).sort()).toEqual([
      "categories", "engines", "fanout", "fields", "image_path", "language", "match",
      "min_score", "num_results", "page", "query", "recall_limit", "safesearch", "scope",
      "timeout_ms", "variants",
    ]);
    const fetchTool = listed.tools.find((tool) => tool.name === "fetch")!;
    const fetchProps = (fetchTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(Object.keys(fetchProps).sort()).toEqual(["max_chars", "offset", "render", "source", "target"]);
  });
});

describe.skipIf(!indexStoreAvailable())("网关插件向量索引（真实 MCP 回环与 sqlite-vec）", () => {
  it("A-09：未显式调用不建库不回放，不自动写入或召回历史索引", async () => {
    const embedding = await startEmbedding();
    const root = tempRoot("asg-index-a09-");
    writeIndexPlugin(root, "plainprobe");
    const settings = makeIndexFixtureSettings({
      root, embeddingUrl: embedding.baseUrl, pluginIndex: true, ids: ["plainprobe"],
    });
    const client = await openSession(settings);
    const indexDb = join(root, "data", "plugin-index.sqlite");
    const cacheDb = join(root, "data", "plugin-cache.sqlite");

    const first = await payloadVia(client, "plain", "plainprobe");
    const second = await payloadVia(client, "plain", "plainprobe");
    expect(first).toEqual({ plainCalls: 1, hasIndex: true, hasCache: true });
    expect(second).toEqual({ plainCalls: 2, hasIndex: true, hasCache: true });
    expect(existsSync(indexDb)).toBe(false);
    expect(existsSync(cacheDb)).toBe(false);

    await searchVia(client, "seed", "plainprobe");
    expect(existsSync(indexDb)).toBe(true);
    const third = await searchVia(client, "plain", "plainprobe");
    const thirdText = textOf(third);
    expect(payloadOf(thirdText)).toEqual({ plainCalls: 3, hasIndex: true, hasCache: true });
    expect(thirdText).not.toContain("第二条上半段");
    const fourth = await payloadOf(textOf(await searchVia(client, "plain", "plainprobe")));
    expect(fourth).toEqual({ plainCalls: 4, hasIndex: true, hasCache: true });
    expect(existsSync(cacheDb)).toBe(false);
  }, 20_000);

  it("A-10：跨 MCP 会话写后查、重复不重嵌、更新、关闭重启与删除", async () => {
    const embedding = await startEmbedding();
    const root = tempRoot("asg-index-a10-");
    writeIndexPlugin(root, "idxprobe");
    const settings = makeIndexFixtureSettings({
      root, embeddingUrl: embedding.baseUrl, pluginIndex: true, ids: ["idxprobe"],
    });
    const [firstClient, secondClient] = await Promise.all([
      openSession(settings), openSession(settings),
    ]);
    const segments = ["第一条", "第二条上半段\r\n第二条下半段", "第三条"];

    const beforeSeed = embedding.requests.length;
    await searchVia(firstClient, "seed", "idxprobe");
    const afterSeed = embedding.requests.length;
    for (const segment of segments) {
      expect(embeddedTexts(embedding).filter((text) => text === segment)).toHaveLength(1);
    }
    expect(afterSeed).toBeGreaterThan(beforeSeed);
    await searchVia(secondClient, "seed-again", "idxprobe");
    expect(embedding.requests.length, "重复提交同内容不得再次生成向量").toBe(afterSeed);
    for (const segment of segments) {
      expect(embeddedTexts(embedding).filter((text) => text === segment)).toHaveLength(1);
    }

    const hits = await findHits(secondClient, "idxprobe", "第二条");
    expect(hits[0]).toMatchObject({
      ref: "idxprobe@collection=42", version: "v7", range: [1, 2],
      text: "第二条上半段\r\n第二条下半段",
    });
    expect(hits[0]!.similarity).toBeGreaterThan(0.99);

    await searchVia(secondClient, "update", "idxprobe");
    const updated = await findHits(firstClient, "idxprobe", "新版");
    expect(updated).toHaveLength(2);
    expect(updated.every((hit) => hit.version === "v8")).toBe(true);
    expect(new Set(updated.map((hit) => hit.text))).toEqual(new Set(["新版甲", "新版乙"]));
    const stale = await findHits(firstClient, "idxprobe", "第二条");
    expect(stale.some((hit) => hit.version === "v7")).toBe(false);
    expect(stale.some((hit) => hit.range[0] === 1 && hit.range[1] === 2)).toBe(false);
    expect(stale.some((hit) => hit.text.includes("第二条"))).toBe(false);

    await stopSessions();
    const restarted = await openSession(settings);
    const persisted = await findHits(restarted, "idxprobe", "新版");
    expect(persisted).toHaveLength(2);
    expect(persisted.every((hit) => hit.version === "v8")).toBe(true);
    await searchVia(restarted, "delete", "idxprobe");
    expect(await findHits(restarted, "idxprobe", "新版")).toEqual([]);
    expect(existsSync(join(root, "data", "plugin-index.sqlite"))).toBe(true);
  }, 20_000);

  it("A-12：索引关闭不影响现行语义重排，探针只做一次并与重排共用", async () => {
    const embedding = await startEmbedding();
    const root = tempRoot("asg-index-rerank-");
    writeIndexPlugin(root, "rerankprobe");
    const settings = makeIndexFixtureSettings({
      root, embeddingUrl: embedding.baseUrl, pluginIndex: false, ids: ["rerankprobe"],
    });
    const client = await openSession(settings);
    expect(embedding.requests).toHaveLength(1);
    expect(embedding.requests[0]!.inputs).toEqual(["probe"]);

    const text = textOf(await searchVia(client, "beta", "rerankprobe"));
    const betaIndex = text.indexOf("rerankprobe@doc=b");
    const alphaIndex = text.indexOf("rerankprobe@doc=a");
    expect(betaIndex).toBeGreaterThan(-1);
    expect(alphaIndex).toBeGreaterThan(-1);
    expect(betaIndex, "语义重排应把 beta 排到 alpha 前").toBeLessThan(alphaIndex);

    const probeCalls = embedding.requests.filter(
      (request) => request.inputs.length === 1 && request.inputs[0] === "probe",
    );
    expect(probeCalls).toHaveLength(1);
    const texts = embeddedTexts(embedding);
    expect(texts).not.toContain("dim probe");
    expect(texts).toContain("alpha");
    expect(texts.filter((item) => item === "beta").length).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(root, "data", "plugin-index.sqlite"))).toBe(false);
    expect(existsSync(join(root, "data", "plugin-cache.sqlite"))).toBe(false);
  }, 20_000);

  it.each([
    { name: "embedding 关闭", enabled: false, fail: false },
    { name: "embedding 探针失败", enabled: true, fail: true },
  ])("A-12：$name 时普通网络、缓存、对象可用且索引不可用", async ({ enabled, fail }) => {
    const embedding = await startEmbedding();
    embedding.setFail(fail);
    const network = await startNetwork();
    const root = tempRoot("asg-index-off-");
    writeIndexPlugin(root, "offprobe");
    const settings = makeIndexFixtureSettings({
      root, embeddingUrl: embedding.baseUrl, embeddingEnabled: enabled,
      pluginIndex: true, ids: ["offprobe"],
    });
    const client = await openSession(settings);
    if (!enabled) expect(embedding.requests).toHaveLength(0);
    else expect(embedding.requests[0]!.inputs).toEqual(["probe"]);

    expect(await payloadVia(client, "services", "offprobe")).toEqual({ index: false, cache: true });
    expect(await payloadVia(client, "cache-probe", "offprobe")).toEqual({
      cache: "cache-ok", cachePresent: true,
    });
    expect(existsSync(join(root, "data", "plugin-cache.sqlite"))).toBe(true);

    const fetched = await client.callTool({ name: "fetch", arguments: { target: network.url } });
    expect(textOf(fetched)).toContain("NETWORK_OK");

    const loaded = await loadExtensions(root, { logger, extensionConfig: settings.extensions });
    expect(loaded.errors).toEqual([]);
    const deps = fetchServiceDeps(settings);
    deps.plugins.objects = loaded.objects;
    const fetchService = createFetchService(deps, logger);
    const signal = new AbortController().signal;
    const resolved = await fetchService.resolve("offprobe@collection=42", { version: "v7", signal });
    expect(resolved).toMatchObject({
      ok: true, ref: "offprobe@collection=42", type: "collection", version: "v7",
    });
    expect((resolved.data as { address?: string }).address).toBe("collection=42");
    const wrong = await fetchService.resolve("offprobe@collection=42", { version: "v8", signal });
    expect(wrong).toMatchObject({ ok: false, code: "OBJECT_VERSION_MISMATCH" });
    expect(existsSync(join(root, "data", "plugin-index.sqlite"))).toBe(false);
  }, 20_000);

  it("A-10：不同账户和插件隔离，重启后各自范围数据不变", async () => {
    const embedding = await startEmbedding();
    const root = tempRoot("asg-index-isolation-");
    writeIndexPlugin(root, "alpha");
    writeIndexPlugin(root, "beta");
    const settings = makeIndexFixtureSettings({
      root, embeddingUrl: embedding.baseUrl, pluginIndex: true, ids: ["alpha", "beta"],
      accounts: { alpha: "account-a", beta: "account-a" },
    });
    const [clientA, clientB] = await Promise.all([openSession(settings), openSession(settings)]);
    await searchVia(clientA, "seed", "alpha");
    await searchVia(clientA, "seed", "beta");
    const alphaHits = await findHits(clientB, "alpha", "第二条");
    const betaHits = await findHits(clientB, "beta", "第二条");
    expect(alphaHits.length).toBeGreaterThan(0);
    expect(alphaHits.every((hit) => hit.ref.startsWith("alpha@"))).toBe(true);
    expect(betaHits.length).toBeGreaterThan(0);
    expect(betaHits.every((hit) => hit.ref.startsWith("beta@"))).toBe(true);

    await stopSessions();
    const settingsB = makeIndexFixtureSettings({
      root, embeddingUrl: embedding.baseUrl, pluginIndex: true, ids: ["alpha", "beta"],
      accounts: { alpha: "account-b", beta: "account-a" },
    });
    const restarted = await openSession(settingsB);
    expect(await findHits(restarted, "alpha", "第二条")).toEqual([]);
    const betaPersisted = await findHits(restarted, "beta", "第二条");
    expect(betaPersisted.length).toBeGreaterThan(0);
    expect(betaPersisted.every((hit) => hit.ref.startsWith("beta@"))).toBe(true);
  }, 20_000);
});

describe.skipIf(!indexStoreAvailable())("插件索引命中经正式重排与版本读取（A-11）", () => {
  it("[1,2] CRLF 命中经语义重排保持定位，Markdown 截断不影响内部结果与原版本读取", async () => {
    const embedding = await startEmbedding();
    const root = tempRoot("asg-index-a11-");
    writeIndexPlugin(root, "hitprobe");
    const settings = makeIndexFixtureSettings({
      root, embeddingUrl: embedding.baseUrl, pluginIndex: true, ids: ["hitprobe"],
    });
    const { provider, probe, dim } = await probeEmbeddingProvider(settings.embedding, "", logger);
    expect(probe).toMatchObject({ ok: true });
    expect(dim).toBe(4);
    const services = createDirectServices(root, settings, provider, dim);
    const loaded = await loadExtensions(root, {
      services, logger, extensionConfig: settings.extensions,
    });
    expect(loaded.errors).toEqual([]);

    const engine = loaded.engines.find((item) => item.id === "gateway.search:hitprobe")!;
    const ctx: EngineProviderContext = { config: {}, secrets: {} };
    const seeded = await engine.runtime!.search(
      "seed", { categories: ["hitprobe"], signal: new AbortController().signal }, ctx,
    );
    expect(seeded).toMatchObject({ ok: true, results: [] });

    setExternalEngineProviders(loaded.engines);
    const metrics: SearchMetrics[] = [];
    const searchService = createRuntimeSearchService(settings, makeSecrets(), logger, {
      embeddingProvider: provider,
      objectPlugins: loaded.objects,
      metricsSink: (metric) => metrics.push(metric),
    });
    const params = {
      query: "hits:第二条", categories: "hitprobe", engines: "gateway.search:hitprobe", numResults: 10,
    };
    const outcome = await searchService.search(params);
    expect(outcome.ok).toBe(true);
    expect(outcome.results).toHaveLength(1);
    expect(outcome.results![0]).toMatchObject({
      ref: "hitprobe@collection=42",
      version: "v7",
      range: [1, 2],
      text: "第二条上半段\r\n第二条下半段",
    });
    expect(outcome.text).toContain("第二条上半段\r\n第二条下半段");
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({
      semanticStatus: "ok",
      degraded: false,
      semantic: { passageCount: 1 },
    });

    const shortSettings: Settings = {
      ...settings,
      search: { ...settings.search, max_result_chars: 2 },
    };
    const shortSearchService = createRuntimeSearchService(shortSettings, makeSecrets(), logger, {
      embeddingProvider: provider,
      objectPlugins: loaded.objects,
      metricsSink: (metric) => metrics.push(metric),
    });
    const shortOutcome = await shortSearchService.search(params);
    expect(shortOutcome.ok).toBe(true);
    expect(shortOutcome.results).toEqual(outcome.results);
    expect(shortOutcome.text).toContain("第二…");
    expect(shortOutcome.text).not.toContain("第二条上半段");
    expect(shortOutcome.text).not.toContain("下半段");
    expect(metrics).toHaveLength(2);
    expect(metrics[1]).toMatchObject({
      semanticStatus: "ok",
      degraded: false,
      semantic: { passageCount: 1 },
    });

    const rawHit = shortOutcome.results![0]!;
    const deps = fetchServiceDeps(settings);
    deps.plugins.objects = loaded.objects;
    const fetchService = createFetchService(deps, logger);
    const signal = new AbortController().signal;
    const resolved = await fetchService.resolve(rawHit.ref, { version: rawHit.version, signal });
    expect(resolved).toMatchObject({
      ok: true, ref: "hitprobe@collection=42", type: "collection", version: "v7",
    });
    expect(resolved.data).toMatchObject({ address: "collection=42", version: "v7", requested: "v7" });
    const wrong = await fetchService.resolve(rawHit.ref, { version: "v8", signal });
    expect(wrong).toMatchObject({
      ok: false, ref: "hitprobe@collection=42", code: "OBJECT_VERSION_MISMATCH",
    });
  }, 20_000);
});
