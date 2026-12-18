/**
 * 无状态搜索端口的真实回环夹具：
 * - 原始 SearXNG HTTP 响应（记录所有请求路径与查询词）；
 * - 官方 MCP SDK 的 Streamable HTTP 服务端夹具（每请求独立无状态传输）；
 * - 官方 MCP SDK 的 stdio 服务端脚本（真实子进程，调用记录落临时文件）。
 */

import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export interface HttpRequestRecord {
  method: string;
  pathname: string;
  url: string;
  query: string;
}

export interface SearxngReply {
  status?: number;
  headers?: Record<string, string>;
  body: string;
}

export interface SearxngLoopbackOptions {
  engines?: readonly string[];
  categories?: readonly string[];
  respond?: (record: HttpRequestRecord) => SearxngReply;
}

export interface SearxngLoopback {
  url: string;
  port: number;
  requests: HttpRequestRecord[];
  searchRequests: HttpRequestRecord[];
  clear(): void;
  close(): Promise<void>;
}

interface RawHttpLoopback {
  url: string;
  port: number;
  close(): Promise<void>;
}

async function listenHttpLoopback(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<RawHttpLoopback> {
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
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requestRecord(req: IncomingMessage): HttpRequestRecord {
  const rawUrl = req.url ?? "/";
  const parsed = new URL(rawUrl, "http://127.0.0.1");
  return {
    method: req.method ?? "GET",
    pathname: parsed.pathname,
    url: rawUrl,
    query: parsed.searchParams.get("q") ?? "",
  };
}

export function jsonSearxngReply(value: unknown, status = 200): SearxngReply {
  return {
    status,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  };
}

function writeSearxngReply(res: ServerResponse, reply: SearxngReply): void {
  res.writeHead(reply.status ?? 200, {
    "Content-Type": "application/json",
    ...(reply.headers ?? {}),
  });
  res.end(reply.body);
}

function searxngConfigReply(options: SearxngLoopbackOptions): SearxngReply {
  const engines = (options.engines ?? ["mock"]).map((name) => ({
    name,
    enabled: true,
    categories: ["general"],
  }));
  return jsonSearxngReply({
    engines,
    categories: [...(options.categories ?? ["general"])],
  });
}

function handleSearxngRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: SearxngLoopbackOptions,
  requests: HttpRequestRecord[],
  searchRequests: HttpRequestRecord[],
): void {
  const record = requestRecord(req);
  requests.push(record);
  if (record.pathname === "/config") {
    writeSearxngReply(res, searxngConfigReply(options));
    return;
  }
  if (record.pathname === "/search") {
    searchRequests.push(record);
    writeSearxngReply(
      res,
      options.respond ? options.respond(record) : jsonSearxngReply({ results: [] }),
    );
    return;
  }
  writeSearxngReply(res, jsonSearxngReply({ error: "not found" }, 404));
}

export async function startSearxngLoopback(
  options: SearxngLoopbackOptions = {},
): Promise<SearxngLoopback> {
  const requests: HttpRequestRecord[] = [];
  const searchRequests: HttpRequestRecord[] = [];
  const raw = await listenHttpLoopback((req, res) => {
    try {
      handleSearxngRequest(req, res, options, requests, searchRequests);
    } catch (error) {
      writeSearxngReply(res, jsonSearxngReply({ error: messageOf(error) }, 500));
    }
  });
  return {
    url: raw.url,
    port: raw.port,
    requests,
    searchRequests,
    clear: () => {
      requests.length = 0;
      searchRequests.length = 0;
    },
    close: raw.close,
  };
}

export interface ToolCallRecord {
  name: string;
  arguments: Record<string, unknown>;
}

export interface VendorBilling {
  upstreamCalls: number;
  usage: Array<{ unit: string; amount: number }>;
  cost: { currency: string; amount: number; estimated: boolean };
}

export interface VendorItem {
  url: string;
  summary: string;
  weight: number;
  billing: VendorBilling;
}

export function vendorBilling(): VendorBilling {
  return {
    upstreamCalls: 1,
    usage: [{ unit: "requests", amount: 1 }],
    cost: { currency: "USD", amount: 0, estimated: true },
  };
}

export function makeVendorItem(url: string, summary: string, weight: number): VendorItem {
  return { url, summary, weight, billing: vendorBilling() };
}

export function vendorHit(query: string): VendorItem {
  return makeVendorItem(
    `https://vendor.example/${encodeURIComponent(query)}`,
    `vendor summary ${query}`,
    0.91,
  );
}

export type McpToolOutcome =
  | { kind: "ok"; hits: unknown[] }
  | { kind: "tool-error"; text: string };

export interface McpFixtureOptions {
  tool?: string;
  respond?: (args: Record<string, unknown>) => McpToolOutcome | Promise<McpToolOutcome>;
}

export interface McpHttpFixture {
  url: string;
  requests: HttpRequestRecord[];
  calls: ToolCallRecord[];
  clear(): void;
  close(): Promise<void>;
}

export interface StdioMcpFixture {
  command: string;
  args: string[];
  root: string;
  logPath: string;
  pidPath: string;
  calls(): ToolCallRecord[];
  clearLog(): void;
  close(): Promise<void>;
}

export const TOOL_FAILURE_MARKER = "MARKER_SECRET";

function defaultVendorOutcome(args: Record<string, unknown>): McpToolOutcome {
  const query = String(args.q ?? "");
  if (query === "tool-fail") {
    return { kind: "tool-error", text: `vendor tool failed ${TOOL_FAILURE_MARKER}` };
  }
  return { kind: "ok", hits: [vendorHit(query)] };
}

interface FixtureCallToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function callToolResultOf(outcome: McpToolOutcome): FixtureCallToolResult {
  if (outcome.kind === "tool-error") {
    return { isError: true, content: [{ type: "text", text: outcome.text }] };
  }
  return {
    content: [{ type: "text", text: "lookup ok" }],
    structuredContent: { hits: outcome.hits, billing: vendorBilling() },
  };
}

function createVendorServer(options: McpFixtureOptions, calls: ToolCallRecord[]): McpServer {
  const tool = options.tool ?? "lookup";
  const respond = options.respond ?? defaultVendorOutcome;
  const server = new McpServer(
    { name: "stateless-vendor-http", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.registerTool(
    tool,
    {
      description: "Vendor lookup fixture",
      inputSchema: { q: z.string(), count: z.number().optional() },
    },
    async (args) => {
      const record = args as Record<string, unknown>;
      calls.push({ name: tool, arguments: record });
      return callToolResultOf(await respond(record));
    },
  );
  return server;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolveBody, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => resolveBody(body));
    req.on("error", reject);
  });
}

function writeJsonHttp(
  res: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(value));
}

async function handleMcpHttpPost(
  req: IncomingMessage,
  res: ServerResponse,
  options: McpFixtureOptions,
  calls: ToolCallRecord[],
): Promise<void> {
  const text = await readBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    writeJsonHttp(res, 400, { error: "invalid json" });
    return;
  }
  const server = createVendorServer(options, calls);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.once("close", () => {
    void server.close().catch(() => {});
    void transport.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsed);
}

function createMcpHttpHandler(
  options: McpFixtureOptions,
  requests: HttpRequestRecord[],
  calls: ToolCallRecord[],
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const record = requestRecord(req);
    requests.push(record);
    if (record.method !== "POST") {
      writeJsonHttp(
        res,
        405,
        { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null },
        { Allow: "POST" },
      );
      return;
    }
    if (record.pathname !== "/mcp") {
      writeJsonHttp(res, 404, { error: "not found" });
      return;
    }
    void handleMcpHttpPost(req, res, options, calls).catch((error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      writeJsonHttp(res, 500, { error: messageOf(error) });
    });
  };
}

export async function startMcpHttpFixture(
  options: McpFixtureOptions = {},
): Promise<McpHttpFixture> {
  const requests: HttpRequestRecord[] = [];
  const calls: ToolCallRecord[] = [];
  const raw = await listenHttpLoopback(createMcpHttpHandler(options, requests, calls));
  return {
    url: `${raw.url}/mcp`,
    requests,
    calls,
    clear: () => {
      requests.length = 0;
      calls.length = 0;
    },
    close: raw.close,
  };
}

export function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  if (text.length === 0) return [];
  return text.split(/\r?\n/).map((line) => JSON.parse(line) as T);
}

function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

function absoluteModuleUrl(root: string, relativePath: string): string {
  return pathToFileURL(join(root, relativePath)).href;
}

function stdioScriptSource(logPath: string, pidPath: string): string {
  const root = repoRoot();
  const mcpUrl = absoluteModuleUrl(
    root,
    "node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js",
  );
  const stdioUrl = absoluteModuleUrl(
    root,
    "node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js",
  );
  const zodUrl = absoluteModuleUrl(root, "node_modules/zod/index.js");
  return [
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    `import { McpServer } from ${JSON.stringify(mcpUrl)};`,
    `import { StdioServerTransport } from ${JSON.stringify(stdioUrl)};`,
    `import * as z from ${JSON.stringify(zodUrl)};`,
    `const logPath = ${JSON.stringify(logPath)};`,
    `const pidPath = ${JSON.stringify(pidPath)};`,
    "writeFileSync(pidPath, String(process.pid) + '\\n', { flag: 'a' });",
    "const billing = { upstreamCalls: 1, usage: [{ unit: 'requests', amount: 1 }], cost: { currency: 'USD', amount: 0, estimated: true } };",
    "const hitsFor = (q) => [{ url: 'https://vendor.example/' + encodeURIComponent(q), summary: 'vendor summary ' + q, weight: 0.91, billing }];",
    "const server = new McpServer({ name: 'stateless-vendor-stdio', version: '1.0.0' }, { capabilities: { tools: {} } });",
    "server.registerTool('lookup', { description: 'Vendor lookup fixture', inputSchema: { q: z.string(), count: z.number().optional() } }, async (args) => {",
    "  appendFileSync(logPath, JSON.stringify({ name: 'lookup', arguments: args }) + '\\n', 'utf8');",
    "  const q = String(args.q ?? '');",
    "  if (q === 'tool-fail') return { isError: true, content: [{ type: 'text', text: 'vendor tool failed MARKER_SECRET' }] };",
    "  return { content: [{ type: 'text', text: 'lookup ok' }], structuredContent: { hits: hitsFor(q), billing } };",
    "});",
    "await server.connect(new StdioServerTransport());",
    "process.stdin.on('end', () => process.exit(0));",
    "process.on('SIGTERM', () => process.exit(0));",
    "process.on('SIGINT', () => process.exit(0));",
    "",
  ].join("\n");
}

function killRecordedProcesses(pidPath: string): void {
  if (!existsSync(pidPath)) return;
  const pids = readFileSync(pidPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => Number(line.trim()));
  for (const pid of new Set(pids)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // 子进程已退出。
    }
  }
}

export async function startStdioMcpFixture(): Promise<StdioMcpFixture> {
  const root = mkdtempSync(join(tmpdir(), "asg-stateless-stdio-"));
  const scriptPath = join(root, "vendor-mcp.mjs");
  const logPath = join(root, "calls.jsonl");
  const pidPath = join(root, "pids.log");
  writeFileSync(scriptPath, stdioScriptSource(logPath, pidPath), "utf8");
  return {
    command: process.execPath,
    args: [scriptPath],
    root,
    logPath,
    pidPath,
    calls: () => readJsonLines<ToolCallRecord>(logPath),
    clearLog: () => writeFileSync(logPath, "", "utf8"),
    close: async () => {
      killRecordedProcesses(pidPath);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
