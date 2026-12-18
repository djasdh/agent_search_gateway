import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invokeMcpTool } from "../src/engines/providers/mcp-transport.js";
import { loadSettings, type McpSourceSettings } from "../src/settings/index.js";

const LOADER_ENV: NodeJS.ProcessEnv = { ASG_FIXTURE_1: "env:ASG_FIXTURE_2" };
const RESOLVED_LITERAL = "env:ASG_FIXTURE_2";
const HOST_SECRET = "host-second-secret-value";

const dirs: string[] = [];
const servers: Server[] = [];

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-mcp-credentials-"));
  dirs.push(dir);
  return dir;
}

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

async function closeServers(): Promise<void> {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await closeServers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function outputYaml(): string[] {
  return [
    "      input:",
    "        query: q",
    "        limit: count",
    "      output:",
    "        items: hits",
    "        ref: url",
    "        text: summary",
    "        score: weight",
    "        billing: billing",
  ];
}

function mcpSource(dir: string, name: string, transportYaml: string[]): McpSourceSettings {
  writeFileSync(
    join(dir, "gateway.yaml"),
    [
      "gateway:",
      "  port: 3000",
      "search:",
      "  sources:",
      `    ${name}:`,
      "      type: mcp",
      "      transport:",
      ...transportYaml,
      "      tool: lookup",
      "      categories: [general]",
      ...outputYaml(),
      "      timeout_ms: 2000",
      "",
    ].join("\n"),
  );
  const loaded = loadSettings({
    configPath: join(dir, "gateway.yaml"),
    secretsPath: join(dir, "secrets.yaml"),
    env: LOADER_ENV,
  });
  const source = loaded.settings.search.sources[name];
  if (!source || source.type !== "mcp") throw new Error("MCP 源未按配置加载");
  return source;
}

async function readJsonEventually(file: string, timeoutMs = 2000): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error("stdio 夹具未写出观测文件");
}

describe("MCP 传输凭据只消费 loader 已解析结果", () => {
  it("HTTP 实际 header 为字面 env:ASG_FIXTURE_2，不二次读取宿主 ASG_FIXTURE_2", async () => {
    const dir = tmp();
    const observed: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      observed.push(req.headers.authorization);
      req.resume();
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end("{}");
    });
    const port = await listen(server);
    const source = mcpSource(dir, "vendor", [
      "        type: http",
      `        url: http://127.0.0.1:${port}/mcp`,
      "        headers:",
      '          Authorization: "env:ASG_FIXTURE_1"',
    ]);

    expect(source.transport).toMatchObject({
      type: "http",
      headers: { Authorization: RESOLVED_LITERAL },
    });

    vi.stubEnv("ASG_FIXTURE_2", HOST_SECRET);
    const result = await invokeMcpTool({
      settings: source,
      args: { q: "credential probe" },
      signal: new AbortController().signal,
      timeoutMs: 2000,
    });

    expect(result.ok).toBe(false);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed[0]).toBe(RESOLVED_LITERAL);
    expect(observed.every((value) => value === RESOLVED_LITERAL)).toBe(true);
    expect(observed).not.toContain(HOST_SECRET);
  });

  it("stdio 子进程收到的为字面 env:ASG_FIXTURE_2，不二次读取宿主 ASG_FIXTURE_2", async () => {
    const dir = tmp();
    const script = join(dir, "stdio-probe.mjs");
    const outFile = join(dir, "stdio-observed.json");
    writeFileSync(
      script,
      [
        'import { writeFileSync } from "node:fs";',
        "writeFileSync(process.env.ASG_OUT_FILE, JSON.stringify({ credential: process.env.ASG_SECRET ?? null }));",
        "process.exit(2);",
        "",
      ].join("\n"),
    );
    const source = mcpSource(dir, "local", [
      "        type: stdio",
      `        command: ${JSON.stringify(process.execPath)}`,
      `        args: [${JSON.stringify(script)}]`,
      "        env:",
      `          ASG_OUT_FILE: ${JSON.stringify(outFile)}`,
      '          ASG_SECRET: "env:ASG_FIXTURE_1"',
    ]);

    expect(source.transport).toMatchObject({
      type: "stdio",
      env: { ASG_SECRET: RESOLVED_LITERAL },
    });

    vi.stubEnv("ASG_FIXTURE_2", HOST_SECRET);
    const result = await invokeMcpTool({
      settings: source,
      args: { q: "credential probe" },
      signal: new AbortController().signal,
      timeoutMs: 2000,
    });

    expect(result.ok).toBe(false);
    const recorded = (await readJsonEventually(outFile)) as { credential?: string | null };
    expect(recorded.credential).toBe(RESOLVED_LITERAL);
    expect(recorded.credential).not.toBe(HOST_SECRET);
  });
});
