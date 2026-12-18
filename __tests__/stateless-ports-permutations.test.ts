/**
 * G2 三方置换精确证据：
 * - MCP HTTP、SearXNG HTTP、V2 插件三类真实源固定为同一常驻角色；
 * - 成功/401/504 的 6 种分配与 503/401/504 全失败的 6 种分配；
 * - 核对真实回环出站、源级终态、标准分类与最终 MCP 端口的公开码/原因；
 * - 全程单进程回环，不等待真实超时（504/503 为立即原始 HTTP 响应）。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extensionsDir, loadExtensions } from "../src/extensions/loader.js";
import { resetExternalEngineProvidersForTests } from "../src/engines/registry.js";
import type { SearchMetrics, SearchOutcome } from "../src/search/service.js";
import { closeGatewayRuntime } from "../src/server.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { createSilentLogger } from "./helpers/logger.js";
import {
  buildGatewayConfig,
  callGatewaySearch,
  createMetricsSearchService,
  createTempRoot,
  getFreeLoopbackPort,
  loadGatewayConfig,
  mcpHttpSourceConfig,
  removeTempRoot,
  searxngSourceConfig,
  startGateway,
  type GatewaySearchReply,
} from "./helpers/stateless-gateway.js";
import {
  jsonSearxngReply,
  makeVendorItem,
  readJsonLines,
  startMcpHttpFixture,
  startSearxngLoopback,
  type HttpRequestRecord,
} from "./helpers/stateless-loopback.js";

type WireMode = "success" | "401" | "503" | "504";
type SourceKey = "web" | "demo" | "plugin";
type Permutation = Record<SourceKey, WireMode>;
type SourceMetric = NonNullable<NonNullable<SearchMetrics["sourceMetrics"]>[number]>;

const SOURCE_KEYS: readonly SourceKey[] = ["web", "demo", "plugin"];

const SOURCE_META: Record<
  SourceKey,
  { id: string; display: string; successUrl: string }
> = {
  web: { id: "web", display: "SearXNG (web)", successUrl: "https://searx.example/hit" },
  demo: { id: "demo", display: "demo", successUrl: "https://mcp.example/hit" },
  plugin: {
    id: "gateway.search:perm",
    display: "Perm Plugin",
    successUrl: "https://plugin.example/hit",
  },
};

const MODE_EXPECTATION: Record<
  WireMode,
  { status: string; category?: string }
> = {
  success: { status: "success" },
  "401": { status: "failed", category: "authentication" },
  "504": { status: "timeout", category: "timeout" },
  "503": { status: "failed", category: "unavailable" },
};

function permutations<T>(values: readonly T[]): T[][] {
  if (values.length <= 1) return [[...values]];
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += 1) {
    const head = values[index]!;
    const rest = [...values.slice(0, index), ...values.slice(index + 1)];
    for (const tail of permutations(rest)) out.push([head, ...tail]);
  }
  return out;
}

function toPermutation(mode: WireMode[]): Permutation {
  return { web: mode[0]!, demo: mode[1]!, plugin: mode[2]! };
}

const PARTIAL_CASES: Permutation[] = permutations<WireMode>(["success", "401", "504"]).map(
  toPermutation,
);
const FAIL_CASES: Permutation[] = permutations<WireMode>(["503", "401", "504"]).map(
  toPermutation,
);

function failureCategory(mode: WireMode): string {
  return MODE_EXPECTATION[mode].category ?? "unknown";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function expectSourceCategory(text: string, display: string, category: string): void {
  expect(text, `${display} -> ${category}`).toMatch(
    new RegExp(`${escapeRegExp(display)}[^\\n]*${category}`),
  );
}

function pluginModuleSource(logPath: string): string {
  return [
    "import { appendFileSync } from 'node:fs';",
    `const LOG = ${JSON.stringify(logPath)};`,
    "function modeOf(query) {",
    "  for (const part of String(query || '').split('|')) {",
    "    if (part.startsWith('plugin=')) return part.slice('plugin='.length);",
    "  }",
    "  return 'success';",
    "}",
    "export const engine = {",
    "  id: 'gateway.search:perm',",
    "  group: 'gateway.search',",
    "  name: 'perm',",
    "  kind: 'gateway',",
    "  displayName: 'Perm Plugin',",
    "  capabilities: () => [{",
    "    category: 'general',",
    "    requiresQuery: true,",
    "    recall: { mode: 'count', defaultLimit: 10, maxLimit: 20 },",
    "  }],",
    "  available: () => true,",
    "  enabled: () => true,",
    "  runtime: {",
    "    kind: 'search',",
    "    async search(query) {",
    "      appendFileSync(LOG, JSON.stringify({ query }) + '\\n', 'utf8');",
    "      const mode = modeOf(query);",
    "      if (mode === 'success') {",
    "        return {",
    "          ok: true,",
    "          latencyMs: 1,",
    "          results: [{ ref: 'web@https://plugin.example/hit', text: 'Perm Plugin Hit' }],",
    "          display: { items: [{ title: 'Perm Plugin Hit', content: 'Perm Plugin Hit', engines: ['perm'] }] },",
    "        };",
    "      }",
    "      const status = Number(mode);",
    "      const kind = status === 504 ? 'timeout' : status === 401 ? 'auth' : 'api';",
    "      return {",
    "        ok: false,",
    "        latencyMs: 1,",
    "        error: { kind, status, message: `Perm Plugin ${status}` },",
    "      };",
    "    },",
    "  },",
    "};",
    "",
  ].join("\n");
}

async function installPermutationPlugin(
  root: string,
): Promise<{ engines: Awaited<ReturnType<typeof loadExtensions>>["engines"]; logPath: string }> {
  const pluginId = "perm-plugin";
  const pluginDir = join(extensionsDir(root), pluginId);
  const logPath = join(root, "perm-plugin-calls.jsonl");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "asg-extension.json"),
    JSON.stringify({
      id: pluginId,
      name: "Perm Plugin",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [{ id: "gateway.search:perm", name: "Perm Plugin" }],
    }),
    "utf8",
  );
  writeFileSync(join(pluginDir, "index.mjs"), pluginModuleSource(logPath), "utf8");
  const loaded = await loadExtensions(root, { logger: createSilentLogger() });
  if (loaded.errors.length > 0) {
    throw new Error(
      `Perm 插件加载失败：${loaded.errors.map((item) => `${item.id}: ${item.error}`).join("；")}`,
    );
  }
  return { engines: loaded.engines, logPath };
}

async function listenLoopback(
  server: Server,
): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    },
  };
}

function forwardToBackend(
  req: IncomingMessage,
  res: ServerResponse,
  backend: URL,
): void {
  const upstream = httpRequest(
    {
      hostname: backend.hostname,
      port: backend.port,
      path: req.url ?? "/",
      method: req.method ?? "GET",
      headers: { ...req.headers, host: backend.host },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
    }
    res.end(JSON.stringify({ error: error.message }));
  });
  req.pipe(upstream);
}

interface SwitchableMcpFront {
  url: string;
  requests: HttpRequestRecord[];
  clear(): void;
  close(): Promise<void>;
}

async function startSwitchableMcpFront(
  backendUrl: string,
  currentMode: () => WireMode,
): Promise<SwitchableMcpFront> {
  const backend = new URL(backendUrl);
  const requests: HttpRequestRecord[] = [];
  const server = createHttpServer((req, res) => {
    const rawUrl = req.url ?? "/";
    requests.push({
      method: req.method ?? "GET",
      pathname: rawUrl.split("?")[0]!,
      url: rawUrl,
      query: "",
    });
    const mode = currentMode();
    if (mode !== "success") {
      req.resume();
      res.writeHead(Number(mode), { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `mcp fixture ${mode}` }));
      return;
    }
    forwardToBackend(req, res, backend);
  });
  const listening = await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${listening.port}/mcp`,
    requests,
    clear: () => {
      requests.length = 0;
    },
    close: listening.close,
  };
}

function pluginQueries(logPath: string): string[] {
  return readJsonLines<{ query: string }>(logPath).map((item) => item.query);
}

function buildPermutationQuery(label: string, mapping: Permutation): string {
  return `fair-${label}|web=${mapping.web}|demo=${mapping.demo}|plugin=${mapping.plugin}`;
}

async function createFairWorld() {
  const root = createTempRoot("asg-stateless-fair-");
  const cleanups: Array<() => Promise<void> | void> = [() => removeTempRoot(root)];
  const dispose = async (): Promise<void> => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    resetExternalEngineProvidersForTests();
    await closeGatewayRuntime();
  };
  try {
    const plugin = await installPermutationPlugin(root);
    const modes: Permutation = { web: "success", demo: "success", plugin: "success" };
    let mcpMode: WireMode = "success";
    const searx = await startSearxngLoopback({
      engines: ["mock"],
      categories: ["general"],
      respond: (record) => {
        if (modes.web === "success") {
          return jsonSearxngReply({
            query: record.query,
            results: [
              {
                url: SOURCE_META.web.successUrl,
                title: "SearXNG Hit",
                content: "searx hit",
                engine: "mock",
                score: 0.9,
              },
            ],
          });
        }
        return jsonSearxngReply({ error: `searx ${modes.web}` }, Number(modes.web));
      },
    });
    cleanups.push(() => searx.close());

    const mcpBackend = await startMcpHttpFixture({
      respond: () => ({
        kind: "ok",
        hits: [makeVendorItem(SOURCE_META.demo.successUrl, "mcp hit", 0.9)],
      }),
    });
    cleanups.push(() => mcpBackend.close());
    const mcpFront = await startSwitchableMcpFront(mcpBackend.url, () => mcpMode);
    cleanups.push(() => mcpFront.close());

    const port = await getFreeLoopbackPort();
    const base = buildGatewayConfig(root, port, {
      web: searxngSourceConfig(searx.url),
      demo: mcpHttpSourceConfig(mcpFront.url),
    });
    const config = {
      ...base,
      search: {
        ...base.search,
        routing: {
          categories: {
            general: {
              mode: "explicit",
              resident: ["web", "demo", "gateway.search:perm"],
              rotating: [],
              fallback: [],
              exclude: [],
              order: [],
              fanout: 1,
            },
          },
        },
      },
    };
    const loaded = loadGatewayConfig(root, config);
    const { service, metrics } = createMetricsSearchService(loaded, plugin.engines);
    const gateway = await startGateway(loaded, plugin.engines);
    cleanups.push(() => gateway.close());

    function setModes(mapping: Permutation): void {
      modes.web = mapping.web;
      modes.demo = mapping.demo;
      modes.plugin = mapping.plugin;
      mcpMode = mapping.demo;
    }

    function clearCalls(): void {
      searx.clear();
      mcpFront.clear();
      mcpBackend.clear();
      writeFileSync(plugin.logPath, "", "utf8");
    }

    return {
      root,
      plugin,
      searx,
      mcpFront,
      mcpBackend,
      service,
      metrics,
      gateway,
      setModes,
      clearCalls,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

type FairWorld = Awaited<ReturnType<typeof createFairWorld>>;

function sourceMetricOf(metric: SearchMetrics, sourceId: string): SourceMetric | undefined {
  return metric.sourceMetrics?.find((item) => item.sourceId === sourceId);
}

function errorCategoryOf(metric: SourceMetric | undefined): string | undefined {
  const error = metric?.error as (SourceMetric["error"] & { category?: string }) | undefined;
  return error?.category;
}

function assertActualCalls(world: FairWorld, query: string, mapping: Permutation): void {
  expect(world.searx.searchRequests.map((item) => item.query)).toEqual([query]);
  expect(pluginQueries(world.plugin.logPath)).toEqual([query]);
  expect(world.mcpFront.requests.length).toBeGreaterThan(0);
  if (mapping.demo === "success") {
    expect(world.mcpBackend.calls).toHaveLength(1);
    expect(world.mcpBackend.calls[0]).toMatchObject({
      name: "lookup",
      arguments: { q: query },
    });
  }
}

function assertSourceMetrics(world: FairWorld, mapping: Permutation): void {
  const metric = world.metrics.at(-1)!;
  for (const key of SOURCE_KEYS) {
    const meta = SOURCE_META[key];
    const mode = mapping[key];
    const sourceMetric = sourceMetricOf(metric, meta.id);
    expect(sourceMetric, meta.id).toMatchObject({ called: true, role: "resident" });
    expect(sourceMetric?.status, `${meta.id} ${mode}`).toBe(MODE_EXPECTATION[mode].status);
    if (mode === "success") {
      expect(sourceMetric?.error).toBeUndefined();
      expect(sourceMetric).toMatchObject({ rawCount: 1, cleanedCount: 1 });
    } else {
      expect(errorCategoryOf(sourceMetric), `${meta.id} ${mode}`).toBe(failureCategory(mode));
      expect(sourceMetric?.error?.status).toBe(Number(mode));
    }
  }
}

function assertPartialText(text: string, mapping: Permutation): void {
  for (const key of SOURCE_KEYS) {
    const meta = SOURCE_META[key];
    const mode = mapping[key];
    if (mode === "success") {
      expect(text, `${meta.display} 成功结果`).toContain(meta.successUrl);
      continue;
    }
    expectSourceCategory(text, meta.display, failureCategory(mode));
    expect(text).not.toContain(meta.successUrl);
  }
}

function assertAllFailText(text: string, mapping: Permutation): void {
  for (const key of SOURCE_KEYS) {
    const meta = SOURCE_META[key];
    expectSourceCategory(text, meta.display, failureCategory(mapping[key]));
  }
}

async function runServiceSearch(
  world: FairWorld,
  label: string,
  mapping: Permutation,
): Promise<{ outcome: SearchOutcome; query: string }> {
  const query = buildPermutationQuery(label, mapping);
  world.setModes(mapping);
  world.clearCalls();
  const outcome = await world.service.search({ query, categories: "general", numResults: 20 });
  assertActualCalls(world, query, mapping);
  return { outcome, query };
}

async function runMcpSearch(
  world: FairWorld,
  label: string,
  mapping: Permutation,
): Promise<{ reply: GatewaySearchReply; query: string }> {
  const query = buildPermutationQuery(label, mapping);
  world.setModes(mapping);
  world.clearCalls();
  const reply = await callGatewaySearch(world.gateway.client, {
    query,
    categories: "general",
    num_results: 20,
  });
  assertActualCalls(world, query, mapping);
  return { reply, query };
}

function assertPartialOutcome(
  world: FairWorld,
  outcome: SearchOutcome,
  mapping: Permutation,
): void {
  expect(outcome.ok, outcome.text).toBe(true);
  expect(outcome.code).toBeUndefined();
  assertPartialText(outcome.text, mapping);
  const metric = world.metrics.at(-1)!;
  expect(metric.incomplete).toBe(true);
  expect(metric.finalCount).toBe(1);
  expect(metric.outcome).toBe("success");
  expect(metric.errorCode).toBeUndefined();
  const successKey = SOURCE_KEYS.find((key) => mapping[key] === "success")!;
  expect(metric.resultSources).toEqual([SOURCE_META[successKey].id]);
  assertSourceMetrics(world, mapping);
}

function assertPartialReply(reply: GatewaySearchReply, mapping: Permutation): void {
  expect(reply.isError, reply.text).toBe(false);
  expect(reply.text.startsWith("[SEARCH_")).toBe(false);
  assertPartialText(reply.text, mapping);
}

function assertAllFailOutcome(
  world: FairWorld,
  outcome: SearchOutcome,
  mapping: Permutation,
): void {
  expect(outcome.ok).toBe(false);
  expect(outcome.code).toBe(ErrorCodes.SEARCH_UPSTREAM);
  expect(outcome.text.startsWith("[SEARCH_UPSTREAM]")).toBe(true);
  assertAllFailText(outcome.text, mapping);
  const metric = world.metrics.at(-1)!;
  expect(metric.incomplete).toBe(true);
  expect(metric.finalCount).toBe(0);
  expect(metric.outcome).toBe("upstream_error");
  expect(metric.errorCode).toBe(ErrorCodes.SEARCH_UPSTREAM);
  expect(metric.resultSources).toEqual([]);
  assertSourceMetrics(world, mapping);
}

function assertAllFailReply(reply: GatewaySearchReply, mapping: Permutation): void {
  expect(reply.isError).toBe(true);
  expect(reply.text.startsWith("[SEARCH_UPSTREAM]")).toBe(true);
  assertAllFailText(reply.text, mapping);
}

describe("G2 三方置换：固定常驻同角色、精确出站与公平公开码", () => {
  let world: FairWorld;

  beforeAll(async () => {
    world = await createFairWorld();
  });

  afterAll(async () => {
    if (world) await world.dispose();
  });

  it.each(PARTIAL_CASES)(
    "成功/部分失败 web=$web demo=$demo plugin=$plugin",
    async (mapping) => {
      const { outcome } = await runServiceSearch(world, "partial", mapping);
      assertPartialOutcome(world, outcome, mapping);
      const { reply } = await runMcpSearch(world, "partial", mapping);
      assertPartialReply(reply, mapping);
    },
  );

  it.each(FAIL_CASES)(
    "全失败 web=$web demo=$demo plugin=$plugin",
    async (mapping) => {
      const { outcome } = await runServiceSearch(world, "allfail", mapping);
      assertAllFailOutcome(world, outcome, mapping);
      const { reply } = await runMcpSearch(world, "allfail", mapping);
      assertAllFailReply(reply, mapping);
    },
  );
});
