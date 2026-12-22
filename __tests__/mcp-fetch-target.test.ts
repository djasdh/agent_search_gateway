import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, it, vi } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { loadSettingsFrom } from "../src/settings/load.js";
import { startInMemoryGateway } from "./helpers/mcp-internal-fixture.js";
import { createTempRoot, removeTempRoot } from "./helpers/stateless-gateway.js";

const OBJECT_CHAIN_FIXTURES = fileURLToPath(new URL("./fixtures/object-chain", import.meta.url));

interface ToolText {
  isError: boolean;
  text: string;
}

function bodyText(text: string): string {
  return text.split("\n\n来源：")[0]!.split("\n\n…（内容已截断")[0]!;
}

function contentText(raw: unknown): ToolText {
  const result = raw as { content?: unknown; isError?: boolean };
  const content = Array.isArray(result.content)
    ? result.content as Array<{ type?: string; text?: string }>
    : [];
  return {
    isError: result.isError === true,
    text: content
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text ?? "")
      .join("\n"),
  };
}

async function callFetch(client: Client, args: Record<string, unknown>): Promise<ToolText> {
  return contentText(await client.callTool({ name: "fetch", arguments: args }));
}

function writeTargetGateway(
  root: string,
  extensionEntries: Record<string, unknown> = {},
): ReturnType<typeof loadSettingsFrom> {
  const configPath = join(root, "gateway.yaml");
  writeFileSync(configPath, stringifyYaml({
    gateway: { host: "127.0.0.1", port: 3000 },
    source_state: { persistent: false },
    ad_filter: { enabled: false, level: "off", hosts_file: join(root, "hosts") },
    fetch: {
      download_dir: join(root, "downloads"),
      files_route: false,
      private_ip_exempt_cidrs: ["127.0.0.1/32"],
    },
    browser: { enabled: false },
    embedding: { enabled: false },
    rerank: { enabled: false, engine_boost: {} },
    search: {
      max_results: 20,
      max_results_cap: 50,
      max_concurrent: 4,
      source_max_concurrent: 8,
      request_timeout_ms: 3000,
      sources: {},
    },
    extensions: extensionEntries,
  }));
  return loadSettingsFrom(configPath, join(root, "secrets.yaml"), {});
}

function installFetchPlugin(root: string, logPath: string): void {
  const dir = join(root, "data", "extensions", "target-fetch");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id: "target-fetch",
    name: "Target Fetch Fixture",
    version: "1.0.0",
    api_version: 2,
    provides: ["fetch"],
    entry: "index.mjs",
  }));
  writeFileSync(join(dir, "index.mjs"), `
import { appendFileSync } from "node:fs";
const LOG = ${JSON.stringify(logPath)};
export const fetch = {
  match: (url) => url.hostname === "127.0.0.1",
  async fetch(url) {
    appendFileSync(LOG, url.pathname + url.search + "\\n", "utf8");
    return { ok: true, bytes: Buffer.from("PLUGIN_BODY"), contentType: "text/plain; charset=utf-8" };
  },
};
`);
}

async function startFixtureHttp(): Promise<{
  base: string;
  requests: string[];
  close(): Promise<void>;
}> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(url.pathname + url.search);
    if (url.pathname === "/binary") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from([1, 2, 3, 4]));
      return;
    }
    if (url.pathname === "/long") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("ABCDEFGHIJ");
      return;
    }
    if (url.pathname === "/spa") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<html><head><title>Shell</title></head><body><div id='app'></div>" +
        "<script src='/bundle.js'></script>" +
        "<script>void 0;</script>".repeat(50) +
        "</body></html>",
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(url.pathname === "/web" ? "DIRECT_WEB" : "DIRECT_PAGE");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("MCP fetch target 契约", () => {
  it("工具说明与 schema 使用 target，旧 url 被严格拒绝", async () => {
    const root = createTempRoot("asg-mcp-fetch-target-schema-");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const gateway = await startInMemoryGateway(writeTargetGateway(root));
      try {
        const { tools } = await gateway.client.listTools();
        const fetchTool = tools.find((tool) => tool.name === "fetch");
        expect(fetchTool).toBeDefined();
        expect(fetchTool!.description).toContain('示例：{"target":"https://example.com"}');
        expect(fetchTool!.description).toContain("搜索结果返回的对象引用");
        expect(fetchTool!.description).toContain("web@ 始终使用内置 Web 抓取");
        expect(fetchTool!.description).toContain("HTML 转为 Markdown");
        expect(fetchTool!.description).not.toContain('{"url"');
        const props = (fetchTool!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
        expect(Object.keys(props).sort()).toEqual(["max_chars", "offset", "render", "source", "target"]);

        const oldField = contentText(await gateway.client.callTool({
          name: "fetch",
          arguments: { url: "https://example.com/" },
        }));
        expect(oldField.isError).toBe(true);
        expect(oldField.text).toContain("Input validation error");
        expect(oldField.text).toContain("target");
        expect(oldField.text).toContain("Unrecognized key");
        const mixedField = contentText(await gateway.client.callTool({
          name: "fetch",
          arguments: { target: "https://example.com/", url: "https://example.com/" },
        }));
        expect(mixedField.isError).toBe(true);
        expect(mixedField.text).toContain("Unrecognized key");
      } finally {
        await gateway.close();
      }
    } finally {
      cwd.mockRestore();
      removeTempRoot(root);
    }
  });

  it("畸形引用、协议与参数冲突返回原生 isError 与稳定业务码", async () => {
    const root = createTempRoot("asg-mcp-fetch-target-errors-");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const gateway = await startInMemoryGateway(writeTargetGateway(root));
      try {
        for (const target of ["", "not-a-url", "//example.com/@user"]) {
          const result = await callFetch(gateway.client, { target });
          expect(result.isError, target).toBe(true);
          expect(result.text, target).toMatch(/^\[FETCH_INVALID_URL\]/);
        }
        for (const protocol of ["ftp://example.com/", "file:///etc/passwd"]) {
          const result = await callFetch(gateway.client, { target: protocol });
          expect(result.isError, protocol).toBe(true);
          expect(result.text, protocol).toMatch(/^\[FETCH_INVALID_URL\]/);
          expect(result.text, protocol).toContain("不支持协议");
        }
        for (const ref of ["@", "missing@", "web@", "file@"]) {
          const result = await callFetch(gateway.client, { target: ref });
          expect(result.isError, ref).toBe(true);
          expect(result.text, ref).toMatch(/^\[OBJECT_INVALID_REF\]/);
        }
        const unknown = await callFetch(gateway.client, { target: "missing@item=1" });
        expect(unknown.isError).toBe(true);
        expect(unknown.text).toMatch(/^\[OBJECT_NOT_FOUND\]/);
        const webBadUrl = await callFetch(gateway.client, { target: "web@not-a-url" });
        expect(webBadUrl.isError).toBe(true);
        expect(webBadUrl.text).toMatch(/^\[FETCH_INVALID_URL\]/);
        const webCredential = await callFetch(gateway.client, {
          target: "web@https://user:secret@example.com/private",
        });
        expect(webCredential.isError).toBe(true);
        expect(webCredential.text).toMatch(/^\[FETCH_INVALID_URL\]/);
        expect(webCredential.text).not.toContain("secret");
        const refConflict = await callFetch(gateway.client, { target: "missing@item=1", source: "x" });
        expect(refConflict.isError).toBe(true);
        expect(refConflict.text).toMatch(/^\[FETCH_PARAM_INVALID\]/);
      } finally {
        await gateway.close();
      }
    } finally {
      cwd.mockRestore();
      removeTempRoot(root);
    }
  });

  it("普通 URL 保留自动匹配与 max_chars/render/source，web@ 强制内置且拒绝参数覆盖", async () => {
    const root = createTempRoot("asg-mcp-fetch-target-routing-");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    const http = await startFixtureHttp();
    const logPath = join(root, "plugin-calls.log");
    writeFileSync(logPath, "", "utf8");
    installFetchPlugin(root, logPath);
    try {
      const gateway = await startInMemoryGateway(writeTargetGateway(root));
      try {
        const auto = await callFetch(gateway.client, { target: `${http.base}/page` });
        expect(auto.isError).toBe(false);
        expect(bodyText(auto.text)).toBe("PLUGIN_BODY");

        const withAtUrl = await callFetch(gateway.client, {
          target: `${http.base}/@user?email=a@b`,
          render: "never",
        });
        expect(withAtUrl.isError).toBe(false);
        expect(bodyText(withAtUrl.text)).toBe("PLUGIN_BODY");
        expect(readFileSync(logPath, "utf8")).toContain("/@user?email=a@b");

        const builtin = await callFetch(gateway.client, {
          target: `${http.base}/page`,
          source: "builtin:web",
          max_chars: 6,
        });
        expect(builtin.isError).toBe(false);
        expect(bodyText(builtin.text)).toBe("DIRECT");
        expect(builtin.text).toContain("来源：builtin:web");

        const web = await callFetch(gateway.client, { target: `web@${http.base}/web` });
        expect(web.isError).toBe(false);
        expect(bodyText(web.text)).toBe("DIRECT_WEB");
        expect(web.text).toContain("来源：builtin:web");
        const pluginLog = readFileSync(logPath, "utf8");
        expect(pluginLog).not.toContain("/web");

        const webSliced = await callFetch(gateway.client, {
          target: `web@${http.base}/web`,
          max_chars: 6,
          offset: 0,
        });
        expect(webSliced.isError).toBe(false);
        expect(bodyText(webSliced.text)).toBe("DIRECT");
        expect(webSliced.text).toContain("来源：builtin:web");
        expect(webSliced.text).toContain("下一段 offset=6");

        const longFirst = await callFetch(gateway.client, {
          target: `${http.base}/long`,
          source: "builtin:web",
          max_chars: 4,
          offset: 0,
        });
        expect(longFirst.isError).toBe(false);
        expect(bodyText(longFirst.text)).toBe("ABCD");
        expect(longFirst.text).toContain("来源：builtin:web");
        expect(longFirst.text).toContain("下一段 offset=4");
        const longSecond = await callFetch(gateway.client, {
          target: `${http.base}/long`,
          source: "builtin:web",
          max_chars: 100,
          offset: 4,
        });
        expect(longSecond.isError).toBe(false);
        expect(bodyText(longSecond.text)).toBe("EFGHIJ");
        expect(longSecond.text).toContain("来源：builtin:web");
        expect(longSecond.text).not.toContain("下一段 offset");

        const webLong = await callFetch(gateway.client, {
          target: `web@${http.base}/long`,
          offset: 2,
          max_chars: 5,
        });
        expect(webLong.isError).toBe(false);
        expect(bodyText(webLong.text)).toBe("CDEFG");
        expect(webLong.text).toContain("来源：builtin:web");
        expect(webLong.text).toContain("下一段 offset=7");
        expect(webLong.text.split("CDEFG")).toHaveLength(2);
        expect(webLong.text).not.toContain('"data"');

        const rendered = await callFetch(gateway.client, {
          target: `${http.base}/spa`,
          source: "builtin:web",
          render: "never",
        });
        expect(rendered.isError).toBe(true);
        expect(rendered.text).toMatch(/^\[FETCH_RENDER_FAIL\]/);
        expect(rendered.text).toContain("render=never");

        for (const conflict of [
          { source: "target-fetch" },
          { render: "never" },
        ]) {
          const result = await callFetch(gateway.client, {
            target: `web@${http.base}/web`,
            ...conflict,
          });
          expect(result.isError, JSON.stringify(conflict)).toBe(true);
          expect(result.text, JSON.stringify(conflict)).toMatch(/^\[FETCH_PARAM_INVALID\]/);
          expect(result.text, JSON.stringify(conflict)).toContain(
            Object.keys(conflict)[0]!,
          );
          if ("source" in conflict) {
            expect(result.text).toContain("web@ 始终使用内置 Web 抓取");
          }
        }

        const credential = await callFetch(gateway.client, {
          target: `http://user:secret@127.0.0.1:${new URL(http.base).port}/cred`,
        });
        expect(credential.isError).toBe(true);
        expect(credential.text).toMatch(/^\[FETCH_INVALID_URL\]/);
        expect(credential.text).not.toContain("secret");
        expect(http.requests).not.toContain("/cred");

        const binary = await callFetch(gateway.client, {
          target: `${http.base}/binary`,
          source: "builtin:web",
        });
        expect(binary.isError).toBe(false);
        const fileRef = /file@[0-9a-f]{64}/.exec(binary.text)?.[0];
        expect(fileRef).toBeDefined();
        const file = await callFetch(gateway.client, { target: fileRef! });
        expect(file.isError).toBe(false);
        expect(JSON.parse(bodyText(file.text))).toMatchObject({
          ref: fileRef,
          contentType: "application/octet-stream",
          size: 4,
        });
        expect(file.text).not.toContain("downloads");
        const fileConflict = await callFetch(gateway.client, { target: fileRef!, max_chars: 10 });
        expect(fileConflict.isError).toBe(true);
        expect(fileConflict.text).toMatch(/^\[FETCH_PARAM_INVALID\]/);
        const fileOffsetConflict = await callFetch(gateway.client, { target: fileRef!, offset: 1 });
        expect(fileOffsetConflict.isError).toBe(true);
        expect(fileOffsetConflict.text).toMatch(/^\[FETCH_PARAM_INVALID\]/);
      } finally {
        await gateway.close();
      }
    } finally {
      await http.close();
      cwd.mockRestore();
      removeTempRoot(root);
    }
  });

  it("V2 适配器搜索结果 ref 可直接读取，并紧凑返回正文与关联信息", async () => {
    const root = createTempRoot("asg-mcp-fetch-target-object-");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    const logPath = join(root, "object-chain-calls.jsonl");
    writeFileSync(logPath, "", "utf8");
    for (const id of ["chain-a", "chain-b"]) {
      const target = join(root, "data", "extensions", id);
      mkdirSync(join(root, "data", "extensions"), { recursive: true });
      cpSync(join(OBJECT_CHAIN_FIXTURES, id), target, { recursive: true });
    }
    try {
      const loaded = writeTargetGateway(root, {
        "chain-a": { config: { logPath } },
        "chain-b": { config: { logPath } },
      });
      const gateway = await startInMemoryGateway(loaded);
      try {
        const searched = contentText(await gateway.client.callTool({
          name: "search",
          arguments: { query: "hello", engines: "gateway.search:chain-a", num_results: 1 },
        }));
        expect(searched.isError, searched.text).toBe(false);
        expect(searched.text).toContain("chain-a@item=1");

        const item = await callFetch(gateway.client, { target: "chain-a@item=1" });
        expect(item.isError).toBe(false);
        expect(JSON.parse(item.text)).toEqual({ id: "1", marker: "item-one" });

        const collection = await callFetch(gateway.client, { target: "chain-a@collection" });
        expect(collection.isError).toBe(false);
        const [body, links] = collection.text.split("\n\n关联：\n");
        expect(JSON.parse(body!)).toEqual({
          items: [
            { ref: "chain-a@item=1", text: "Item one", version: "v7" },
            { ref: "chain-a@item=2", text: "Item two" },
          ],
        });
        expect(links).toBe([
          "- next: chain-a@collection-page2（Next page；版本 v1）",
          "- prev: chain-a@collection-page1（Previous page）",
          "- related: chain-b@item=1（Related in B；版本 v9）",
        ].join("\n"));
        expect(collection.text).not.toContain('"data":');
        expect(collection.text).not.toContain('"ok":true');

        for (const conflict of [
          { source: "chain-a" },
          { max_chars: 20 },
          { offset: 1 },
          { render: "auto" },
        ]) {
          const result = await callFetch(gateway.client, {
            target: "chain-a@item=1",
            ...conflict,
          });
          expect(result.isError, JSON.stringify(conflict)).toBe(true);
          expect(result.text, JSON.stringify(conflict)).toMatch(/^\[FETCH_PARAM_INVALID\]/);
        }
      } finally {
        await gateway.close();
      }
    } finally {
      cwd.mockRestore();
      removeTempRoot(root);
    }
  });
});

describe("Python 真实内核 fetch/resolve 契约", () => {
  it("普通 URL 与 web@ 续读、来源、render 及非 web 对象拒绝续读组合", async () => {
    const root = createTempRoot("asg-python-fetch-kernel-");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    const http = await startFixtureHttp();
    vi.stubEnv("ASG_PYTHON", process.env.ASG_PYTHON?.trim() || "python3");
    try {
      const gateway = await startInMemoryGateway(writeTargetGateway(root));
      try {
        const code = [
          "from asg import fetch, resolve",
          `base = ${JSON.stringify(http.base)}`,
          'target = base + "/long"',
          "first = fetch(target, max_chars=4)",
          'assert first["source"] == "builtin:web" and first["url"] == target, first',
          'assert first["text"] == "ABCD" and first["offset"] == 0, first',
          'assert first["next_offset"] == 4 and first["truncated"] is True, first',
          'second = fetch(target, offset=first["next_offset"], max_chars=100)',
          'assert second["text"] == "EFGHIJ" and second["next_offset"] is None, second',
          'assert second["truncated"] is False and second["source"] == "builtin:web", second',
          'web = fetch("web@" + target, offset=1, max_chars=3)',
          'assert web["source"] == "builtin:web" and web["text"] == "BCD", web',
          'assert web["offset"] == 1 and web["next_offset"] == 4 and web["truncated"] is True, web',
          'assert "data" not in web, web',
          'direct = resolve("web@" + target, offset=4, max_chars=2)',
          'assert direct["source"] == "builtin:web" and direct["text"] == "EF", direct',
          'assert direct["offset"] == 4 and direct["next_offset"] == 6, direct',
          'assert "data" not in direct, direct',
          'try:',
          '    fetch(base + "/spa", render="never")',
          'except RuntimeError as exc:',
          '    assert getattr(exc, "code", None) == "FETCH_RENDER_FAIL", (exc, getattr(exc, "code", None))',
          'else:',
          '    raise AssertionError("render=never 未生效")',
          'file_ref = "file@" + "a" * 64',
          'bad = [',
          '    lambda: fetch(file_ref, max_chars=1),',
          '    lambda: fetch(file_ref, offset=1),',
          '    lambda: resolve(file_ref, max_chars=1),',
          '    lambda: resolve(file_ref, offset=1),',
          '    lambda: fetch("web@" + target, source="builtin:web"),',
          '    lambda: fetch("web@" + target, render="never"),',
          ']',
          'for call in bad:',
          '    try:',
          '        call()',
          '    except (ValueError, TypeError):',
          '        pass',
          '    else:',
          '        raise AssertionError("非法组合未拒绝")',
          'print("real_kernel_ok")',
        ].join("\n");
        const raw = await gateway.client.callTool({
          name: "python",
          arguments: { code },
        }) as {
          structuredContent?: { stdout?: unknown; stderr?: unknown; exitCode?: unknown };
          isError?: boolean;
        };
        const structured = raw.structuredContent;
        expect(raw.isError, JSON.stringify(raw)).not.toBe(true);
        expect(structured?.exitCode, String(structured?.stderr)).toBe(0);
        expect(String(structured?.stdout)).toContain("real_kernel_ok");
      } finally {
        await gateway.close();
      }
    } finally {
      await http.close();
      vi.unstubAllEnvs();
      cwd.mockRestore();
      removeTempRoot(root);
    }
  });
});
