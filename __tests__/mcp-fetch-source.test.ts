import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startInMemoryGateway, writeInternalGatewayConfig } from "./helpers/mcp-internal-fixture.js";
import { createTempRoot, removeTempRoot } from "./helpers/stateless-gateway.js";

function installProvider(root: string, id: string, fails: boolean): void {
  const dir = join(root, "data", "extensions", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id, name: id, api_version: 2, provides: ["fetch"], version: "1.0.0", entry: "index.mjs",
  }));
  writeFileSync(join(dir, "index.mjs"), `
    export const fetch = {
      match: url => url.hostname === 'fixture.example',
      async fetch(url) {
        if (${fails} && url.pathname === '/malformed') return null;
        if (${fails} || url.pathname === '/fail') {
          return {ok: false, errorCode: 'UPSTREAM_BUSY', errorMessage: '排队中'};
        }
        return {ok: true, bytes: Buffer.from('抓取正文'), contentType: 'text/plain'};
      }
    };
  `);
}

it("MCP fetch 优先指定来源，成功仅汇总错误次数，全部失败列出各来源", async () => {
  const root = createTempRoot();
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    installProvider(root, "first", true);
    installProvider(root, "second", false);
    installProvider(root, "third", true);
    const gateway = await startInMemoryGateway(writeInternalGatewayConfig({ root, sources: {} }));
    try {
      const call = (args: Record<string, unknown>) => gateway.client.callTool({
        name: "fetch", arguments: { target: "https://fixture.example/", ...args },
      });
      expect((await call({ source: " " })).isError).toBe(true);
      expect((await call({ source: "second" })).content).toEqual([
        { type: "text", text: "抓取正文\n\n来源：second" },
      ]);
      const recovered = await call({ source: "third", max_chars: 2 });
      expect(recovered.isError).toBe(false);
      const recoveredContent = recovered.content as Array<{ type: string; text?: string }>;
      expect(recoveredContent).toHaveLength(2);
      expect(recoveredContent[0]).toMatchObject({ type: "text" });
      expect(recoveredContent[0]!.text!.startsWith("抓取")).toBe(true);
      expect(recoveredContent[1]).toEqual({
        type: "text",
        text: "抓取回退成功：UPSTREAM_BUSY × 2",
      });
      const malformed = await call({ target: "https://fixture.example/malformed" });
      expect(malformed.isError).toBe(false);
      expect(JSON.stringify(malformed.content)).toContain("FETCH_NETWORK × 1");
      const failed = await call({ target: "https://fixture.example/fail", source: "third" });
      expect(failed.isError).toBe(true);
      expect(JSON.stringify(failed.content)).toMatch(/third.*first.*second/);
      expect(JSON.stringify(failed.content)).toContain("排队中");
    } finally {
      await gateway.close();
    }
  } finally {
    cwd.mockRestore();
    removeTempRoot(root);
  }
});
