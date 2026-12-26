import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FetchStore } from "../src/fetch/store.js";
import { publishFile } from "../src/python/publish.js";

const dirs: string[] = [];

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `asg-${label}-`));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function publishError(
  store: FetchStore,
  cwd: string,
  path: string,
  maxBytes = 1024 * 1024,
): Promise<{ code?: string; message: string; name: string }> {
  try {
    await publishFile(store, cwd, path, maxBytes, new AbortController().signal);
  } catch (error) {
    const value = error as { code?: string; message: string; name: string };
    return { code: value.code, message: value.message, name: value.name };
  }
  throw new Error(`发布未失败：${path}`);
}

describe("publishFile", () => {
  it("成功发布为内容寻址 file@sha256，重启与另一个宿主共享目录都可读取", async () => {
    const dir = tempDir("publish-store");
    const cwd = tempDir("publish-cwd");
    const bytes = Buffer.from("hello publish");
    writeFileSync(join(cwd, "note.txt"), bytes);
    const store = new FetchStore(dir, 604800000, 1 << 30);

    const { ref } = await publishFile(
      store,
      cwd,
      "note.txt",
      5 * 1024 * 1024,
      new AbortController().signal,
    );
    const id = createHash("sha256").update(bytes).digest("hex");
    expect(ref).toBe(`file@${id}`);
    expect(store.get(id)).toMatchObject({ id, contentType: "text/plain", size: bytes.length });

    const restarted = new FetchStore(dir, 604800000, 1 << 30);
    expect(restarted.get(id)).toMatchObject({ id, contentType: "text/plain", size: bytes.length });
  });

  it("文件不存在返回 PUBLISH_NOT_FOUND", async () => {
    const dir = tempDir("publish-store");
    const cwd = tempDir("publish-cwd");
    const store = new FetchStore(dir, 604800000, 1 << 30);

    await expect(publishError(store, cwd, "nope.txt")).resolves.toMatchObject({
      code: "PUBLISH_NOT_FOUND",
      message: "发布文件失败",
    });
    await expect(publishError(store, cwd, "missing/child.txt")).resolves.toMatchObject({
      code: "PUBLISH_NOT_FOUND",
    });
  });

  it("工作目录外的相对与绝对路径返回 PUBLISH_OUTSIDE_CWD", async () => {
    const dir = tempDir("publish-store");
    const parent = tempDir("publish-parent");
    const cwd = join(parent, "work");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(parent, "outside.txt"), "outside");
    writeFileSync(join(cwd, "inside.txt"), "inside");
    const store = new FetchStore(dir, 604800000, 1 << 30);

    await expect(publishError(store, cwd, "../outside.txt")).resolves.toMatchObject({
      code: "PUBLISH_OUTSIDE_CWD",
    });
    await expect(publishError(store, cwd, join(parent, "outside.txt"))).resolves.toMatchObject({
      code: "PUBLISH_OUTSIDE_CWD",
    });
    await expect(publishError(store, cwd, "/etc/hostname")).resolves.toMatchObject({
      code: "PUBLISH_OUTSIDE_CWD",
    });
    expect(store.stats()).toEqual({ files: 0, bytes: 0 });
  });

  it("目录、符号链接与特殊路径返回 PUBLISH_NOT_REGULAR_FILE", async () => {
    const dir = tempDir("publish-store");
    const cwd = tempDir("publish-cwd");
    mkdirSync(join(cwd, "folder"));
    writeFileSync(join(cwd, "target.txt"), "target");
    symlinkSync(join(cwd, "target.txt"), join(cwd, "link.txt"));
    const store = new FetchStore(dir, 604800000, 1 << 30);

    await expect(publishError(store, cwd, "folder")).resolves.toMatchObject({
      code: "PUBLISH_NOT_REGULAR_FILE",
    });
    await expect(publishError(store, cwd, "link.txt")).resolves.toMatchObject({
      code: "PUBLISH_NOT_REGULAR_FILE",
    });
    expect(store.stats()).toEqual({ files: 0, bytes: 0 });
  });

  it("超过发布大小上限返回 PUBLISH_TOO_LARGE 且不落盘", async () => {
    const dir = tempDir("publish-store");
    const cwd = tempDir("publish-cwd");
    writeFileSync(join(cwd, "big.txt"), "123456789");
    const store = new FetchStore(dir, 604800000, 1 << 30);

    await expect(publishError(store, cwd, "big.txt", 8)).resolves.toMatchObject({
      code: "PUBLISH_TOO_LARGE",
    });
    expect(store.stats()).toEqual({ files: 0, bytes: 0 });
  });
});
