/**
 * 黑盒测试公共设施：启动真实网关进程（src/index.ts）+ 真实 CLI 进程（src/cli/asg.ts），
 * 用本机 loopback 上的模拟 SearXNG 观察外部协议，不 import 内部业务实现。
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
const TSX_CLI = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SERVER_ENTRY = path.join(REPO_ROOT, "src", "index.ts");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "asg.ts");
const FIXTURE_DIR = path.join(HERE, "fixtures", "bb-search");

export interface SearxngObservation {
  method: string;
  path: string;
  q?: string;
  categories?: string;
  engines?: string;
  pageno?: string;
}

export interface BlackboxEnv {
  root: string;
  baseUrl: string;
  port: number;
  searxngUrl: string;
  searxngRequests: SearxngObservation[];
  childOutput: () => string;
  close: () => Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, body: unknown): void {
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitForGateway(baseUrl: string, child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`gateway exited early (${child.exitCode}):\n${output()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      /* not ready */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`gateway did not become healthy in time:\n${output()}`);
}

export interface BlackboxGatewayOptions {
  /** 追加到临时 gateway.yaml 的 search 段（已经是 YAML 缩进后的多行）。 */
  extraSearchYaml?: string[];
  /** 追加到临时 gateway.yaml 顶层的扩展段（如 extensions 配置）。 */
  extraConfigLines?: string[];
}

export async function startBlackboxGateway(options: BlackboxGatewayOptions = {}): Promise<BlackboxEnv> {
  const searxngRequests: SearxngObservation[] = [];
  let searxngConfigCalls = 0;
  const searxngServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const obs: SearxngObservation = { method: req.method ?? "GET", path: url.pathname };
    for (const key of ["q", "categories", "engines", "pageno"] as const) {
      const value = url.searchParams.get(key);
      if (value !== null) obs[key] = value;
    }
    if (req.method === "POST") await readBody(req).catch(() => "");
    searxngRequests.push(obs);

    if (url.pathname === "/config") {
      searxngConfigCalls += 1;
      sendJson(res, {
        engines: [
          { name: "mock", enabled: true },
          { name: "exaapi", enabled: true },
          { name: "tavily", enabled: true },
          { name: "firecrawl", enabled: true },
          { name: "zhihu", enabled: true },
          { name: "zhihu web", enabled: true },
        ],
        categories: ["general", "news", "images", "science", "videos", "files"],
      });
      return;
    }
    if (url.pathname === "/search") {
      const q = url.searchParams.get("q") ?? "";
      const engines = url.searchParams.get("engines") ?? "";
      const categories = url.searchParams.get("categories") ?? "";
      const results = [
        {
          url: `https://searx.example/${encodeURIComponent(q)}`,
          title: `Baseline General Hit: ${q}`,
          content: `searx category=${categories} engines=${engines} q=${q}`,
          engine: "mock",
          score: 0.9,
        },
      ];
      if (categories === "images") {
        results.push({
          url: `https://searx.example/image/${encodeURIComponent(q)}`,
          title: "Baseline Image",
          content: "",
          engine: "mock",
          score: 0.8,
          img_src: "https://img.example/one.jpg",
          thumbnail_src: "https://img.example/one-thumb.jpg",
          resolution: "800 x 600",
          img_format: "jpg",
          source: "example",
        });
      }
      sendJson(res, { query: q, results });
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise<void>((resolve) => searxngServer.listen(0, "127.0.0.1", resolve));
  const searxngPort = (searxngServer.address() as AddressInfo).port;
  const searxngUrl = `http://127.0.0.1:${searxngPort}`;

  const root = mkdtempSync(path.join(tmpdir(), "asg-blackbox-"));
  const extensionDir = path.join(root, "data", "extensions", "bb-search");
  mkdirSync(path.dirname(extensionDir), { recursive: true });
  cpSync(FIXTURE_DIR, extensionDir, { recursive: true });

  const writeConfig = (port: number): void => {
    writeFileSync(
      path.join(root, "gateway.yaml"),
      [
        "gateway:",
        "  host: 127.0.0.1",
        `  port: ${port}`,
        "logging:",
        "  level: error",
        "  file: \"\"",
        "searxng:",
        `  url: ${searxngUrl}`,
        "  timeout_ms: 3000",
        "flaresolverr:",
        "  enabled: false",
        "search:",
        "  max_results: 5",
        "  cache_ttl_ms: 60000",
        "  engines:",
        "    resident: []",
        "    rotating: []",
        ...(options.extraSearchYaml ?? []),
        "  reverse_image:",
        "    enabled: false",
        "    sources: []",
        "rerank:",
        "  enabled: false",
        "ad_filter:",
        "  enabled: false",
        "  level: off",
        "browser:",
        "  enabled: false",
        "embedding:",
        "  enabled: false",
        "corpus:",
        "  enabled: false",
        "extensions:",
        "  bb-search:",
        "    config:",
        "      enabled: true",
        "      prefix: \"cfg\"",
        ...(options.extraConfigLines ?? []),
        "",
      ].join("\n"),
      "utf8",
    );
  };
  writeFileSync(
    path.join(root, "secrets.yaml"),
    [
      "extensions:",
      "  bb-search:",
      "    token: \"blackbox-fixture-token\"",
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o600 },
  );

  let port = 0;
  let child: ChildProcess | undefined;
  let output = "";
  let baseUrl = "";
  let lastError: unknown;
  // 并行运行的多个黑盒文件可能同时选中同一空闲端口；遇到 EADDRINUSE 有限重试。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    port = await freePort();
    writeConfig(port);
    output = "";
    const candidate = spawn(process.execPath, [TSX_CLI, SERVER_ENTRY], {
      cwd: root,
      env: {
        ...process.env,
        GATEWAY_CONFIG_FILE: path.join(root, "gateway.yaml"),
        GATEWAY_SECRETS_FILE: path.join(root, "secrets.yaml"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    candidate.stdout?.on("data", (chunk) => {
      output += String(chunk);
    });
    candidate.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    baseUrl = `http://127.0.0.1:${port}`;
    try {
      await waitForGateway(baseUrl, candidate, () => output);
      child = candidate;
      lastError = undefined;
      break;
    } catch (err) {
      lastError = err;
      candidate.kill("SIGKILL");
      if (!/EADDRINUSE/.test(output)) break;
    }
  }
  if (!child) {
    searxngServer.close();
    rmSync(root, { recursive: true, force: true });
    throw lastError ?? new Error("gateway failed to start");
  }
  const childRef = child;

  return {
    root,
    baseUrl,
    port,
    searxngUrl,
    searxngRequests,
    childOutput: () => output,
    close: async () => {
      if (childRef.exitCode === null) {
        childRef.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            childRef.kill("SIGKILL");
            resolve();
          }, 3000);
          childRef.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      await new Promise<void>((resolve) => searxngServer.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export interface McpToolResult {
  status: number;
  isError: boolean;
  text: string;
  sessionId: string;
}

function parseMcpMessage(text: string): any {
  const line = text.split(/\r?\n/).find((item) => item.startsWith("data: "));
  return JSON.parse(line ? line.slice("data: ".length) : text);
}

export async function mcpCall(
  baseUrl: string,
  tool: string,
  args: Record<string, unknown>,
  session?: string,
): Promise<McpToolResult> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (session) headers["Mcp-Session-Id"] = session;
  let sessionId = session;
  if (!sessionId) {
    const init = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "blackbox", version: "1" },
        },
      }),
    });
    sessionId = init.headers.get("mcp-session-id") ?? "";
    await init.text();
  }
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { ...headers, "Mcp-Session-Id": sessionId },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  const raw = await res.text();
  const message = parseMcpMessage(raw);
  const content = message?.result?.content;
  const text = Array.isArray(content)
    ? content.map((item: { text?: string }) => item.text ?? "").join("\n")
    : "";
  return { status: res.status, isError: Boolean(message?.result?.isError), text, sessionId };
}

export function runCli(root: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const run = spawnSync(process.execPath, [TSX_CLI, CLI_ENTRY, "--root", root, "--json", ...args], {
    cwd: root,
    env: { ...env, GATEWAY_SECRETS_FILE: path.join(root, "secrets.yaml") },
    encoding: "utf8",
    timeout: 20_000,
  });
  const lines = run.stdout.trim().split(/\r?\n/).filter((line) => line.length > 0);
  let json: any;
  try {
    json = JSON.parse(lines.at(-1) ?? "null");
  } catch {
    json = null;
  }
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, json };
}

/** 脱敏：去掉临时根路径和端口；保留可复现的协议字段。 */
export function sanitizeValue(value: unknown, env: BlackboxEnv): unknown {
  const text = JSON.stringify(value)
    .split(env.root)
    .join("<ROOT>")
    .split(`127.0.0.1:${env.port}`)
    .join("127.0.0.1:<PORT>")
    .split(`127.0.0.1:${new URL(env.searxngUrl).port}`)
    .join("127.0.0.1:<SEARXNG_PORT>")
    .replace(/\d+(?:\.\d+)?ms/g, "<MS>");
  return JSON.parse(text);
}

export const BASELINE_PATH = path.join(HERE, "baseline.json");

export function readBaselineFile(): Record<string, unknown> {
  return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, unknown>;
}

export function writeBaselineFile(data: Record<string, unknown>): void {
  writeFileSync(BASELINE_PATH, JSON.stringify(data, null, 2) + "\n", "utf8");
}
