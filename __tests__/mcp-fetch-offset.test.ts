import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, it, vi } from "vitest";
import { closeGatewayRuntime, createServer, fetchContinuationText } from "../src/server.js";
import { createSilentLogger } from "./helpers/logger.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";

const roots: string[] = [];

afterEach(async () => {
  await closeGatewayRuntime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("MCP 文本仅在还有下一段时附 offset 提示，末尾不附加", () => {
  expect(
    fetchContinuationText({ ok: true, text: "正文", next_offset: 650, truncated: true }),
  ).toBe("正文\n\n…（内容已截断，下一段 offset=650）");
  expect(fetchContinuationText({ ok: true, text: "正文", next_offset: null })).toBe("正文");
  expect(fetchContinuationText({ ok: true, text: "正文" })).toBe("正文");
  expect(fetchContinuationText({ ok: false, text: "失败", next_offset: 650 })).toBe("失败");
});

it("MCP fetch schema 暴露 offset 范围并拒绝非法参数，说明页面更新语义", async () => {
  const root = mkdtempSync(join(tmpdir(), "asg-fetch-offset-"));
  roots.push(root);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const settings = makeSettings({
    source_state: { persistent: false },
    ad_filter: { enabled: false, level: "off" },
    browser: { enabled: false },
    fetch: { download_dir: join(root, "downloads") },
  });
  const server = await createServer(settings, makeSecrets(), createSilentLogger());
  const client = new Client({ name: "fetch-offset", version: "1" });
  const [outbound, inbound] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(inbound);
    await client.connect(outbound);
    const { tools } = await client.listTools();
    const fetchTool = tools.find((tool) => tool.name === "fetch")!;
    expect(fetchTool.description).toContain('"offset":650');
    expect(fetchTool.description).toContain("页面更新可能移动位置");
    expect(fetchTool.description).toContain("不保存游标或分页状态");
    const properties = (fetchTool.inputSchema as {
      properties?: Record<string, Record<string, unknown>>;
    }).properties ?? {};
    expect(properties.offset).toMatchObject({
      type: "integer",
      minimum: 0,
      maximum: 9007199254740991,
    });
    expect(String(properties.offset?.description)).toContain("Unicode");
    expect(properties.max_chars).toMatchObject({
      type: "integer",
      maximum: 200000,
    });

    const network = vi.fn(async () => new Response("不应抓取"));
    vi.stubGlobal("fetch", network);
    const invalid = [
      { offset: -1 },
      { offset: 1.5 },
      { offset: "1" },
      { offset: Number.MAX_SAFE_INTEGER + 1 },
      { max_chars: 0 },
      { max_chars: 200001 },
      { max_chars: 1.5 },
      { max_chars: "10" },
    ];
    for (const args of invalid) {
      const result = await client.callTool({
        name: "fetch",
        arguments: { target: "https://example.com/", ...args },
      }) as CallToolResult;
      expect(Boolean(result.isError), JSON.stringify(args)).toBe(true);
    }
    expect(network).not.toHaveBeenCalled();
  } finally {
    await client.close().catch(() => undefined);
  }
});

it("docs/python.md 保留 offset 续读示例与语义说明", () => {
  const docs = readFileSync(fileURLToPath(new URL("../docs/python.md", import.meta.url)), "utf8");
  expect(docs).toContain("offset=first[\"next_offset\"]");
  for (const word of ["max_chars", "next_offset", "Unicode", "fetch_id", "页面", "None"]) {
    expect(docs).toContain(word);
  }
});
