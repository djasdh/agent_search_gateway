import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { indexStoreAvailable } from "../src/search/embedding/store.js";
import { startEmbeddingServer } from "./helpers/plugin-index-embedding.js";
import { writeIndexPlugin } from "./helpers/plugin-index-plugin.js";
import type { SeedOutput, VerifyOutput } from "./helpers/plugin-index-process.js";

const execFileAsync = promisify(execFile);
const TSX_CLI = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
const PROCESS_PATH = fileURLToPath(new URL("./helpers/plugin-index-process.ts", import.meta.url));
const roots: string[] = [];
const SEGMENTS = ["第一条", "第二条上半段\r\n第二条下半段", "第三条"];

async function runChild<T>(root: string, phase: string, baseUrl: string): Promise<T> {
  // Node 22 会向 stderr 打印内置 SQLite 的实验提示；execFile 在非零退出时已经拒绝。
  const { stdout } = await execFileAsync(
    process.execPath,
    [TSX_CLI, PROCESS_PATH, root, phase, baseUrl],
    { cwd: root, encoding: "utf8", timeout: 20_000 },
  );
  return JSON.parse(stdout) as T;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!indexStoreAvailable())("插件向量索引真实进程重启（A-10）", () => {
  it("跨进程可查、重启不重嵌已有正文、重复提交不重嵌，插件与账户隔离", async () => {
    const root = mkdtempSync(join(tmpdir(), "asg-plugin-index-restart-"));
    roots.push(root);
    writeIndexPlugin(root, "alpha");
    writeIndexPlugin(root, "beta");
    const embedding = await startEmbeddingServer();
    try {
      const seed = await runChild<SeedOutput>(root, "seed", embedding.baseUrl);
      const seedTexts = embedding.requests.flatMap((request) => request.inputs);
      expect(seedTexts.filter((text) => text === "probe")).toHaveLength(1);
      for (const segment of SEGMENTS) {
        expect(seedTexts.filter((text) => text === segment), `首次写入${segment}应只嵌入一次`).toHaveLength(1);
      }
      expect(existsSync(join(root, "data", "plugin-index.sqlite"))).toBe(true);
      expect(existsSync(join(root, "data", "plugin-cache.sqlite"))).toBe(false);

      const beforeVerify = embedding.requests.length;
      const verify = await runChild<VerifyOutput>(root, "verify", embedding.baseUrl);
      const verifyRequests = embedding.requests.slice(beforeVerify);
      const verifyTexts = verifyRequests.flatMap((request) => request.inputs);
      expect(
        verifyRequests.filter((request) => request.inputs.length === 1 && request.inputs[0] === "probe"),
        "重启应只做一次探针",
      ).toHaveLength(1);
      expect(verifyTexts).toContain("第二条");
      expect(new Set(verifyTexts), "重启后不得重新生成已有正文向量").toEqual(new Set(["probe", "第二条"]));
      expect(verify.pid).not.toBe(seed.pid);
      expect(verify.alphaA).toHaveLength(3);
      expect(verify.alphaA[0]).toMatchObject({
        ref: "alpha@collection=42", version: "v7", range: [1, 2],
        text: "第二条上半段\r\n第二条下半段",
      });
      expect(verify.betaA).toEqual([]);
      expect(verify.alphaB).toEqual([]);
    } finally {
      await embedding.close();
    }
  }, 30_000);
});
