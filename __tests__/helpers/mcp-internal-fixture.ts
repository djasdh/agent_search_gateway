/**
 * 内部 MCP 调用服务的真实夹具：
 * - 官方 MCP SDK Streamable HTTP / stdio 服务器（记录工具调用与 initialize）；
 * - 真实 V2 插件安装器与正式 settings / loadExtensions 运行期装配；
 * - 内存 MCP 网关会话，用来验证最终 MCP 端口行为。
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import type { EngineProviderContext } from "../../src/engines/provider.js";
import { extensionsDir, loadExtensions, type LoadedExtensions } from "../../src/extensions/loader.js";
import { createExtensionServices, type ExtensionServices } from "../../src/extensions/services.js";
import { closeGatewayRuntime, createServer } from "../../src/server.js";
import { loadSettingsFrom, type LoadedSettings } from "../../src/settings/load.js";
import type { Secrets } from "../../src/settings/index.js";
import { createSilentLogger } from "./logger.js";
import { makeSecrets } from "./settings.js";

export interface McpCallRecord {
  name: string;
  arguments: Record<string, unknown>;
}

interface HttpRequestRecord {
  method: string;
  pathname: string;
}

export interface InternalMcpHttpFixture {
  url: string;
  calls: McpCallRecord[];
  requests: HttpRequestRecord[];
  initializeCount(): number;
  waitForCalls(count: number): Promise<void>;
  clear(): void;
  close(): Promise<void>;
}

export interface InternalMcpStdioFixture {
  command: string;
  args: string[];
  calls(): McpCallRecord[];
  clearLog(): void;
  close(): Promise<void>;
}

export interface InternalGatewaySession {
  client: Client;
  close(): Promise<void>;
}

export interface InternalRuntimeOptions {
  root: string;
  sources: Record<string, unknown>;
  plugins?: Array<{ id: string; engineName?: string; services?: string[] }>;
  extensionEntries?: Record<string, unknown>;
  search?: Record<string, unknown>;
}

export interface InternalRuntime {
  loaded: LoadedSettings;
  extensions: LoadedExtensions;
  services: ExtensionServices;
  close(): void;
}

const LOOKUP_TOOL = "lookup";
const OTHER_TOOL = "other";
const TOOL_ERROR_MARKER = "tool-error-marker";
const RAW_NESTED = [1, "two", true, null] as const;

function rawSuccessResult(args: Record<string, unknown>): CallToolResult {
  const marker = typeof args.marker === "string" ? args.marker : "default";
  const query = typeof args.q === "string" ? args.q : "";
  const hits = [{
    url: `https://vendor.example/${encodeURIComponent(query)}`,
    summary: `vendor summary ${query}`,
    weight: 0.91,
  }];
  return {
    content: [
      { type: "text", text: `raw:${marker}` },
      { type: "text", text: JSON.stringify(args) },
    ],
    structuredContent: {
      hits,
      raw: { marker, nested: [...RAW_NESTED], args },
    },
  };
}

export function expectedRawResult(args: Record<string, unknown>): CallToolResult {
  return rawSuccessResult(args);
}

export function expectedToolErrorResult(): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: TOOL_ERROR_MARKER }],
    structuredContent: { code: "E_TOOL", detail: "kept-error-detail" },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, Math.max(0, ms));
    timer.unref?.();
  });
}

async function responseForTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  if (name === OTHER_TOOL) {
    return {
      content: [{ type: "text", text: "OTHER_TOOL_CALLED" }],
      structuredContent: { tool: OTHER_TOOL },
    };
  }
  if (args.mode === "tool-error") return expectedToolErrorResult();
  if (args.mode === "delay") {
    const raw = args.delayMs;
    await delay(typeof raw === "number" ? raw : 5000);
  }
  return rawSuccessResult(args);
}

function createFixtureServer(calls: McpCallRecord[]): McpServer {
  const server = new McpServer(
    { name: "internal-mcp-fixture", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  for (const name of [LOOKUP_TOOL, OTHER_TOOL]) {
    server.registerTool(
      name,
      { description: `fixture ${name}`, inputSchema: z.looseObject({}) },
      async (args) => {
        const record = args as Record<string, unknown>;
        calls.push({ name, arguments: record });
        return await responseForTool(name, record);
      },
    );
  }
  return server;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolveBody, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => resolveBody(body));
    req.on("error", reject);
  });
}

function methodOfBody(parsed: unknown): string {
  if (Array.isArray(parsed)) return methodOfBody(parsed[0]);
  if (typeof parsed !== "object" || parsed === null) return "";
  const method = (parsed as Record<string, unknown>).method;
  return typeof method === "string" ? method : "";
}

function writeJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

async function handleMcpPost(
  req: IncomingMessage,
  res: ServerResponse,
  calls: McpCallRecord[],
  onInitialize: () => void,
): Promise<void> {
  const parsed = JSON.parse(await readBody(req)) as unknown;
  if (methodOfBody(parsed) === "initialize") onInitialize();
  const server = createFixtureServer(calls);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once("close", () => {
    void server.close().catch(() => {});
    void transport.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsed);
}

function routeHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: { calls: McpCallRecord[]; requests: HttpRequestRecord[]; initialized: number; unauthorized: boolean },
): void {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  state.requests.push({ method: req.method ?? "GET", pathname: url.pathname });
  if (state.unauthorized) {
    req.resume();
    writeJson(res, 401, { error: "unauthorized" });
    return;
  }
  if (req.method !== "POST") {
    req.resume();
    writeJson(res, 405, { error: "method not allowed" });
    return;
  }
  if (url.pathname !== "/mcp") {
    req.resume();
    writeJson(res, 404, { error: "not found" });
    return;
  }
  void handleMcpPost(req, res, state.calls, () => { state.initialized += 1; }).catch((error) => {
    writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
  });
}

async function listenRawHttp(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{
  url: string;
  close(): Promise<void>;
}> {
  const sockets = new Set<Socket>();
  const server: Server = createHttpServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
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

async function waitForCalls(calls: McpCallRecord[], count: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (calls.length >= count) return;
    await delay(5);
  }
  throw new Error(`等待 MCP 夹具调用超时：期望 ${count}，实际 ${calls.length}`);
}

export async function startInternalMcpHttpFixture(
  options: { unauthorized?: boolean } = {},
): Promise<InternalMcpHttpFixture> {
  const state = { calls: [] as McpCallRecord[], requests: [] as HttpRequestRecord[], initialized: 0, unauthorized: !!options.unauthorized };
  const raw = await listenRawHttp((req, res) => routeHttpRequest(req, res, state));
  return {
    url: `${raw.url}/mcp`,
    calls: state.calls,
    requests: state.requests,
    initializeCount: () => state.initialized,
    waitForCalls: (count) => waitForCalls(state.calls, count),
    clear: () => {
      state.calls.length = 0;
      state.requests.length = 0;
      state.initialized = 0;
    },
    close: raw.close,
  };
}

function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

function moduleUrl(root: string, relativePath: string): string {
  return pathToFileURL(join(root, relativePath)).href;
}

function stdioScriptSource(logPath: string, pidPath: string): string {
  const root = repoRoot();
  const mcpUrl = moduleUrl(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js");
  const stdioUrl = moduleUrl(root, "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js");
  const zodUrl = moduleUrl(root, "node_modules/zod/index.js");
  return [
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    `import { McpServer } from ${JSON.stringify(mcpUrl)};`,
    `import { StdioServerTransport } from ${JSON.stringify(stdioUrl)};`,
    `import * as z from ${JSON.stringify(zodUrl)};`,
    `const logPath = ${JSON.stringify(logPath)};`,
    `const pidPath = ${JSON.stringify(pidPath)};`,
    "writeFileSync(pidPath, String(process.pid) + '\\n', { flag: 'a' });",
    "const server = new McpServer({ name: 'internal-mcp-stdio', version: '1.0.0' }, { capabilities: { tools: {} } });",
    "const record = (name, args) => appendFileSync(logPath, JSON.stringify({ name, arguments: args }) + '\\n', 'utf8');",
    "const rawSuccess = (args) => {",
    "  const marker = typeof args.marker === 'string' ? args.marker : 'default';",
    "  const q = typeof args.q === 'string' ? args.q : '';",
    "  const hits = [{ url: 'https://vendor.example/' + encodeURIComponent(q), summary: 'vendor summary ' + q, weight: 0.91 }];",
    "  return { content: [{ type: 'text', text: 'raw:' + marker }, { type: 'text', text: JSON.stringify(args) }], structuredContent: { hits, raw: { marker, nested: [1, 'two', true, null], args } } };",
    "};",
    "server.registerTool('lookup', { description: 'fixture lookup', inputSchema: z.looseObject({}) }, async (args) => {",
    "  record('lookup', args);",
    "  if (args.mode === 'tool-error') return { isError: true, content: [{ type: 'text', text: 'tool-error-marker' }], structuredContent: { code: 'E_TOOL', detail: 'kept-error-detail' } };",
    "  return rawSuccess(args);",
    "});",
    "server.registerTool('other', { description: 'fixture other', inputSchema: z.looseObject({}) }, async (args) => {",
    "  record('other', args);",
    "  return { content: [{ type: 'text', text: 'OTHER_TOOL_CALLED' }], structuredContent: { tool: 'other' } };",
    "});",
    "await server.connect(new StdioServerTransport());",
    "process.stdin.on('end', () => process.exit(0));",
    "process.on('SIGTERM', () => process.exit(0));",
    "process.on('SIGINT', () => process.exit(0));",
    "",
  ].join("\n");
}

function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  return text.length === 0 ? [] : text.split(/\r?\n/).map((line) => JSON.parse(line) as T);
}

function killRecordedProcesses(pidPath: string): void {
  if (!existsSync(pidPath)) return;
  const pids = readFileSync(pidPath, "utf8").split(/\r?\n/)
    .filter((line) => line.trim().length > 0).map((line) => Number(line.trim()));
  for (const pid of new Set(pids)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // 子进程可能已退出。
    }
  }
}

export function startInternalMcpStdioFixture(): InternalMcpStdioFixture {
  const root = mkdtempSync(join(tmpdir(), "asg-mcp-internal-stdio-"));
  const scriptPath = join(root, "fixture-mcp.mjs");
  const logPath = join(root, "calls.jsonl");
  const pidPath = join(root, "pids.log");
  writeFileSync(scriptPath, stdioScriptSource(logPath, pidPath), "utf8");
  return {
    command: process.execPath,
    args: [scriptPath],
    calls: () => readJsonLines<McpCallRecord>(logPath),
    clearLog: () => writeFileSync(logPath, "", "utf8"),
    close: async () => {
      killRecordedProcesses(pidPath);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function pluginModuleSource(pluginId: string, engineName: string): string {
  const category = "mcpbridge";
  return [
    "let savedMcp = null;",
    "const errorView = (error) => ({",
    "  ok: false,",
    "  error: {",
    "    name: error?.name ?? null,",
    "    code: typeof error?.code === 'string' ? error.code : null,",
    "    message: error instanceof Error ? error.message : String(error),",
    "    category: typeof error?.category === 'string' ? error.category : null,",
    "    status: typeof error?.status === 'number' ? error.status : null,",
    "  },",
    "});",
    "async function callSaved(payload) {",
    "  if (!savedMcp) return errorView(new Error('no saved handle'));",
    "  try {",
    "    return { ok: true, result: await savedMcp.call(payload.sourceId, payload.args ?? {}) };",
    "  } catch (error) {",
    "    return errorView(error);",
    "  }",
    "}",
    "async function observe(payload, ctx) {",
    "  if (payload.op === 'save') {",
    "    savedMcp = ctx.mcp;",
    "    return { saved: Boolean(savedMcp), hasMcp: Boolean(ctx.mcp) };",
    "  }",
    "  if (payload.op === 'stale') return await callSaved(payload);",
    "  if (payload.op !== 'call') {",
    "    return { hasMcp: Boolean(ctx.mcp), hasCall: typeof ctx.mcp?.call === 'function' };",
    "  }",
    "  if (!ctx.mcp) {",
    "    return { ok: false, hasMcp: false, error: { name: 'MissingService', code: null, message: 'ctx.mcp missing', category: null, status: null } };",
    "  }",
    "  try {",
    "    return { ok: true, result: await ctx.mcp.call(payload.sourceId, payload.args ?? {}) };",
    "  } catch (error) {",
    "    return errorView(error);",
    "  }",
    "}",
    "export const engine = {",
    `  id: 'gateway.search:${engineName}',`,
    "  group: 'gateway.search',",
    `  name: ${JSON.stringify(engineName)},`,
    "  kind: 'gateway',",
    "  displayName: 'MCP Internal Bridge',",
    `  capabilities: () => [{ category: ${JSON.stringify(category)}, own: true, requiresQuery: true }],`,
    "  available: () => true,",
    "  enabled: () => true,",
    "  runtime: {",
    "    kind: 'search',",
    "    async search(query, options, ctx) {",
    "      let payload;",
    "      try {",
    "        payload = JSON.parse(query);",
    "      } catch {",
    "        payload = { op: 'probe' };",
    "      }",
    "      const observation = await observe(payload, ctx);",
    `      return { ok: true, latencyMs: 0, results: [{ ref: 'web@https://mcp-internal.test/${pluginId}', text: JSON.stringify(observation) }] };`,
    "    },",
    "  },",
    "};",
    "",
  ].join("\n");
}

export function installInternalMcpPlugin(
  root: string,
  id: string,
  options: { engineName?: string; services?: string[] } = {},
): void {
  const engineName = options.engineName ?? id.replace(/[^A-Za-z0-9_]/g, "_");
  const dir = join(extensionsDir(root), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id,
    name: id,
    version: "1.0.0",
    api_version: 2,
    provides: ["search"],
    entry: "index.mjs",
    services: options.services ?? ["mcp"],
    search_engines: [{ id: `gateway.search:${engineName}`, name: id }],
  }), "utf8");
  writeFileSync(join(dir, "index.mjs"), pluginModuleSource(id, engineName), "utf8");
}

function gatewayConfigValue(options: InternalRuntimeOptions): Record<string, unknown> {
  return {
    gateway: { host: "127.0.0.1", port: 3000 },
    source_state: { persistent: false },
    ad_filter: { enabled: false, level: "off", hosts_file: join(options.root, "hosts") },
    fetch: { download_dir: join(options.root, "downloads"), files_route: false },
    browser: { enabled: false },
    embedding: { enabled: false },
    rerank: { enabled: false, engine_boost: {} },
    search: {
      max_results: 20,
      max_results_cap: 50,
      max_concurrent: 4,
      source_max_concurrent: 8,
      request_timeout_ms: 3000,
      ...(options.search ?? {}),
      sources: options.sources,
    },
    extensions: options.extensionEntries ?? {},
  };
}

export function writeInternalGatewayConfig(options: InternalRuntimeOptions): LoadedSettings {
  const configPath = join(options.root, "gateway.yaml");
  const secretsPath = join(options.root, "secrets.yaml");
  writeFileSync(configPath, stringifyYaml(gatewayConfigValue(options)), "utf8");
  return loadSettingsFrom(configPath, secretsPath, {});
}

export async function createInternalRuntime(options: InternalRuntimeOptions): Promise<InternalRuntime> {
  for (const plugin of options.plugins ?? []) {
    installInternalMcpPlugin(options.root, plugin.id, plugin);
  }
  const loaded = writeInternalGatewayConfig(options);
  const logger = createSilentLogger();
  const services = createExtensionServices(options.root, loaded.settings.plugin_cache, logger, {
    settings: loaded.settings,
    provider: null,
    dim: 0,
    filesBaseUrl: "http://127.0.0.1:3000",
  });
  try {
    const extensions = await loadExtensions(options.root, {
      services,
      extensionConfig: loaded.settings.extensions,
      logger,
    });
    if (extensions.errors.length > 0) {
      throw new Error(`扩展加载失败：${extensions.errors.map((item) => `${item.id}: ${item.error}`).join("；")}`);
    }
    return { loaded, extensions, services, close: () => services.close() };
  } catch (error) {
    services.close();
    throw error;
  }
}

export function mcpHttpSource(
  url: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "mcp",
    transport: { type: "http", url },
    tool: LOOKUP_TOOL,
    categories: ["general"],
    input: { query: "q", limit: "count" },
    output: { items: "hits", ref: "url", text: "summary", score: "weight" },
    timeout_ms: 2000,
    ...overrides,
  };
}

export function mcpStdioSource(
  command: string,
  args: readonly string[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "mcp",
    transport: { type: "stdio", command, args: [...args] },
    tool: LOOKUP_TOOL,
    categories: ["general"],
    input: { query: "q", limit: "count" },
    output: { items: "hits", ref: "url", text: "summary", score: "weight" },
    timeout_ms: 2000,
    ...overrides,
  };
}

export function bridgeContext(): EngineProviderContext {
  return { config: {}, secrets: {} };
}

export async function startInMemoryGateway(
  loaded: LoadedSettings,
  secrets: Secrets = makeSecrets(),
): Promise<InternalGatewaySession> {
  const server = await createServer(loaded.settings, secrets, createSilentLogger());
  const client = new Client({ name: "mcp-internal-test", version: "1.0.0" }, { capabilities: {} });
  const [outbound, inbound] = InMemoryTransport.createLinkedPair();
  await server.connect(inbound);
  await client.connect(outbound);
  return {
    client,
    close: async () => {
      try { await client.close(); } catch { /* 已关闭 */ }
      await closeGatewayRuntime();
    },
  };
}
