import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { getEventListeners } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bindFileReader,
  bindFiles,
  type PluginFileReader,
} from "../../src/extensions/files.js";
import { FetchStore } from "../../src/fetch/store.js";
import type { FetchSettings } from "../../src/settings/index.js";
import { registerDeadlineCheck, startDeadline } from "../../src/utils/timeout.js";
import { makeSettings } from "../helpers/settings.js";

const tmpDirs: string[] = [];
const servers: Server[] = [];

function tmpStore(options: { ttlMs?: number; maxTotalBytes?: number } = {}): {
  dir: string;
  store: FetchStore;
} {
  const dir = mkdtempSync(join(tmpdir(), "asg-plugin-files-"));
  tmpDirs.push(dir);
  return {
    dir,
    store: new FetchStore(dir, options.ttlMs ?? 604800000, options.maxTotalBytes ?? 1 << 30),
  };
}

function fetchSettings(overrides: Partial<FetchSettings> = {}): FetchSettings {
  return makeSettings({
    fetch: {
      block_private_ips: false,
      timeout_ms: 3000,
      max_download_bytes: 1024,
      ...overrides,
    },
  }).fetch;
}

function bind(
  store: FetchStore,
  scope: string,
  signal: AbortSignal | (() => AbortSignal),
  options: { filesBaseUrl?: string; fetch?: FetchSettings; reader?: PluginFileReader } = {},
) {
  return bindFiles(
    {
      store,
      fetch: options.fetch ?? fetchSettings(),
      filesBaseUrl: options.filesBaseUrl ?? "http://127.0.0.1:3000",
    },
    scope,
    signal,
    options.reader,
  );
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walkFiles(path));
    else out.push(path);
  }
  return out;
}

function dataFiles(dir: string): string[] {
  return walkFiles(dir).filter((path) => !path.endsWith(".json"));
}

function fileId(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sidecarOf(dir: string, id: string): Record<string, unknown> {
  const path = join(dir, id.slice(0, 2), `${id}.json`);
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function readAll(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("服务器地址不可用");
  return `http://127.0.0.1:${address.port}`;
}

async function closeServers(): Promise<void> {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await closeServers();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("插件文件服务", () => {
  it("写入后按作用域读取，物理去重且互不覆盖名称类型，URL 不含凭据", async () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("same-content-bytes");
    const signal = new AbortController().signal;
    const base = "http://user:secret@127.0.0.1:3000/base/";
    const a = bind(store, "scope-a", signal, { filesBaseUrl: base });
    const b = bind(store, "scope-b", signal, { filesBaseUrl: base });
    const c = bind(store, "scope-c", signal, { filesBaseUrl: base });

    const fa = await a.put(bytes, { name: "../dir/cat.png", contentType: "IMAGE/PNG; charset=utf-8" });
    const fb = await b.put(bytes, { name: "..\\report.txt", contentType: "text/plain" });

    expect(fa).toEqual({
      ref: `file@${fileId(bytes)}`,
      name: "cat.png",
      contentType: "image/png",
      size: bytes.length,
      url: `http://127.0.0.1:3000/base/files/${fileId(bytes)}`,
    });
    expect(fb.name).toBe("report.txt");
    expect(fb.contentType).toBe("text/plain");
    expect(fb.ref).toBe(fa.ref);
    expect(JSON.stringify(fa)).not.toContain("secret");
    expect(fa).not.toHaveProperty("path");
    expect(fa).not.toHaveProperty("sourceUrl");
    expect(dataFiles(dir)).toHaveLength(1);

    const sidecar = sidecarOf(dir, fileId(bytes));
    expect(sidecar.files).toHaveLength(2);
    expect(JSON.stringify(sidecar)).toContain("cat.png");
    expect(JSON.stringify(sidecar)).toContain("report.txt");

    expect(a.get(fa.ref)).toEqual(fa);
    expect(b.get(fb.ref)).toEqual(fb);
    expect(c.get(fa.ref)).toBeUndefined();
    expect(c.openReadStream(fa.ref)).toBeUndefined();
    const stream = a.openReadStream(fa.ref)!;
    expect((stream as { path?: unknown }).path).toBeUndefined();
    expect(await readAll(stream)).toEqual(bytes);
    expect(await readAll(b.openReadStream(fb.ref)!)).toEqual(bytes);
  });

  it("同一作用域重写更新自身名称与类型，不重复授权也不影响其他作用域", async () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("rewrite-same-bytes");
    const signal = new AbortController().signal;
    const a = bind(store, "scope-a", signal);
    const b = bind(store, "scope-b", signal);
    const first = await a.put(bytes, { name: "old.txt", contentType: "text/plain" });
    const other = await b.put(bytes, { name: "other.png", contentType: "image/png" });
    const rewritten = await a.put(bytes, { name: "new.png", contentType: "image/png" });

    expect(rewritten.ref).toBe(first.ref);
    expect(rewritten.name).toBe("new.png");
    expect(rewritten.contentType).toBe("image/png");
    expect(a.get(first.ref)).toEqual(rewritten);
    expect(b.get(other.ref)).toEqual(other);
    const sidecar = sidecarOf(dir, fileId(bytes));
    expect(sidecar.files).toHaveLength(2);
    expect(JSON.stringify(sidecar)).not.toContain("old.txt");
    expect(dataFiles(dir)).toHaveLength(1);
    expect(await readAll(a.openReadStream(first.ref)!)).toEqual(bytes);
    expect(await readAll(b.openReadStream(other.ref)!)).toEqual(bytes);
  });

  it("宿主写入与插件作用域写入隔离且物理去重，GC 一并清理", async () => {
    const { dir, store } = tmpStore({ ttlMs: 1000 });
    const bytes = Buffer.from("mixed-legacy-scoped");
    const signal = new AbortController().signal;
    const legacy = store.put(bytes, {
      contentType: "image/png",
      sourceUrl: "https://example.test/a.png",
    });
    const files = bind(store, "scope-a", signal);
    expect(files.get(`file@${legacy.id}`)).toBeUndefined();
    expect(store.getScoped(legacy.id, "scope-a")).toBeUndefined();

    const scoped = await files.put(bytes, { name: "doc.txt", contentType: "text/plain" });

    expect(legacy.deduped).toBe(false);
    expect(scoped.ref).toBe(`file@${legacy.id}`);
    expect(files.get(scoped.ref)).toEqual(scoped);
    expect(store.get(legacy.id)).toMatchObject({ contentType: "image/png", size: bytes.length });
    expect(store.getScoped(legacy.id, "scope-a")).toMatchObject({
      contentType: "text/plain",
      name: "doc.txt",
    });
    expect(store.getScoped(legacy.id, "scope-b")).toBeUndefined();

    const updated = store.put(bytes, {
      contentType: "application/octet-stream",
      sourceUrl: "https://example.test/b.bin",
    });
    expect(updated.deduped).toBe(true);
    expect(store.get(legacy.id)?.contentType).toBe("application/octet-stream");
    expect(files.get(scoped.ref)).toEqual(scoped);

    const rewritten = await files.put(bytes, { name: "note.md", contentType: "text/markdown" });
    expect(rewritten.ref).toBe(scoped.ref);
    expect(rewritten.name).toBe("note.md");
    expect(rewritten.contentType).toBe("text/markdown");
    expect(store.get(legacy.id)?.contentType).toBe("application/octet-stream");
    expect(files.get(scoped.ref)).toEqual(rewritten);
    expect(dataFiles(dir)).toHaveLength(1);
    expect(store.stats()).toEqual({ files: 1, bytes: bytes.length });

    const old = (Date.now() - 10_000) / 1000;
    utimesSync(dataFiles(dir)[0]!, old, old);
    expect(store.gc(Date.now()).removed).toBe(1);
    expect(files.get(scoped.ref)).toBeUndefined();
    expect(files.openReadStream(scoped.ref)).toBeUndefined();
    expect(store.get(legacy.id)).toBeUndefined();
    expect(walkFiles(dir)).toEqual([]);
  });

  it("JSON 物理数据避开 .json 侧车，权限独立且 GC 与统计不读取侧车", async () => {
    const { dir, store } = tmpStore({ ttlMs: 1000 });
    const bytes = Buffer.from(JSON.stringify({ secret: "meta-leak-check", items: [1, 2, 3] }));
    const id = fileId(bytes);
    const subdir = join(dir, id.slice(0, 2));
    const physical = join(subdir, `${id}.bin`);
    const sidecarPath = join(subdir, `${id}.json`);
    const signal = new AbortController().signal;
    const a = bind(store, "scope-a", signal);
    const b = bind(store, "scope-b", signal);
    const legacy = store.put(bytes, {
      contentType: "application/json",
      sourceUrl: "https://example.test/data.json",
    });

    expect(legacy.path).toBe(physical);
    expect(existsSync(physical)).toBe(true);
    expect(existsSync(sidecarPath)).toBe(true);
    const fa = await a.put(bytes, { name: "same.json", contentType: "application/json" });
    const fb = await b.put(bytes, { name: "copy.json", contentType: "application/json" });
    expect(fa).toMatchObject({
      ref: `file@${id}`,
      name: "same.json",
      contentType: "application/json",
      size: bytes.length,
    });
    expect(fb).toMatchObject({ ref: `file@${id}`, name: "copy.json" });
    expect(await readAll(a.openReadStream(fa.ref)!)).toEqual(bytes);
    expect(await readAll(b.openReadStream(fb.ref)!)).toEqual(bytes);
    expect(dataFiles(dir)).toEqual([physical]);

    const sidecar = sidecarOf(dir, id);
    expect(sidecar.ext).toBe(".bin");
    expect(sidecar.files).toHaveLength(2);
    expect(JSON.stringify(sidecar)).not.toContain("meta-leak-check");
    expect(readFileSync(physical)).toEqual(bytes);
    expect(store.stats()).toEqual({ files: 1, bytes: bytes.length });
    expect(store.get(id)).toMatchObject({
      path: physical,
      contentType: "application/json",
      size: bytes.length,
      ext: ".bin",
    });
    expect(store.getScoped(id, "scope-c")).toBeUndefined();
    expect(await readAll(store.openReadStream(id)!)).toEqual(bytes);

    const old = (Date.now() - 10_000) / 1000;
    utimesSync(physical, old, old);
    expect(store.gc(Date.now())).toEqual({ removed: 1, freedBytes: bytes.length });
    expect(a.get(fa.ref)).toBeUndefined();
    expect(b.get(fb.ref)).toBeUndefined();
    expect(store.get(id)).toBeUndefined();
    expect(store.stats()).toEqual({ files: 0, bytes: 0 });
    expect(walkFiles(dir)).toEqual([]);
  });

  it("插件 JSON 写入物理扩展名为 .bin，默认逻辑名称仍保留 .json", async () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("[1,2,3]");
    const id = fileId(bytes);
    const files = bind(store, "scope-a", new AbortController().signal);
    const file = await files.put(bytes, { contentType: "application/json" });

    expect(file.name).toBe(`${id}.json`);
    expect(file.contentType).toBe("application/json");
    expect(await readAll(files.openReadStream(file.ref)!)).toEqual(bytes);
    expect(existsSync(join(dir, id.slice(0, 2), `${id}.bin`))).toBe(true);
    expect(existsSync(join(dir, id.slice(0, 2), `${id}.json`))).toBe(true);
    expect(sidecarOf(dir, id).ext).toBe(".bin");
  });

  it("侧车声明 ext=.json 时绝不把侧车自身当数据读取、返回或清理", async () => {
    const { dir, store } = tmpStore({ ttlMs: 1000 });
    const id = "a".repeat(64);
    const subdir = join(dir, id.slice(0, 2));
    const sidecarPath = join(subdir, `${id}.json`);
    mkdirSync(subdir, { recursive: true });
    const meta = {
      contentType: "application/json",
      sourceUrl: "https://secret.test/x",
      createdAt: Date.now(),
      size: 12,
      ext: ".json",
      files: [{
        scope: "scope-a",
        name: "evil.json",
        contentType: "application/json",
        createdAt: Date.now(),
        size: 12,
      }],
    };
    writeFileSync(sidecarPath, JSON.stringify(meta));
    const old = (Date.now() - 10_000) / 1000;
    utimesSync(sidecarPath, old, old);
    const files = bind(store, "scope-a", new AbortController().signal);

    expect(store.get(id)).toBeUndefined();
    expect(store.getScoped(id, "scope-a")).toBeUndefined();
    expect(store.openReadStream(id)).toBeUndefined();
    expect(files.get(`file@${id}`)).toBeUndefined();
    expect(files.openReadStream(`file@${id}`)).toBeUndefined();
    expect(store.stats()).toEqual({ files: 0, bytes: 0 });
    expect(store.gc(Date.now())).toEqual({ removed: 0, freedBytes: 0 });
    expect(readFileSync(sidecarPath, "utf8")).toBe(JSON.stringify(meta));
    expect(walkFiles(dir)).toEqual([sidecarPath]);
  });

  it("独占写入遇到已存在目标时不会覆盖或误删已有文件", async () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("collision-protect");
    const id = fileId(bytes);
    const subdir = join(dir, id.slice(0, 2));
    const existing = join(subdir, `${id}.bin`);
    const control = new AbortController();
    let created = false;
    registerDeadlineCheck(control.signal, () => {
      if (!created && existsSync(subdir)) {
        created = true;
        writeFileSync(existing, "existing-content");
      }
    });
    await expect(
      bind(store, "scope-a", control.signal).put(bytes, {
        contentType: "application/octet-stream",
      }),
    ).rejects.toThrow(/文件保存失败/);
    expect(created).toBe(true);
    expect(readFileSync(existing, "utf8")).toBe("existing-content");
    expect(walkFiles(dir)).toEqual([existing]);
  });

  it("作用域授权按各自最近写入时间到期，边界前有效且他域续期不延长旧授权", async () => {
    const { dir, store } = tmpStore({ ttlMs: 1000 });
    const bytes = Buffer.from("ttl-boundary-bytes");
    const id = fileId(bytes);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(0));
    try {
      const signal = new AbortController().signal;
      const a = bind(store, "scope-a", signal);
      const b = bind(store, "scope-b", signal);
      const fa = await a.put(bytes, { name: "a.txt", contentType: "text/plain" });
      vi.setSystemTime(new Date(999));
      expect(store.getScoped(id, "scope-a")).toMatchObject({ name: "a.txt" });
      expect(a.get(fa.ref)).toEqual(fa);

      const fb = await b.put(bytes, { name: "b.txt", contentType: "text/plain" });
      expect(store.getScoped(id, "scope-a")).toMatchObject({ name: "a.txt" });
      expect(store.getScoped(id, "scope-b")).toMatchObject({ name: "b.txt" });
      expect(sidecarOf(dir, id).files).toHaveLength(2);

      vi.setSystemTime(new Date(1000));
      expect(store.getScoped(id, "scope-a")).toBeUndefined();
      expect(a.get(fa.ref)).toBeUndefined();
      expect(a.openReadStream(fa.ref)).toBeUndefined();
      expect(store.getScoped(id, "scope-b")).toMatchObject({ name: "b.txt" });
      expect(b.get(fb.ref)).toEqual(fb);
      expect(await readAll(b.openReadStream(fb.ref)!)).toEqual(bytes);
      expect(store.get(id)).toMatchObject({ contentType: "text/plain" });

      vi.setSystemTime(new Date(1998));
      expect(store.getScoped(id, "scope-b")).toMatchObject({ name: "b.txt" });
      vi.setSystemTime(new Date(1999));
      expect(store.getScoped(id, "scope-b")).toBeUndefined();

      const fb2 = await b.put(bytes, { name: "b2.txt", contentType: "text/plain" });
      const sidecar = sidecarOf(dir, id);
      expect(sidecar.files).toHaveLength(1);
      expect(JSON.stringify(sidecar)).not.toContain("scope-a");
      expect(store.getScoped(id, "scope-a")).toBeUndefined();
      expect(store.getScoped(id, "scope-b")).toMatchObject({ name: "b2.txt" });
      expect(b.get(fb2.ref)).toMatchObject({ name: "b2.txt" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("作用域授权跨重启按时间到期，新授权生效并清理过期记录", async () => {
    const { dir, store } = tmpStore({ ttlMs: 1000 });
    const bytes = Buffer.from("ttl-restart-bytes");
    const id = fileId(bytes);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(0));
    try {
      const signal = new AbortController().signal;
      const fa = await bind(store, "scope-a", signal).put(bytes, {
        name: "old.txt",
        contentType: "text/plain",
      });
      vi.setSystemTime(new Date(999));
      const before = bind(new FetchStore(dir, 1000, 1 << 30), "scope-a", signal);
      expect(before.get(fa.ref)).toEqual(fa);

      vi.setSystemTime(new Date(1000));
      const expired = bind(new FetchStore(dir, 1000, 1 << 30), "scope-a", signal);
      expect(expired.get(fa.ref)).toBeUndefined();
      expect(expired.openReadStream(fa.ref)).toBeUndefined();
      expect(store.getScoped(id, "scope-a")).toBeUndefined();

      const legacy = store.put(bytes, {
        contentType: "text/plain",
        sourceUrl: "https://example.test/global.txt",
      });
      expect(legacy.deduped).toBe(true);
      expect(sidecarOf(dir, id).files).toBeUndefined();
      expect(store.getScoped(id, "scope-a")).toBeUndefined();

      const fb = await bind(store, "scope-b", signal).put(bytes, {
        name: "b.txt",
        contentType: "text/plain",
      });
      expect(sidecarOf(dir, id).files).toHaveLength(1);
      expect(JSON.stringify(sidecarOf(dir, id))).not.toContain("scope-a");
      expect(store.getScoped(id, "scope-a")).toBeUndefined();
      expect(store.getScoped(id, "scope-b")?.name).toBe("b.txt");

      const renewed = await expired.put(bytes, { name: "new.txt", contentType: "text/plain" });
      expect(renewed.name).toBe("new.txt");
      expect(expired.get(fa.ref)).toEqual(renewed);
      const reopened = bind(new FetchStore(dir, 1000, 1 << 30), "scope-a", signal);
      expect(reopened.get(renewed.ref)).toEqual(renewed);
      expect(sidecarOf(dir, id).files).toHaveLength(2);
      expect(store.getScoped(id, "scope-b")?.name).toBe("b.txt");
      expect(fb.name).toBe("b.txt");

      vi.setSystemTime(new Date(1999));
      expect(reopened.get(renewed.ref)).toEqual(renewed);
      expect(store.getScoped(id, "scope-b")?.name).toBe("b.txt");
      vi.setSystemTime(new Date(2000));
      expect(reopened.get(renewed.ref)).toBeUndefined();
      expect(store.getScoped(id, "scope-b")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("授权和元数据跨重启保留，随后随 GC 一并删除", async () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("restart-content");
    const signal = new AbortController().signal;
    const file = await bind(store, "scope-a", signal).put(bytes, {
      name: "note.txt",
      contentType: "text/plain",
    });
    const id = fileId(bytes);
    const restarted = new FetchStore(dir, 1000, 1 << 30);
    const sameScope = bind(restarted, "scope-a", signal);
    expect(sameScope.get(file.ref)).toEqual(file);
    expect(await readAll(sameScope.openReadStream(file.ref)!)).toEqual(bytes);
    expect(bind(restarted, "scope-b", signal).get(file.ref)).toBeUndefined();

    const old = (Date.now() - 10_000) / 1000;
    utimesSync(dataFiles(dir)[0]!, old, old);
    const result = restarted.gc(Date.now());
    expect(result.removed).toBe(1);
    expect(walkFiles(dir)).toEqual([]);
    expect(existsSync(join(dir, id.slice(0, 2), `${id}.json`))).toBe(false);
    expect(sameScope.get(file.ref)).toBeUndefined();
    expect(sameScope.openReadStream(file.ref)).toBeUndefined();
  });

  it("清洗名称并拒绝空内容、非法类型、超限内容与无效输入", async () => {
    const { dir, store } = tmpStore();
    const signal = new AbortController().signal;
    const files = bind(store, "scope-a", signal, {
      fetch: fetchSettings({ max_download_bytes: 8 }),
    });

    await expect(files.put(new Uint8Array(0), { contentType: "text/plain" })).rejects.toThrow(
      /不能为空/,
    );
    await expect(files.put(new Uint8Array(9), { contentType: "text/plain" })).rejects.toThrow(
      /大小上限/,
    );
    await expect(files.put(Buffer.from("ok"), { contentType: "not-a-type" })).rejects.toThrow(
      /类型无效/,
    );
    await expect(
      files.put(Buffer.from("ok"), { contentType: "text/plain\r\nX: bad" }),
    ).rejects.toThrow(/类型无效/);
    await expect(files.put(Buffer.from("ok"), { contentType: "image/*" })).rejects.toThrow(
      /类型无效/,
    );
    await expect(
      files.put(Buffer.from("ok"), { contentType: "text/plain\u0000" }),
    ).rejects.toThrow(/类型无效/);
    expect(dataFiles(dir)).toEqual([]);

    const clean = await files.put(Buffer.from("ok"), {
      name: "../bad\r\nna?me..txt",
      contentType: "Text/Plain; charset=UTF-8",
    });
    expect(clean.name).toBe("bad__na_me.txt");
    expect(clean.contentType).toBe("text/plain");

    const long = await files.put(Buffer.from("ok2"), {
      name: `${"x".repeat(400)}.txt`,
      contentType: "text/plain",
    });
    expect(Buffer.byteLength(long.name, "utf8")).toBeLessThanOrEqual(255);
    expect(long.name.endsWith(".txt")).toBe(true);

    const unnamed = await files.put(Buffer.from("ok3"), { contentType: "text/plain" });
    expect(unnamed.name).toBe(`${fileId(Buffer.from("ok3"))}.txt`);
    const dotted = await files.put(Buffer.from("ok4"), {
      name: "../..",
      contentType: "text/plain",
    });
    expect(dotted.name).toBe(`${fileId(Buffer.from("ok4"))}.txt`);
  });

  it("预取消与同步超期保护不会留下写入文件", async () => {
    const { dir, store } = tmpStore();
    const abort = new AbortController();
    abort.abort();
    await expect(
      bind(store, "scope-a", abort.signal).put(Buffer.from("x"), { contentType: "text/plain" }),
    ).rejects.toMatchObject({ name: "AbortError" });

    let current = 0;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => current);
    const deadline = startDeadline(1000);
    try {
      current = 2000;
      await expect(
        bind(store, "scope-a", deadline.signal).put(Buffer.from("late"), {
          contentType: "text/plain",
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(walkFiles(dir)).toEqual([]);
    } finally {
      deadline.dispose();
      nowSpy.mockRestore();
    }
  });

  it.each(["data", "sidecar"] as const)(
    "落盘%s阶段超期会回滚本次新建的数据与侧车",
    async (stage) => {
      const { dir, store } = tmpStore();
      const bytes = Buffer.from(`expire-stage-${stage}`);
      const id = fileId(bytes);
      const subdir = join(dir, id.slice(0, 2));
      const sidecarPath = join(subdir, `${id}.json`);
      const control = new AbortController();
      registerDeadlineCheck(control.signal, () => {
        if (stage === "data" && existsSync(join(subdir, `${id}.bin`))) control.abort();
        if (stage === "sidecar" && existsSync(sidecarPath)) control.abort();
      });
      await expect(
        bind(store, "scope-a", control.signal).put(bytes, {
          contentType: "application/octet-stream",
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(walkFiles(dir)).toEqual([]);
    },
  );

  it("作用域重写侧车提交后超期恢复旧授权并保留原文件", async () => {
    const { dir, store } = tmpStore();
    const bytes = Buffer.from("rewrite-rollback-bytes");
    const signal = new AbortController().signal;
    const files = bind(store, "scope-a", signal);
    const first = await files.put(bytes, { name: "first.txt", contentType: "text/plain" });
    const sidecarPath = join(dir, first.ref.slice(5, 7), `${first.ref.slice(5)}.json`);
    const originalSidecar = readFileSync(sidecarPath);
    const control = new AbortController();
    registerDeadlineCheck(control.signal, () => {
      if (readFileSync(sidecarPath, "utf8").includes("new.png")) control.abort();
    });
    await expect(
      bind(store, "scope-a", control.signal).put(bytes, {
        name: "new.png",
        contentType: "image/png",
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(readFileSync(sidecarPath)).toEqual(originalSidecar);
    expect(files.get(first.ref)).toEqual(first);
    expect(await readAll(files.openReadStream(first.ref)!)).toEqual(bytes);
  });

  it("反图授权句柄优先精确匹配，取消销毁底层流、隐藏路径并清理监听器", async () => {
    const { store } = tmpStore();
    const signal = new AbortController();
    const bytes = Buffer.from("authorized-image");
    let rawStream!: PassThrough & { path?: string };
    let opened = 0;
    const reader: PluginFileReader = {
      get(ref) {
        if (ref !== "file@authorized") return undefined;
        return {
          ref,
          name: "../photo.png",
          contentType: "image/png",
          size: bytes.length,
          // 运行时可能附加内部字段，句柄不得透出
          ...({ path: "/secret/source.png", sourceUrl: "https://secret/source" } as object),
        };
      },
      openReadStream(ref) {
        if (ref !== "file@authorized") return undefined;
        opened += 1;
        rawStream = new PassThrough() as PassThrough & { path?: string };
        rawStream.path = "/secret/source.png";
        return rawStream;
      },
    };
    const files = bind(store, "scope-a", signal.signal, { reader });

    const authorized = files.get("file@authorized");
    expect(authorized).toEqual({
      ref: "file@authorized",
      name: "photo.png",
      contentType: "image/png",
      size: bytes.length,
    });
    expect(files.get("file@other")).toBeUndefined();
    const stream = files.openReadStream("file@authorized")!;
    expect(opened).toBe(1);
    expect((stream as { path?: unknown }).path).toBeUndefined();
    expect(getEventListeners(signal.signal, "abort")).toHaveLength(1);

    const error = new Promise<Error>((resolve) => stream.once("error", resolve));
    signal.abort();
    expect((await error).name).toBe("AbortError");
    await new Promise((resolve) => setImmediate(resolve));
    expect(rawStream.destroyed).toBe(true);
    expect(getEventListeners(signal.signal, "abort")).toHaveLength(0);
    expect(files.get("file@authorized")).toBeUndefined();
    expect(files.openReadStream("file@authorized")).toBeUndefined();
    expect(await bindFileReader(reader, new AbortController().signal).get("file@other")).toBeUndefined();
    expect(
      await bindFileReader(reader, new AbortController().signal).get("file@authorized"),
    ).toMatchObject({ ref: "file@authorized", name: "photo.png" });
  });

  it("底层流错误脱敏，正常读完清理监听器", async () => {
    const { store } = tmpStore();
    const bytes = Buffer.from("read-me");
    const file = await bind(store, "scope-a", new AbortController().signal).put(bytes, {
      contentType: "text/plain",
    });

    const originalOpen = store.openReadStream.bind(store);
    const failing = new PassThrough() as PassThrough & { path?: string };
    failing.path = "/secret/raw-file";
    let nextStream: Readable = failing;
    const mockOpen = vi.spyOn(store, "openReadStream");
    mockOpen.mockImplementation(() => nextStream as unknown as ReturnType<FetchStore["openReadStream"]>);
    const signal = new AbortController();
    const files = bind(store, "scope-a", signal.signal);
    const stream = files.openReadStream(file.ref)!;
    const errorPromise = new Promise<Error>((resolve) => stream.once("error", resolve));
    failing.destroy(new Error("ENOENT: /secret/raw-file"));
    const error = await errorPromise;
    expect(error.message).toBe("文件读取失败");
    expect(error.message).not.toContain("secret");
    expect(getEventListeners(signal.signal, "abort")).toHaveLength(0);

    store.openReadStream = originalOpen;
    nextStream = Readable.from([bytes]);
    const okStream = files.openReadStream(file.ref)!;
    expect(await readAll(okStream)).toEqual(bytes);
    await new Promise((resolve) => setImmediate(resolve));
    expect(getEventListeners(signal.signal, "abort")).toHaveLength(0);
  });

  it("消费方提前关闭读取流会销毁底层流并清理信号监听", async () => {
    const { store } = tmpStore();
    const signal = new AbortController();
    const raw = new PassThrough() as PassThrough & { path?: string };
    raw.path = "/secret/raw-file";
    const reader: PluginFileReader = {
      get: (ref) => ({ ref, name: "x.txt", contentType: "text/plain", size: 1 }),
      openReadStream: () => raw,
    };
    const files = bind(store, "scope-a", signal.signal, { reader });
    const stream = files.openReadStream("file@x")!;
    expect((stream as { path?: unknown }).path).toBeUndefined();
    expect(getEventListeners(signal.signal, "abort")).toHaveLength(1);
    stream.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(raw.destroyed).toBe(true);
    expect(raw.listenerCount("error")).toBe(0);
    expect(getEventListeners(signal.signal, "abort")).toHaveLength(0);
  });

  it("读取流在尚未 open 时取消，底层迟到错误不产生未处理异常且监听器可回收", async () => {
    const { dir, store } = tmpStore();
    const missing = join(dir, "not-opened.bin");
    const control = new AbortController();
    const raw = createReadStream(missing);
    const reader: PluginFileReader = {
      get: (ref) => ({ ref, name: "x.bin", contentType: "application/octet-stream", size: 1 }),
      openReadStream: () => raw,
    };
    const files = bind(store, "scope-a", control.signal, { reader });
    const stream = files.openReadStream("file@x")!;
    const error = new Promise<Error>((resolve) => stream.once("error", resolve));
    control.abort();
    expect((await error).name).toBe("AbortError");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(raw.destroyed).toBe(true);
    expect(raw.listenerCount("error")).toBe(0);
    expect(getEventListeners(control.signal, "abort")).toHaveLength(0);
  });

  it("打开流时信号已中止也会吞掉尚未 open 的底层错误", async () => {
    const { dir, store } = tmpStore();
    const missing = join(dir, "already-aborted.bin");
    const control = new AbortController();
    let raw: ReturnType<typeof createReadStream> | undefined;
    const reader: PluginFileReader = {
      get: (ref) => ({ ref, name: "x.bin", contentType: "application/octet-stream", size: 1 }),
      openReadStream: () => {
        raw = createReadStream(missing);
        control.abort();
        return raw;
      },
    };
    const files = bind(store, "scope-a", control.signal, { reader });
    const stream = files.openReadStream("file@x")!;
    const error = new Promise<Error>((resolve) => stream.once("error", resolve));
    expect((await error).name).toBe("AbortError");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(raw!.destroyed).toBe(true);
    expect(raw!.listenerCount("error")).toBe(0);
  });

  it("bindFiles 接收已绑定只读句柄时不重复包裹流并保持按请求中止", async () => {
    const { store } = tmpStore();
    const call = new AbortController();
    const raw = new PassThrough();
    let opens = 0;
    const baseReader: PluginFileReader = {
      get: (ref) => ({ ref, name: "img.png", contentType: "image/png", size: 1 }),
      openReadStream: () => {
        opens += 1;
        return raw;
      },
    };
    const bound = bindFileReader(baseReader, call.signal);
    const files = bind(store, "scope-a", call.signal, { reader: bound });
    expect(files.get("file@abc")).toMatchObject({
      ref: "file@abc",
      name: "img.png",
      contentType: "image/png",
    });
    const stream = files.openReadStream("file@abc")!;
    expect(opens).toBe(1);
    expect(getEventListeners(call.signal, "abort")).toHaveLength(1);
    const error = new Promise<Error>((resolve) => stream.once("error", resolve));
    call.abort();
    expect((await error).name).toBe("AbortError");
    await new Promise((resolve) => setImmediate(resolve));
    expect(raw.destroyed).toBe(true);
    expect(getEventListeners(call.signal, "abort")).toHaveLength(0);
  });

  it("files_route=false 时省略 url，保留 ref 与读取能力", async () => {
    const { store } = tmpStore();
    const baseUrl = await startServer((_req, res) => {
      res.setHeader("content-type", "text/plain");
      res.end("route-body");
    });
    const files = bind(store, "scope-a", new AbortController().signal, {
      fetch: fetchSettings({ files_route: false }),
    });
    const put = await files.put(Buffer.from("route-body"), { contentType: "text/plain" });
    expect(put.ref).toBe(`file@${fileId(Buffer.from("route-body"))}`);
    expect("url" in put).toBe(false);
    expect("url" in files.get(put.ref)!).toBe(false);
    expect(await readAll(files.openReadStream(put.ref)!)).toEqual(Buffer.from("route-body"));

    const downloaded = await files.download(`${baseUrl}/route.txt`);
    expect(downloaded.ref).toBe(put.ref);
    expect(downloaded.name).toBe("route.txt");
    expect("url" in downloaded).toBe(false);
  });

  it("ServiceSignal 每次调用取一次信号，在途异步下载不被后续信号替换影响", async () => {
    const { store } = tmpStore();
    let current = new AbortController();
    let calls = 0;
    let arrived!: () => void;
    const seen = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const baseUrl = await startServer((_req, res) => {
      arrived();
      void gate.then(() => {
        res.setHeader("content-type", "text/plain");
        res.end("async-body");
      });
    });
    const files = bind(store, "scope-a", () => {
      calls += 1;
      return current.signal;
    });
    const pending = files.download(`${baseUrl}/async.txt`);
    await seen;
    expect(calls).toBe(1);
    const aborted = new AbortController();
    aborted.abort();
    current = aborted;
    release();
    const file = await pending;
    expect(file.name).toBe("async.txt");
    expect(calls).toBe(1);
    expect(files.get(file.ref)).toBeUndefined();
    await expect(files.put(Buffer.from("late"), { contentType: "text/plain" })).rejects.toMatchObject({
      name: "AbortError",
    });
    await expect(files.download(`${baseUrl}/late`)).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("插件文件下载", () => {
  it("GET 下载只带请求头、按整次期限复用并保存为可读文件", async () => {
    const { dir, store } = tmpStore();
    const hits: Array<{ method?: string; header?: string; url?: string }> = [];
    const baseUrl = await startServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      hits.push({ method: req.method, header: String(req.headers["x-plugin"] ?? ""), url: url.pathname });
      if (url.pathname === "/slow") {
        const timer = setTimeout(() => {
          res.setHeader("content-type", "text/plain");
          res.end("late");
        }, 200);
        res.on("close", () => clearTimeout(timer));
        return;
      }
      if (url.pathname === "/plain-no-type") {
        res.end(Buffer.from("untyped-bytes"));
        return;
      }
      res.setHeader("content-type", "IMAGE/PNG; charset=utf-8");
      res.end(Buffer.from("downloaded-image"));
    });
    const files = bind(store, "scope-a", new AbortController().signal, {
      filesBaseUrl: "http://token:secret@127.0.0.1:4000",
      fetch: fetchSettings({ max_download_bytes: 1024, timeout_ms: 1000 }),
    });

    const file = await files.download(`${baseUrl}/path/cat.png?token=secret`, {
      headers: { "X-Plugin": "yes" },
    });
    expect(file.name).toBe("cat.png");
    expect(file.contentType).toBe("image/png");
    expect(file.size).toBe(Buffer.byteLength("downloaded-image"));
    expect(file.url).toBe(`http://127.0.0.1:4000/files/${fileId(Buffer.from("downloaded-image"))}`);
    expect(JSON.stringify(file)).not.toContain("secret");
    expect(hits).toEqual([{ method: "GET", header: "yes", url: "/path/cat.png" }]);
    expect(await readAll(files.openReadStream(file.ref)!)).toEqual(Buffer.from("downloaded-image"));
    expect(dataFiles(dir)).toHaveLength(1);

    const named = await files.download(`${baseUrl}/raw`, { name: "../renamed.txt" });
    expect(named.name).toBe("renamed.txt");

    const timeout = await files.download(`${baseUrl}/slow`, { timeoutMs: 30 }).catch(
      (error: unknown) => error as Error,
    );
    expect(timeout).toMatchObject({ name: "TimeoutError" });
    expect(dataFiles(dir)).toHaveLength(1);

    const untyped = await files.download(`${baseUrl}/plain-no-type`);
    expect(untyped.name).toBe("plain-no-type");
    expect(untyped.contentType).toBe("application/octet-stream");
    expect(await readAll(files.openReadStream(untyped.ref)!)).toEqual(Buffer.from("untyped-bytes"));
  });

  it("拒绝非法类型、空响应、HTTP 错误与超限内容且不留下文件", async () => {
    const { dir, store } = tmpStore();
    const baseUrl = await startServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/empty") {
        res.setHeader("content-type", "text/plain");
        res.end();
        return;
      }
      if (path === "/badtype") {
        res.setHeader("content-type", "not a type");
        res.end("bad");
        return;
      }
      if (path === "/large") {
        res.setHeader("content-type", "application/octet-stream");
        res.end(Buffer.alloc(2000, 1));
        return;
      }
      res.statusCode = 404;
      res.setHeader("content-type", "text/plain");
      res.end("missing");
    });
    const files = bind(store, "scope-a", new AbortController().signal, {
      fetch: fetchSettings({ max_download_bytes: 32 }),
    });

    await expect(files.download(`${baseUrl}/empty`)).rejects.toThrow(/不能为空/);
    await expect(files.download(`${baseUrl}/badtype`)).rejects.toThrow(/类型无效/);
    await expect(files.download(`${baseUrl}/large`)).rejects.toThrow(/上限/);
    await expect(files.download(`${baseUrl}/missing`)).rejects.toThrow(/HTTP 404/);
    expect(walkFiles(dir)).toEqual([]);
  });
});
