/**
 * 适配器仓库 V1 离线端到端夹具：
 * - 按原始文件字节生成完整 V1 本地临时仓库（repository.json、catalog/index.json、adapter.json 与包文件）；
 * - 真实 HTTP MCP 上游夹具（官方 MCP SDK，记录工具调用）；
 * - CLI / stdio MCP / HTTP MCP 三个真实入口启动器与 Python 工具调用封装。
 */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { stringify as stringifyYaml } from "yaml";
import {
  startMcpHttpFixture,
  type McpHttpFixture,
  type McpToolOutcome,
} from "./stateless-loopback.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, "..", "..");
export const TSX_CLI = join(REPO, "node_modules", "tsx", "dist", "cli.mjs");
export const CLI_ENTRY = join(REPO, "src", "cli", "asg.ts");
const FIXTURE_DIR = join(REPO, "__tests__", "fixtures", "adapter-e2e", "template");
const GATEWAY_MIN = "0.6.2";
const OPTIONAL_FILES = ["README.md", "verification.json", "generation.json"] as const;

export type AdapterKind = "alpha" | "beta";

interface PackageDefinition {
  id: string;
  fixture: AdapterKind;
  marker: string;
  prefix: string;
  engineId: string;
  objectType: string;
}

export const PACKAGE_DEFS: Record<AdapterKind, PackageDefinition> = {
  alpha: {
    id: "alpha-e2e",
    fixture: "alpha",
    marker: "alpha-fixture",
    prefix: "alpha",
    engineId: "gateway.search:alpha_e2e",
    objectType: "alpha.note",
  },
  beta: {
    id: "beta-e2e",
    fixture: "beta",
    marker: "beta-fixture",
    prefix: "beta",
    engineId: "gateway.search:beta_e2e",
    objectType: "beta.note",
  },
};

export interface AdapterPackageInfo {
  id: string;
  version: string;
  packageSha256: string;
  engineId: string;
  objectType: string;
  marker: string;
  prefix: string;
  fixture: AdapterKind;
}

export type FetchAdapterFixtures = Record<"http" | "cli" | "mcp", { id: string; expectedText: string }>;

export interface AdapterE2eWorkspace {
  parent: string;
  root: string;
  work: string;
  repoDir: string;
  packages: Record<AdapterKind, AdapterPackageInfo>;
  upstream: Record<AdapterKind, McpHttpFixture>;
  cleanup(): Promise<void>;
}

export interface PythonToolResult {
  raw: CallToolResult;
  text: string;
  isError: boolean;
  stdout: string;
  stderr: string;
  exit_code: unknown;
}

function probePython(command: string): boolean {
  const probe = spawnSync(command, ["-c", "import sys; print(sys.version_info[0])"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  return probe.status === 0 && probe.stdout.trim() === "3";
}

function detectPython(): string {
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  const configured = process.env.ASG_PYTHON?.trim();
  for (const candidate of configured ? [configured, ...candidates] : candidates) {
    if (probePython(candidate)) return candidate;
  }
  throw new Error(`未找到 Python 3（已探测：${candidates.join(" / ")}）`);
}

export const PYTHON = detectPython();

export function sha256Bytes(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
  });
}

async function freeLoopbackPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

function adapterOutcome(def: PackageDefinition, args: Record<string, unknown>): McpToolOutcome {
  const q = typeof args.q === "string" ? args.q : "";
  if (q.startsWith("detail:")) {
    const id = q.slice("detail:".length);
    const relatedId = id.endsWith("-2") ? `${def.prefix}-1` : `${def.prefix}-2`;
    return {
      kind: "ok",
      hits: [{
        id,
        title: `${def.marker} Title ${id}`,
        summary: `detail ${id}`,
        marker: def.marker,
        relatedId,
      }],
    };
  }
  return {
    kind: "ok",
    hits: [1, 2].map((index) => ({
      id: `${def.prefix}-${index}`,
      title: `${def.marker} Title ${index}`,
      summary: `hit ${q}`,
      marker: def.marker,
      relatedId: `${def.prefix}-${index === 1 ? 2 : 1}`,
    })),
  };
}

async function startUpstream(kind: AdapterKind): Promise<McpHttpFixture> {
  const def = PACKAGE_DEFS[kind];
  return startMcpHttpFixture({ respond: (args) => adapterOutcome(def, args) });
}

function gatewayYamlFor(id: string, upstreamUrl: string): string {
  return stringifyYaml({
    search: {
      sources: {
        private_upstream: {
          type: "mcp",
          adapter_only: true,
          tool: "lookup",
          transport: { type: "http", url: upstreamUrl },
          timeout_ms: 5000,
        },
      },
    },
    extensions: {
      [id]: { mcp_sources: ["private_upstream"] },
    },
  });
}

function templateReplacements(def: PackageDefinition): Record<string, string> {
  const title = `${def.fixture[0]!.toUpperCase()}${def.fixture.slice(1)}`;
  return {
    __ADAPTER_ID__: def.id,
    __ENGINE_ID__: def.engineId,
    __OBJECT_TYPE__: def.objectType,
    __PREFIX__: def.prefix,
    __DISPLAY_NAME__: `${title} E2E Adapter`,
    __ENGINE_DISPLAY_NAME__: `${title} E2E Search`,
  };
}

function renderTemplate(text: string, replacements: Record<string, string>): string {
  let rendered = text;
  for (const [token, value] of Object.entries(replacements)) {
    rendered = rendered.split(token).join(value);
  }
  return rendered;
}

function renderFixtureFile(name: string, def: PackageDefinition): Buffer {
  const text = readFileSync(join(FIXTURE_DIR, name), "utf8");
  return Buffer.from(renderTemplate(text, templateReplacements(def)), "utf8");
}

function writePackageFiles(
  targetDir: string,
  def: PackageDefinition,
  upstreamUrl: string,
): Record<"asg-extension.json" | "index.mjs" | "gateway.yaml", Buffer> {
  mkdirSync(targetDir, { recursive: true });
  for (const name of OPTIONAL_FILES) {
    writeFileSync(join(targetDir, name), readFileSync(join(FIXTURE_DIR, name)));
  }
  const manifestBytes = renderFixtureFile("asg-extension.json", def);
  const entryBytes = renderFixtureFile("index.mjs", def);
  const gatewayBytes = Buffer.from(gatewayYamlFor(def.id, upstreamUrl), "utf8");
  writeFileSync(join(targetDir, "asg-extension.json"), manifestBytes);
  writeFileSync(join(targetDir, "index.mjs"), entryBytes);
  writeFileSync(join(targetDir, "gateway.yaml"), gatewayBytes);
  return {
    "asg-extension.json": manifestBytes,
    "index.mjs": entryBytes,
    "gateway.yaml": gatewayBytes,
  };
}

function catalogObjectCapability(
  adapterId: string,
  object: Record<string, unknown>,
): Record<string, unknown> {
  return {
    tool: "object",
    sourceId: adapterId,
    capability: {
      type: object.type,
      searchable: object.searchable === true,
      ...(typeof object.description === "string" ? { description: object.description } : {}),
      ...(Array.isArray(object.aliases) ? { aliases: object.aliases } : {}),
      ...(typeof object.ref_syntax === "string" ? { refSyntax: object.ref_syntax } : {}),
      ...(Array.isArray(object.examples) ? { examples: object.examples } : {}),
    },
  };
}

function catalogEntry(
  def: PackageDefinition,
  manifest: Record<string, unknown>,
  packageSha256: string,
): Record<string, unknown> {
  const objects = Array.isArray(manifest.objects)
    ? (manifest.objects as Array<Record<string, unknown>>)
    : [];
  const description = typeof manifest.description === "string" ? manifest.description : "";
  return {
    adapterId: def.id,
    platforms: ["e2e"],
    domain: "offline",
    objects: objects.map((item) => item.type),
    status: "passed",
    version: manifest.version,
    name: manifest.name,
    ...(description ? { description } : {}),
    aliases: [`${def.fixture}-alias`],
    gatewayMin: GATEWAY_MIN,
    packageSha256,
    requires: { commands: [], credentials: [] },
    capabilities: [
      {
        tool: "search",
        sourceId: def.engineId,
        capability: {
          category: "general",
          requiresQuery: true,
          description: `${def.marker} search`,
          aliases: [`${def.fixture}-query-alias`],
          examples: [`${def.fixture}-query`],
        },
      },
      ...objects.map((object) => catalogObjectCapability(def.id, object)),
    ],
  };
}

function writeAdapterPackage(
  repoDir: string,
  def: PackageDefinition,
  upstreamUrl: string,
): { info: AdapterPackageInfo; entry: Record<string, unknown> } {
  const targetDir = join(repoDir, "adapters", def.id);
  const required = writePackageFiles(targetDir, def, upstreamUrl);
  const manifest = JSON.parse(required["asg-extension.json"].toString("utf8")) as Record<string, unknown>;
  const files = {
    "asg-extension.json": sha256Bytes(required["asg-extension.json"]),
    "index.mjs": sha256Bytes(required["index.mjs"]),
    "gateway.yaml": sha256Bytes(required["gateway.yaml"]),
  };
  const adapter = {
    schema_version: 1,
    id: def.id,
    version: manifest.version,
    kind: "extension",
    gateway_min: GATEWAY_MIN,
    requires: { commands: [], credentials: [] },
    files,
  };
  const adapterBytes = Buffer.from(`${JSON.stringify(adapter, null, 2)}\n`, "utf8");
  writeFileSync(join(targetDir, "adapter.json"), adapterBytes);
  const packageSha256 = sha256Bytes(adapterBytes);
  const entry = catalogEntry(def, manifest, packageSha256);
  return {
    info: {
      id: def.id,
      version: String(manifest.version),
      packageSha256,
      engineId: def.engineId,
      objectType: def.objectType,
      marker: def.marker,
      prefix: def.prefix,
      fixture: def.fixture,
    },
    entry,
  };
}

function writeRepositoryIndex(repoDir: string, entries: Array<Record<string, unknown>>): void {
  mkdirSync(join(repoDir, "catalog"), { recursive: true });
  const repository = {
    schema_version: 1,
    name: "Adapter E2E Local Repository",
    description: "本地离线端到端夹具仓库",
    catalog: "catalog/index.json",
  };
  writeFileSync(
    join(repoDir, "repository.json"),
    `${JSON.stringify(repository, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(
    join(repoDir, "catalog", "index.json"),
    `${JSON.stringify(entries, null, 2)}\n`,
    "utf8",
  );
}

const FETCH_ENTRIES: Record<"http" | "cli" | "mcp", string> = {
  http: `const TARGET = "__TARGET_URL__";
export const fetch = {
  platform: "e2e", capabilities: [{ name: "__CAPABILITY_NAME__" }],
  match: (url) => url.href === TARGET,
  async fetch(url, ctx) {
    if (ctx.mcp) throw new Error("ctx.mcp injected");
    const res = await ctx.http.request(url.href, { method: "POST" });
    return { ok: true, status: res.status, contentType: "text/plain", bytes: Buffer.from(await res.text()) };
  },
};`,
  cli: `import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
const TARGET = "__TARGET_URL__";
const SCRIPT = 'fetch(process.argv[1], { method: "PUT" }).then((r) => r.text()).then((t) => process.stdout.write(t))';
export const fetch = {
  platform: "e2e", capabilities: [{ name: "__CAPABILITY_NAME__" }],
  match: (url) => url.href === TARGET,
  async fetch(url, ctx) {
    if (ctx.mcp || ctx.http) throw new Error("unexpected service");
    const { stdout } = await run(process.execPath, ["-e", SCRIPT, url.href], { timeout: 10000 });
    return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from(stdout) };
  },
};`,
  mcp: `const TARGET = "__TARGET_URL__";
let failOnce = true;
export const fetch = {
  platform: "e2e", capabilities: [{ name: "__CAPABILITY_NAME__" }],
  match: (url) => url.href === TARGET,
  async fetch(_url, ctx) {
    if (failOnce) { failOnce = false; return { ok: false, errorCode: "FIXTURE_ERROR", errorMessage: "fixture failure" }; }
    if (!ctx.mcp) throw new Error("ctx.mcp missing");
    const result = await ctx.mcp.call("private_upstream", { q: "mcp-fetch-e2e", count: 1 });
    const marker = result.structuredContent.hits[0].marker;
    return { ok: true, status: 200, contentType: "text/plain", bytes: Buffer.from(String(marker)) };
  },
};`,
};

/** 向已有 E2E 仓库追加 HTTP / CLI / MCP 三个抓取适配器，共用同一目标 URL。 */
export function addFetchAdapters(ws: AdapterE2eWorkspace, targetUrl: string): FetchAdapterFixtures {
  const defs = [
    { kind: "http" as const, services: ["http"], gatewayYaml: false, expectedText: "http-backend-response" },
    { kind: "cli" as const, services: undefined, gatewayYaml: false, expectedText: "cli-backend-response" },
    { kind: "mcp" as const, services: ["mcp"], gatewayYaml: true, expectedText: PACKAGE_DEFS.alpha.marker },
  ];
  const entries: Array<Record<string, unknown>> = [];
  const fixtures = {} as FetchAdapterFixtures;
  for (const def of defs) {
    const id = `fetch-${def.kind}-e2e`;
    const dir = join(ws.repoDir, "adapters", id);
    mkdirSync(dir, { recursive: true });
    const manifest = {
      id, name: `Fetch ${def.kind} E2E`, version: "1.0.0", api_version: 2, provides: ["fetch"], entry: "index.mjs",
      ...(def.services ? { services: def.services } : {}),
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const entryBytes = Buffer.from(renderTemplate(FETCH_ENTRIES[def.kind], {
      __TARGET_URL__: targetUrl,
      __CAPABILITY_NAME__: `${def.kind}-page`,
    }), "utf8");
    writeFileSync(join(dir, "asg-extension.json"), manifestBytes);
    writeFileSync(join(dir, "index.mjs"), entryBytes);
    const files: Record<string, string> = {
      "asg-extension.json": sha256Bytes(manifestBytes),
      "index.mjs": sha256Bytes(entryBytes),
    };
    if (def.gatewayYaml) {
      const gatewayBytes = Buffer.from(gatewayYamlFor(id, ws.upstream.alpha.url), "utf8");
      writeFileSync(join(dir, "gateway.yaml"), gatewayBytes);
      files["gateway.yaml"] = sha256Bytes(gatewayBytes);
    }
    const adapterBytes = Buffer.from(`${JSON.stringify({
      schema_version: 1, id, version: manifest.version, kind: "extension", gateway_min: GATEWAY_MIN,
      requires: { commands: [], credentials: [] }, files,
    }, null, 2)}\n`, "utf8");
    writeFileSync(join(dir, "adapter.json"), adapterBytes);
    entries.push({
      adapterId: id, platforms: ["e2e"], objects: [], status: "passed", version: manifest.version,
      name: manifest.name, gatewayMin: GATEWAY_MIN, packageSha256: sha256Bytes(adapterBytes),
      requires: { commands: [], credentials: [] },
      capabilities: [{ tool: "fetch", sourceId: id, capability: { name: `${def.kind}-page`, examples: [targetUrl] } }],
    });
    fixtures[def.kind] = { id, expectedText: def.expectedText };
  }
  const indexPath = join(ws.repoDir, "catalog", "index.json");
  const existing = JSON.parse(readFileSync(indexPath, "utf8")) as Array<Record<string, unknown>>;
  writeFileSync(indexPath, `${JSON.stringify([...existing, ...entries], null, 2)}\n`, "utf8");
  return fixtures;
}

export function buildAdapterRepository(
  repoDir: string,
  upstreamUrls: Record<AdapterKind, string>,
): Record<AdapterKind, AdapterPackageInfo> {
  mkdirSync(join(repoDir, "adapters"), { recursive: true });
  const built = (Object.keys(PACKAGE_DEFS) as AdapterKind[]).map((kind) => {
    const def = PACKAGE_DEFS[kind];
    return writeAdapterPackage(repoDir, def, upstreamUrls[kind]);
  });
  writeRepositoryIndex(
    repoDir,
    built.map((item) => item.entry),
  );
  return {
    alpha: built.find((item) => item.info.fixture === "alpha")!.info,
    beta: built.find((item) => item.info.fixture === "beta")!.info,
  };
}

function baseGatewayConfig(root: string, port: number): Record<string, unknown> {
  return {
    gateway: { host: "127.0.0.1", port },
    logging: { level: "error", file: "" },
    flaresolverr: { enabled: false },
    search: {
      max_results: 5,
      sources: {},
      reverse_image: { enabled: false, sources: [] },
    },
    rerank: { enabled: false },
    ad_filter: { enabled: false, level: "off" },
    browser: { enabled: false },
    embedding: { enabled: false },
    plugin_cache: { enabled: false },
    fetch: {
      files_route: false,
      download_dir: join(root, "downloads"),
      private_ip_exempt_cidrs: ["127.0.0.1/32"],
    },
    extensions: {},
  };
}

export function writeGatewayConfig(root: string, port: number): void {
  writeFileSync(
    join(root, "gateway.yaml"),
    stringifyYaml(baseGatewayConfig(root, port)),
    "utf8",
  );
}

export function writeRepositoriesConfig(root: string, repoDir: string, parent: string): void {
  const repositories = {
    version: 1,
    repositories: {
      local: { type: "local", path: repoDir, enabled: true },
      disabled: { type: "local", path: repoDir, enabled: false },
      missing: { type: "local", path: join(parent, "missing-adapter-repo"), enabled: true },
    },
  };
  writeFileSync(join(root, "repositories.yaml"), stringifyYaml(repositories), "utf8");
}

export function writeInvalidRepositoriesConfig(root: string, repoDir: string): void {
  const raw = {
    version: 2,
    repositories: {
      local: { type: "local", path: repoDir, enabled: true },
    },
  };
  writeFileSync(join(root, "repositories.yaml"), stringifyYaml(raw), "utf8");
}

async function closeWorkspace(
  parent: string,
  upstream: Partial<Record<AdapterKind, McpHttpFixture>>,
): Promise<void> {
  await Promise.allSettled([
    upstream.alpha?.close(),
    upstream.beta?.close(),
  ]);
  rmSync(parent, { recursive: true, force: true });
}

export async function createAdapterE2eWorkspace(): Promise<AdapterE2eWorkspace> {
  const parent = mkdtempSync(join(tmpdir(), "asg-adapter-e2e-"));
  const root = join(parent, "root");
  const work = join(parent, "work");
  const repoDir = join(parent, "repo");
  for (const dir of [root, work, repoDir]) mkdirSync(dir, { recursive: true });
  const upstream: Partial<Record<AdapterKind, McpHttpFixture>> = {};
  try {
    upstream.alpha = await startUpstream("alpha");
    upstream.beta = await startUpstream("beta");
    const port = await freeLoopbackPort();
    writeGatewayConfig(root, port);
    writeRepositoriesConfig(root, repoDir, parent);
    const packages = buildAdapterRepository(repoDir, {
      alpha: upstream.alpha.url,
      beta: upstream.beta.url,
    });
    return {
      parent,
      root,
      work,
      repoDir,
      packages,
      upstream: { alpha: upstream.alpha, beta: upstream.beta },
      cleanup: () => closeWorkspace(parent, upstream),
    };
  } catch (error) {
    await closeWorkspace(parent, upstream);
    throw error;
  }
}

export function runCliPython(
  root: string,
  work: string,
  code: string,
  timeout = 90_000,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(
      process.execPath,
      [TSX_CLI, CLI_ENTRY, "--root", root, "python", "-c", code],
      {
        cwd: work,
        env: { ...process.env, ASG_PYTHON: PYTHON },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({
        status,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, timeout);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => {
      stderr.push(Buffer.from(error.message, "utf8"));
      finish(null);
    });
    child.once("close", (code) => finish(code));
  });
}

function contentText(content: CallToolResult["content"]): string {
  return content
    .map((block) => (block.type === "text" ? block.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

function structuredField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function callPythonTool(client: Client, code: string): Promise<PythonToolResult> {
  const raw = (await client.callTool({
    name: "python",
    arguments: { code },
  })) as CallToolResult;
  const structured = raw.structuredContent as Record<string, unknown> | undefined;
  return {
    raw,
    text: contentText(raw.content),
    isError: raw.isError === true,
    stdout: structuredField(structured?.stdout),
    stderr: structuredField(structured?.stderr),
    exit_code: structured?.exit_code,
  };
}

export interface StdioHostHandle {
  client: Client;
  callPython(code: string): Promise<PythonToolResult>;
  close(): Promise<void>;
}

export async function startStdioHost(root: string, work: string): Promise<StdioHostHandle> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [TSX_CLI, CLI_ENTRY, "--root", root, "python", "--mcp"],
    cwd: work,
    env: { ...process.env, ASG_PYTHON: PYTHON },
  });
  const client = new Client({ name: "adapter-e2e-stdio", version: "1.0.0" });
  await client.connect(transport);
  let closeTask: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closeTask ??= client.close().catch(() => undefined);
    return closeTask;
  };
  return {
    client,
    callPython: (code) => callPythonTool(client, code),
    close,
  };
}

function moduleUrl(relativePath: string): string {
  return pathToFileURL(join(REPO, relativePath)).href;
}

function httpHostScript(readyPath: string): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    `import { Logger } from ${JSON.stringify(moduleUrl("src/logger.ts"))};`,
    `import { loadSettingsFrom } from ${JSON.stringify(moduleUrl("src/settings/load.ts"))};`,
    `import { closeGatewayRuntime, createServer, startHttpServer } from ${JSON.stringify(moduleUrl("src/server.ts"))};`,
    `const readyPath = ${JSON.stringify(readyPath)};`,
    "const root = process.cwd();",
    'const loaded = loadSettingsFrom(join(root, "gateway.yaml"), join(root, "secrets.yaml"), process.env);',
    'const logger = new Logger("error");',
    "const http = await startHttpServer(",
    "  { settings: loaded.settings, secrets: loaded.secrets, logger },",
    "  createServer,",
    ");",
    'writeFileSync(readyPath, JSON.stringify({ url: http.url }), "utf8");',
    "let closing = false;",
    "async function shutdown() {",
    "  if (closing) return;",
    "  closing = true;",
    "  await http.close().catch(() => undefined);",
    "  await closeGatewayRuntime().catch(() => undefined);",
    "  logger.close();",
    "  process.exit(0);",
    "}",
    'process.on("SIGTERM", () => { void shutdown(); });',
    'process.on("SIGINT", () => { void shutdown(); });',
    "process.stdin.resume();",
    'process.stdin.on("end", () => { void shutdown(); });',
    "",
  ].join("\n");
}

function killChildTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // 子进程已退出。
    }
  }
}

async function waitForReady(
  readyPath: string,
  child: ChildProcessWithoutNullStreams,
  stderrChunks: string[],
  timeoutMs = 30_000,
): Promise<{ url: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(readyPath)) {
      try {
        return JSON.parse(readFileSync(readyPath, "utf8")) as { url: string };
      } catch {
        // 写入尚未完成时继续等待。
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`HTTP 宿主提前退出 code=${child.exitCode}; stderr=${stderrChunks.join("")}`);
    }
    await delay(50);
  }
  throw new Error(`等待 HTTP 宿主就绪超时；stderr=${stderrChunks.join("")}`);
}

export interface HttpHostHandle {
  url: string;
  client: Client;
  callPython(code: string): Promise<PythonToolResult>;
  close(): Promise<void>;
}

export async function startHttpHost(root: string, work: string): Promise<HttpHostHandle> {
  const readyPath = join(work, "http-host-ready.json");
  const scriptPath = join(work, "adapter-e2e-http-host.mts");
  writeFileSync(scriptPath, httpHostScript(readyPath), "utf8");
  const child = spawn(process.execPath, [TSX_CLI, scriptPath], {
    cwd: root,
    env: { ...process.env, ASG_PYTHON: PYTHON },
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const stderrChunks: string[] = [];
  child.stderr.on("data", (chunk) => stderrChunks.push(String(chunk)));
  const closed = new Promise<void>((done) => {
    child.once("close", () => done());
  });
  let stopTask: Promise<void> | undefined;
  const stopChild = (): Promise<void> => {
    stopTask ??= (async () => {
      child.stdin.end();
      killChildTree(child, "SIGTERM");
      await Promise.race([closed, delay(3000)]);
      if (child.exitCode === null && child.signalCode === null) {
        killChildTree(child, "SIGKILL");
        await Promise.race([closed, delay(1000)]);
      }
    })();
    return stopTask;
  };
  try {
    const ready = await waitForReady(readyPath, child, stderrChunks);
    const transport = new StreamableHTTPClientTransport(new URL(ready.url));
    const client = new Client({ name: "adapter-e2e-http", version: "1.0.0" });
    await client.connect(transport);
    let closeTask: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closeTask ??= (async () => {
        await client.close().catch(() => undefined);
        await stopChild();
      })();
      return closeTask;
    };
    return {
      url: ready.url,
      client,
      callPython: (code) => callPythonTool(client, code),
      close,
    };
  } catch (error) {
    await stopChild();
    throw error;
  }
}

export function parseJsonOutput<T>(stdout: string): T {
  const lines = stdout
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  return JSON.parse(lines.at(-1) ?? "") as T;
}

export function installedExtensionFiles(root: string, id: string): string[] {
  const dir = join(root, "data", "extensions", id);
  const names = [
    join(dir, "adapter.json"),
    join(dir, "asg-extension.json"),
    join(dir, "index.mjs"),
    join(dir, "gateway.yaml"),
    join(dir, ".installation.json"),
    join(dir, "README.md"),
    join(dir, "verification.json"),
    join(dir, "generation.json"),
  ];
  return names.filter((file) => existsSync(file)).map((file) => file.slice(dir.length + 1));
}

export function readInstallationReceipt(root: string, id: string): Record<string, unknown> {
  const path = join(root, "data", "extensions", id, ".installation.json");
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}
