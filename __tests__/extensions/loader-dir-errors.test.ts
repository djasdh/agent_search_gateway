import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extensionsDir, loadExtensions } from "../../src/extensions/loader.js";

const tempDirs: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asg-loader-dir-errors-"));
  tempDirs.push(root);
  return root;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("loadExtensions 扩展根目录错误", () => {
  it("ENOENT（扩展目录不存在）返回空结果且无错误", async () => {
    const loaded = await loadExtensions(tempRoot());
    expect(loaded).toEqual({
      fetch: [],
      engines: [],
      objects: new Map(),
      errors: [],
    });
  });

  it("ENOTDIR（data/extensions 存在但不是目录）必须拒绝，不能当作无插件", async () => {
    const root = tempRoot();
    const baseDir = extensionsDir(root);
    fs.mkdirSync(path.dirname(baseDir), { recursive: true });
    fs.writeFileSync(baseDir, "not a directory\n", "utf8");

    await expect(loadExtensions(root)).rejects.toThrow();
  });
});
