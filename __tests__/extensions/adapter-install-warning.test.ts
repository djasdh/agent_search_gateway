import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli/commands/extensions.js";
import { Reporter } from "../../src/cli/output.js";
import { ensurePersisted } from "../../src/extensions/adapter-install.js";
import { createPythonHost } from "../../src/python/host.js";
import { buildAdapterRepository, writeGatewayConfig, writeRepositoriesConfig } from "../helpers/adapter-e2e.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function cachedRepository() {
  const root = mkdtempSync(join(tmpdir(), "asg-install-warning-"));
  roots.push(root);
  const dir = join(root, "repo");
  const { alpha, beta } = buildAdapterRepository(dir, {
    alpha: "http://127.0.0.1:9001/mcp", beta: "http://127.0.0.1:9002/mcp",
  });
  writeRepositoriesConfig(root, dir, root);
  writeGatewayConfig(root, 3399);
  const warn = vi.fn();
  await ensurePersisted(root, `local:${alpha.id}`, undefined, undefined, warn);
  expect(warn).not.toHaveBeenCalled();
  // 让索引刷新失败，但缓存中的第二个包仍可独立下载。
  rmSync(join(dir, "repository.json"));
  return { root, target: `local:${beta.id}`, id: beta.id };
}

function capture(stream: NodeJS.WriteStream) {
  const chunks: string[] = [];
  vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return () => chunks.join("");
}

function assertWarning(text: string) {
  expect(text.match(/刷新失败/g)).toHaveLength(1);
  expect(text).toContain("仓库 local");
  expect(text).toContain("上一份有效缓存");
  expect(text).not.toMatch(/[\u001b\u0000-\u0008\u000b-\u001f\u007f]/);
}

describe("安装路径仓库刷新回退告警", () => {
  it("CLI 告警只写 stderr，stdout 保持单条 JSON", async () => {
    const { root, target, id } = await cachedRepository();
    const stdout = capture(process.stdout);
    const stderr = capture(process.stderr);
    const reporter = new Reporter({ json: true, jsonl: false });
    const result = await run({ root, reporter, rest: ["install", target] });
    expect(stdout()).toBe("");
    reporter.result({ schema_version: 1, ok: true, command: "extensions install", data: result.data });
    expect(JSON.parse(stdout())).toMatchObject({
      ok: true, data: { id, installed: true, changed: true, loaded: false, availability: "none" },
    });
    expect(stdout()).not.toContain("刷新失败");
    assertWarning(stderr());
  });

  it("Python 宿主输出一次告警并正常返回安装结果", async () => {
    const { root, target, id } = await cachedRepository();
    const stderr = capture(process.stderr);
    const host = createPythonHost({ root, cwd: process.cwd() });
    try {
      const ack = await host.call("install", { target }, new AbortController().signal);
      expect(ack).toMatchObject({ id, installed: true, loaded: true, changed: true, availability: "full" });
      assertWarning(stderr());
    } finally {
      await host.close();
    }
  });
});
