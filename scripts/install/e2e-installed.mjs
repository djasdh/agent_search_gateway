#!/usr/bin/env node
/** 安装后真实 E2E：稳定入口 python --mcp，临时 V2 夹具，discover/search/resolve/fetch/publish。 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const USAGE = "用法: node scripts/install/e2e-installed.mjs <installRoot> <workDir>";
const FIXTURE_ID = "e2e-fixture";
const FIXTURE_SOURCE_ID = "gateway.search:e2efixture";
const FIXTURE_REF = "e2e-fixture@item=42";
const FIXTURE_URL = "https://asg-fixture.invalid/e2e";
const FIXTURE_FETCH_TEXT = "fixture-fetch:default-label:/e2e";

const FIXTURE_MANIFEST = {
  id: FIXTURE_ID,
  name: "E2E Fixture",
  version: "1.0.0",
  api_version: 2,
  description: "安装后 E2E 临时夹具",
  provides: ["search", "fetch"],
  entry: "index.mjs",
  fetch_channels: [{ id: "e2efixture:local", name: "E2E Local", description: "本地夹具抓取通道" }],
  search_engines: [
    { id: FIXTURE_SOURCE_ID, name: "Python 验收源", description: "用于安装后验收的本地搜索源" },
  ],
  objects: [
    {
      type: "e2efixture.item",
      description: "安装后验收对象",
      schema: { type: "object", properties: { address: { type: "string" } } },
    },
  ],
  config_schema: {
    type: "object",
    properties: {
      enabled: { type: "boolean", default: true },
      label: { type: "string", default: "default-label" },
    },
  },
};

const FIXTURE_ENTRY = `
export const engine = {
  id: "${FIXTURE_SOURCE_ID}",
  group: "gateway.search",
  name: "e2efixture",
  kind: "gateway",
  displayName: "Python 验收源",
  description: "用于安装后 E2E 的本地搜索源",
  capabilities: () => [{ category: "general", requiresQuery: true, description: "本地验收搜索" }],
  available: () => true,
  enabled: (ctx) => ctx.pluginConfig?.enabled !== false,
  runtime: {
    kind: "search",
    search: async (query, options, ctx) => {
      const label = ctx.pluginConfig?.label ?? "missing";
      return {
        ok: true,
        latencyMs: 1,
        results: [{
          ref: "${FIXTURE_REF}",
          text: "fixture:" + query + ":" + label,
          score: 0.99,
        }],
        display: { items: [{ title: "Fixture", content: query, engines: ["e2efixture"] }] },
      };
    },
  },
};

export const fetch = {
  match: (url) => url.hostname === "asg-fixture.invalid",
  enabled: (ctx) => ctx.pluginConfig?.enabled !== false,
  available: () => true,
  capabilities: [{ name: "page", description: "本地夹具抓取" }],
  async fetch(url, ctx) {
    const label = ctx.pluginConfig?.label ?? "missing";
    const body = "fixture-fetch:" + label + ":" + url.pathname;
    return {
      ok: true,
      status: 200,
      contentType: "text/plain",
      finalUrl: url.href,
      bytes: Buffer.from(body, "utf8"),
    };
  },
};

export const resolve = async (address, options, ctx) => ({
  type: "e2efixture.item",
  data: {
    address,
    label: ctx.pluginConfig?.label ?? "missing",
    hasSignal: typeof options.signal?.aborted === "boolean",
  },
  version: "v1",
});
`;

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function assertInstalled(root) {
  const installed = readJson(join(root, "data", "installed.json"));
  const current = readJson(join(root, "data", "current.json"));
  const version = installed.current?.version;
  assert.equal(typeof version, "string", "installed.json 缺少当前版本");
  assert.ok(version.trim().length > 0, "installed.json 当前版本为空");
  assert.equal(current.version, version, "current.json 版本与 installed.json 不一致");
  const installedDir = resolve(root, installed.current.dir);
  const currentDir = resolve(root, current.dir);
  assert.equal(currentDir, installedDir, "current.json 目录与 installed.json 不一致");
  const versionJson = readJson(join(currentDir, "version.json"));
  assert.equal(versionJson.version, version, "version.json 版本不一致");
  const sha = String(process.env.GITHUB_SHA ?? "").trim();
  if (sha) assert.equal(versionJson.commit, sha, "version.json.commit 与 GITHUB_SHA 不一致");
  const pins = readJson(join(currentDir, "runtime", "pins.json"));
  assert.equal(typeof pins?.python?.version, "string", "runtime/pins.json 缺少 python.version");
  return { pythonVersion: pins.python.version };
}

function createFixture(root) {
  const dir = join(root, "data", "extensions", FIXTURE_ID);
  assert.equal(existsSync(dir), false, `临时夹具目录已存在：${dir}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "asg-extension.json"),
    JSON.stringify(FIXTURE_MANIFEST, null, 2),
    "utf8",
  );
  writeFileSync(join(dir, "index.mjs"), FIXTURE_ENTRY, "utf8");
  return () => rmSync(dir, { recursive: true, force: true });
}

function pythonCode(root, work, pythonVersion) {
  return [
    "import csv, hashlib, json, pathlib, platform, sqlite3, ssl, sys",
    "from asg import discover, fetch, publish, resolve, search",
    "",
    `INSTALL_ROOT = pathlib.Path(${JSON.stringify(root)}).resolve()`,
    `WORK_DIR = pathlib.Path(${JSON.stringify(work)}).resolve()`,
    "EXECUTABLE = pathlib.Path(sys.executable).resolve()",
    "assert EXECUTABLE.is_relative_to(INSTALL_ROOT), (EXECUTABLE, INSTALL_ROOT)",
    "parts = EXECUTABLE.relative_to(INSTALL_ROOT).parts",
    "assert any(parts[i:i + 3] == ('runtime', 'python', 'interpreter') for i in range(len(parts) - 2)), EXECUTABLE",
    `assert platform.python_version() == ${JSON.stringify(pythonVersion)}, platform.python_version()`,
    "ssl.create_default_context()",
    "conn = sqlite3.connect(':memory:')",
    "assert conn.execute('select 1').fetchone() == (1,)",
    "conn.close()",
    "assert pathlib.Path.cwd().resolve() == WORK_DIR, pathlib.Path.cwd().resolve()",
    "",
    `found = discover('Python 验收源', tool='search', match='exact')`,
    `matched = [item for item in found if item.get('sourceId') == ${JSON.stringify(FIXTURE_SOURCE_ID)}]`,
    "assert isinstance(found, list) and matched, found",
    `fetch_found = discover(${JSON.stringify(FIXTURE_ID)}, tool='fetch', match='exact')`,
    `assert any(item.get('sourceId') == ${JSON.stringify(FIXTURE_ID)} for item in fetch_found), fetch_found`,
    "",
    `hits = search('CSV 验收', engines=matched, categories=[matched[0]])`,
    "assert isinstance(hits, list) and hits, hits",
    "hit = hits[0]",
    `assert hit['ref'] == ${JSON.stringify(FIXTURE_REF)}, hit`,
    "assert 'fixture:' in hit['text'] and 'default-label' in hit['text'], hit",
    "obj = resolve(hit)",
    "assert isinstance(obj, dict), type(obj)",
    "assert obj['ref'] == hit['ref'], obj",
    "assert obj['type'] == 'e2efixture.item', obj",
    "assert obj.get('version') == 'v1', obj",
    "data = obj['data']",
    "assert data['address'] == 'item=42', data",
    "assert data['label'] == 'default-label', data",
    "assert data['hasSignal'] is True, data",
    "",
    `fetched = fetch(${JSON.stringify(FIXTURE_URL)})`,
    "assert isinstance(fetched, dict) and fetched.get('ok') is True, fetched",
    `assert ${JSON.stringify(FIXTURE_FETCH_TEXT)} in fetched['text'], fetched`,
    "",
    "with open('out.csv', 'w', encoding='utf-8', newline='') as handle:",
    "    writer = csv.writer(handle)",
    "    writer.writerow(['query', 'ref', 'type', 'version', 'label', 'fetch'])",
    "    writer.writerow(['CSV 验收', obj['ref'], obj['type'], obj['version'], data['label'], fetched['text'].strip()])",
    "expected = hashlib.sha256(pathlib.Path('out.csv').read_bytes()).hexdigest()",
    "published = publish('out.csv')",
    "assert isinstance(published, dict) and published.get('ref') == 'file@' + expected, published",
    "file_obj = resolve(published)",
    "assert isinstance(file_obj, dict), type(file_obj)",
    "assert file_obj.get('ref') == published['ref'], file_obj",
    "assert file_obj.get('version') == expected, file_obj",
    "assert file_obj.get('type') == 'file', file_obj",
    "assert file_obj.get('data', {}).get('id') == expected, file_obj",
    "print(json.dumps({'ref': published['ref'], 'version': file_obj['version']}))",
  ].join("\n");
}

function resultText(result) {
  return (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

async function callPython(root, work, code) {
  const client = new Client({ name: "asg-e2e-installed", version: "1.0.0" });
  let protocolError;
  client.onerror = (error) => {
    protocolError = error;
  };
  // 不传 env，沿用 SDK 默认安全环境（不含 ASG_PYTHON 与 CI 密钥）。
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "bin", "asg.mjs"), "python", "--mcp"],
    cwd: work,
  });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "python", arguments: { code } });
    assert.ok(!protocolError, `MCP 协议错误：${protocolError}`);
    assert.ok(!result.isError, `Python 调用失败：${resultText(result)}`);
    const sc = result.structuredContent;
    assert.ok(sc, "缺少 structuredContent");
    assert.equal(sc.exitCode, 0, `退出码非 0：${sc.stderr}`);
    return JSON.parse(sc.stdout.trim());
  } finally {
    await client.close();
  }
}

async function main(argv) {
  assert.equal(argv.length, 2, USAGE);
  assert.ok(argv.every(Boolean), USAGE);
  const root = resolve(argv[0]);
  const work = resolve(argv[1]);
  const { pythonVersion } = assertInstalled(root);
  mkdirSync(work, { recursive: true });
  const cleanup = createFixture(root);
  try {
    const code = pythonCode(root, work, pythonVersion);
    const payload = await callPython(root, work, code);
    const csv = readFileSync(join(work, "out.csv"));
    const digest = createHash("sha256").update(csv).digest("hex");
    assert.equal(payload.ref, `file@${digest}`, "发布引用与 CSV 摘要不一致");
    assert.equal(payload.version, digest, "file 对象版本与 CSV 摘要不一致");
    const text = csv.toString("utf8");
    assert.ok(text.includes("CSV 验收"), "CSV 缺少搜索查询");
    assert.ok(text.includes(FIXTURE_REF), "CSV 缺少对象引用");
    assert.ok(text.includes(FIXTURE_FETCH_TEXT), "CSV 缺少本地插件抓取内容");
    console.log(`[e2e] CPython ${pythonVersion}: discover → search → resolve + fetch → CSV → publish → resolve: ${payload.ref}`);
  } finally {
    cleanup();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`[e2e-installed] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
