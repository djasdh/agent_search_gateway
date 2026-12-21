/**
 * 无状态搜索端口的正式入口夹具：
 * - 用正式 loadSettingsFrom 加载临时 gateway.yaml；
 * - 用正式 loadExtensions 装载 V2 插件；
 * - 用正式 startHttpServer + createServer 启动网关，并用官方 MCP Client 连接；
 * - 同时提供带正式 metricsSink 的 runtime search service 供源级观测。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer as createNetServer,
  type AddressInfo,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { EngineProvider } from "../../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../../src/engines/registry.js";
import { extensionsDir, loadExtensions } from "../../src/extensions/loader.js";
import type { DomainFilter } from "../../src/filter/domain-filter.js";
import { createRuntimeSearchService } from "../../src/search/runtime-service.js";
import type { SearchMetrics, SearchService } from "../../src/search/service.js";
import { closeGatewayRuntime, createServer, startHttpServer } from "../../src/server.js";
import { loadSettingsFrom, type LoadedSettings } from "../../src/settings/load.js";
import { createSilentLogger } from "./logger.js";
import { readJsonLines } from "./stateless-loopback.js";

export interface TrioPluginCall {
  query: string;
  options: {
    categories: string[];
    recallLimit?: number;
  };
}

export interface LoadedTrioPlugin {
  pluginId: string;
  logPath: string;
  engines: EngineProvider[];
}

interface GatewayClientConnection {
  client: Client;
  transport: StreamableHTTPClientTransport;
}

export interface GatewayHandle {
  url: string;
  client: Client;
  close(): Promise<void>;
}

export interface GatewaySearchReply {
  isError: boolean;
  text: string;
}

export interface MetricsSearchService {
  service: SearchService;
  metrics: SearchMetrics[];
}

const EMPTY_DOMAIN_FILTER: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

export const TARGET_INPUT_MAPPING = { query: "q", limit: "count" } as const;

export const TARGET_OUTPUT_MAPPING = {
  items: "hits",
  ref: "url",
  text: "summary",
  score: "weight",
  billing: "billing",
} as const;

export function createTempRoot(prefix = "asg-stateless-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeTempRoot(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

export async function getFreeLoopbackPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

export function searxngSourceConfig(url: string): Record<string, unknown> {
  return { type: "searxng", url, timeout_ms: 5000 };
}

export function mcpSourceConfig(transport: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "mcp",
    transport,
    tool: "lookup",
    categories: ["general"],
    input: { ...TARGET_INPUT_MAPPING },
    output: { ...TARGET_OUTPUT_MAPPING },
  };
}

export function mcpHttpSourceConfig(url: string): Record<string, unknown> {
  return mcpSourceConfig({ type: "http", url });
}

export function mcpStdioSourceConfig(
  command: string,
  args: readonly string[],
): Record<string, unknown> {
  return mcpSourceConfig({ type: "stdio", command, args: [...args] });
}

export function buildGatewayConfig(
  root: string,
  port: number,
  sources: Record<string, unknown>,
): {
  gateway: { host: string; port: number };
  source_state: { persistent: boolean };
  ad_filter: { enabled: boolean; level: string; hosts_file: string };
  fetch: { download_dir: string; files_route: boolean };
  browser: { enabled: boolean };
  embedding: { enabled: boolean };
  rerank: { enabled: boolean; engine_boost: Record<string, number> };
  search: {
    max_results: number;
    max_results_cap: number;
    max_concurrent: number;
    source_max_concurrent: number;
    request_timeout_ms: number;
    sources: Record<string, unknown>;
  };
} {
  return {
    gateway: { host: "127.0.0.1", port },
    source_state: { persistent: false },
    ad_filter: { enabled: false, level: "off", hosts_file: join(root, "hosts") },
    fetch: { download_dir: join(root, "downloads"), files_route: false },
    browser: { enabled: false },
    embedding: { enabled: false },
    rerank: { enabled: false, engine_boost: {} },
    search: {
      max_results: 20,
      max_results_cap: 50,
      max_concurrent: 4,
      source_max_concurrent: 8,
      request_timeout_ms: 3000,
      sources,
    },
  };
}

interface GatewayYamlPaths {
  configPath: string;
  secretsPath: string;
}

function writeGatewayYaml(root: string, config: unknown): GatewayYamlPaths {
  const configPath = join(root, "gateway.yaml");
  const secretsPath = join(root, "secrets.yaml");
  writeFileSync(configPath, stringifyYaml(config), "utf8");
  return { configPath, secretsPath };
}

export function loadGatewayConfig(root: string, config: unknown): LoadedSettings {
  const { configPath, secretsPath } = writeGatewayYaml(root, config);
  return loadSettingsFrom(configPath, secretsPath, {});
}

export function loadGatewayConfigError(root: string, config: unknown): string {
  const { configPath, secretsPath } = writeGatewayYaml(root, config);
  try {
    loadSettingsFrom(configPath, secretsPath, {});
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function trioPluginModuleSource(logPath: string): string {
  return [
    "import { appendFileSync } from 'node:fs';",
    `const LOG = ${JSON.stringify(logPath)};`,
    "const ITEMS = [",
    "  { url: 'https://trio.example/a', title: 'Hit A', content: 'plugin a', score: 0.9 },",
    "  { url: 'https://trio.example/b', title: 'Hit B', content: 'plugin b', score: 0.8 },",
    "  { url: 'https://trio.example/c', title: 'Hit C', content: 'plugin c', score: 0.7 },",
    "];",
    "export const engine = {",
    "  id: 'gateway.search:trio',",
    "  group: 'gateway.search',",
    "  name: 'trio',",
    "  kind: 'gateway',",
    "  displayName: 'Trio Plugin',",
    "  capabilities: () => [{",
    "    category: 'general',",
    "    requiresQuery: true,",
    "    recall: { mode: 'count', defaultLimit: 10, maxLimit: 20 },",
    "  }],",
    "  available: () => true,",
    "  enabled: () => true,",
    "  runtime: {",
    "    kind: 'search',",
    "    async search(query, options) {",
    "      appendFileSync(LOG, JSON.stringify({",
    "        query,",
    "        options: {",
    "          categories: [...(options.categories ?? [])],",
    "          ...(options.recallLimit !== undefined ? { recallLimit: options.recallLimit } : {}),",
    "        },",
    "      }) + '\\n', 'utf8');",
    "      const results = ITEMS.map((item) => ({",
    "        ref: `web@${item.url}`,",
    "        text: `${item.title} ${item.content}`,",
    "        score: item.score,",
    "      }));",
    "      const items = ITEMS.map((item) => ({",
    "        title: item.title,",
    "        content: item.content,",
    "        engines: ['trio'],",
    "      }));",
    "      return { ok: true, latencyMs: 1, results, display: { items } };",
    "    },",
    "  },",
    "};",
    "",
  ].join("\n");
}

export async function installTrioPlugin(root: string): Promise<LoadedTrioPlugin> {
  const pluginId = "trio-plugin";
  const pluginDir = join(extensionsDir(root), pluginId);
  const logPath = join(root, "trio-calls.jsonl");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "asg-extension.json"),
    JSON.stringify({
      id: pluginId,
      name: "Trio Plugin",
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [{ id: "gateway.search:trio", name: "Trio Plugin" }],
    }),
    "utf8",
  );
  writeFileSync(join(pluginDir, "index.mjs"), trioPluginModuleSource(logPath), "utf8");
  const loaded = await loadExtensions(root, { logger: createSilentLogger() });
  if (loaded.errors.length > 0) {
    throw new Error(
      `Trio 插件加载失败：${loaded.errors.map((item) => `${item.id}: ${item.error}`).join("；")}`,
    );
  }
  return { pluginId, logPath, engines: loaded.engines };
}

export function readTrioPluginCalls(logPath: string): TrioPluginCall[] {
  return readJsonLines<TrioPluginCall>(logPath);
}

export function clearTrioPluginLog(logPath: string): void {
  writeFileSync(logPath, "", "utf8");
}

export function createMetricsSearchService(
  loaded: LoadedSettings,
  pluginEngines: readonly EngineProvider[] = [],
): MetricsSearchService {
  setExternalEngineProviders(pluginEngines);
  const metrics: SearchMetrics[] = [];
  const service = createRuntimeSearchService(loaded.settings, loaded.secrets, createSilentLogger(), {
    domainFilter: EMPTY_DOMAIN_FILTER,
    metricsSink: (metric) => metrics.push(metric),
  });
  return { service, metrics };
}

async function connectGatewayClient(url: string): Promise<GatewayClientConnection> {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client(
    { name: "stateless-ports-test", version: "1.0.0" },
    { capabilities: {} },
  );
  await client.connect(transport);
  return { client, transport };
}

export async function startGateway(
  loaded: LoadedSettings,
  pluginEngines: readonly EngineProvider[] = [],
): Promise<GatewayHandle> {
  const logger = createSilentLogger();
  setExternalEngineProviders(pluginEngines);
  const http = await startHttpServer(
    { settings: loaded.settings, secrets: loaded.secrets, logger },
    async (settings, secrets, serverLogger) => {
      const server = await createServer(settings, secrets, serverLogger);
      setExternalEngineProviders(pluginEngines);
      return server;
    },
  );
  let connection: GatewayClientConnection;
  try {
    connection = await connectGatewayClient(http.url);
  } catch (error) {
    await http.close();
    await closeGatewayRuntime();
    resetExternalEngineProvidersForTests();
    throw error;
  }
  return {
    url: http.url,
    client: connection.client,
    close: async () => {
      try {
        await connection.client.close();
      } catch {
        // 连接已断开时清理仍继续。
      }
      await http.close();
      await closeGatewayRuntime();
      resetExternalEngineProvidersForTests();
    },
  };
}

function contentText(content: unknown): string {
  return (content as ReadonlyArray<{ type?: string; text?: string }>)
    .map((item) => (item.type === "text" && typeof item.text === "string" ? item.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

export async function callGatewaySearch(
  client: Client,
  args: Record<string, unknown>,
): Promise<GatewaySearchReply> {
  const result = await client.callTool({ name: "search", arguments: args });
  return {
    isError: result.isError === true,
    text: contentText(result.content),
  };
}

export function unexpectedOriginUrls(
  urls: readonly string[],
  allowedOrigins: readonly string[],
): string[] {
  return urls.filter((raw) => {
    const parsed = new URL(raw);
    const allowed = allowedOrigins.includes(parsed.origin);
    return !allowed || parsed.pathname === "/config" || parsed.pathname === "/search";
  });
}
