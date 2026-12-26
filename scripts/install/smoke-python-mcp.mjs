#!/usr/bin/env node
/** 校验发行包 `asg python --mcp`：唯一 python 工具、exact 发现、CSV 发布与 file@sha256。 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import process from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const CSV = "k,v\n1,2\n";
const CODE = [
  "help(search)",
  'found = discover("pdf", tool="fetch", match="exact")',
  'assert isinstance(found, dict) and found["page"] == 1, found',
  'assert isinstance(found.get("page_size"), int) and found["page_size"] >= 1, found',
  'assert isinstance(found.get("total"), int) and found["total"] >= 1, found',
  'assert isinstance(found.get("total_pages"), int) and found["total_pages"] >= 1, found',
  'assert isinstance(found.get("results"), list) and any(x["sourceId"] == "builtin:web" for x in found["results"]), found',
  `with open("out.csv", "wb") as f: f.write(${JSON.stringify(CSV)}.encode("utf-8"))`,
  'print(publish("out.csv")["ref"])',
].join("\n");

async function main(argv) {
  assert.ok(argv.length === 2 && argv.every(Boolean), "用法: node scripts/install/smoke-python-mcp.mjs <stage> <config-root>");
  const [stage, configRoot] = argv.map((arg) => resolve(arg));
  const client = new Client({ name: "asg-smoke-python-mcp", version: "1.0.0" });
  let protocolError;
  client.onerror = (error) => { protocolError ??= error; };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(stage, "dist", "cli", "asg.js"), "--root", configRoot, "python", "--mcp"],
    cwd: configRoot,
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["python"]);
    const result = await client.callTool({ name: "python", arguments: { code: CODE } });
    assert.ok(!protocolError, `MCP 协议错误：${protocolError}`);
    assert.ok(!result.isError, `python 调用失败：${JSON.stringify(result.content)}`);
    const expected = `file@${createHash("sha256").update(CSV).digest("hex")}`;
    assert.ok(result.structuredContent, "缺少 structuredContent");
    const { exit_code, stdout } = result.structuredContent;
    assert.equal(exit_code, 0, `退出码非 0：${exit_code}`);
    assert.ok(stdout.includes("search"), "help(search) 缺少输出");
    assert.equal(stdout.trim().split(/\r?\n/).at(-1), expected, "发布摘要不符");
  } finally {
    await client.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`[smoke-python-mcp] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
