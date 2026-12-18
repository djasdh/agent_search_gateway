import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extensionsDir, loadExtensions } from "../../src/extensions/loader.js";

const tempDirs: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-extensions-objects-"));
  tempDirs.push(dir);
  return dir;
}

function writeExtension(
  root: string,
  id: string,
  manifest: Record<string, unknown>,
  entryText: string,
): void {
  const dir = path.join(extensionsDir(root), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "asg-extension.json"), JSON.stringify(manifest), "utf8");
  fs.writeFileSync(path.join(dir, "index.mjs"), entryText, "utf8");
}

const OBJECT_MANIFEST = {
  type: "video.comment",
  description: "视频评论集合",
  ref_syntax: "demo-objects@video.comment={video_id}",
  examples: ["demo-objects@video.comment=123"],
  schema: {
    type: "array",
    items: { type: "object", properties: { id: { type: "string" } } },
  },
};

const PROBE_ENTRY = [
  "export async function resolve(address, options, ctx) {",
  "  if (address === 'fixed-version') {",
  "    return { type: 'video.comment', data: { address }, version: 'v1' };",
  "  }",
  "  if (address === 'throw') {",
  "    throw Object.assign(new Error('对象已禁用'), { code: 'OBJECT_DISABLED' });",
  "  }",
  "  if (address === 'wrong-type') return { type: 'other', data: 1 };",
  "  if (address === 'missing-data') return { type: 'video.comment' };",
  "  if (address === 'bad-version') return { type: 'video.comment', data: 1, version: '' };",
  "  if (address === 'fail-return') return { ok: false, error: 'disabled' };",
  "  return {",
  "    type: 'video.comment',",
  "    data: {",
  "      address,",
  "      version: options.version ?? null,",
  "      signalIsAbortSignal: options.signal instanceof AbortSignal,",
  "      ctxKeys: Object.keys(ctx).sort(),",
  "      config: ctx.pluginConfig ?? null,",
  "      configFrozen: ctx.pluginConfig ? Object.isFrozen(ctx.pluginConfig) : null,",
  "      secrets: ctx.pluginSecrets ?? null,",
  "      secretsFrozen: ctx.pluginSecrets ? Object.isFrozen(ctx.pluginSecrets) : null,",
  "      backends: ctx.pluginBackends?.ids ?? null,",
  "      hasHost: ['config', 'secrets', 'logger', 'settings'].some((key) => key in ctx),",
  "    },",
  "    ...(options.version !== undefined ? { version: options.version } : {}),",
  "  };",
  "}",
  "",
].join("\n");

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("加载对象插件", () => {
  it("provides=[] 只导出 resolve 即可加载，并保留声明；上下文只透传私有配置/密钥/后端", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-objects",
      {
        id: "demo-objects",
        name: "Demo Objects",
        version: "1.0.0",
        api_version: 2,
        provides: [],
        entry: "index.mjs",
        backends: [{ id: "demo-api", name: "Demo API" }],
        config_schema: {
          type: "object",
          properties: { marker: { type: "string", default: "default-marker" } },
        },
        objects: [OBJECT_MANIFEST],
      },
      PROBE_ENTRY,
    );

    const backendsDir = path.join(root, "data", "extension-data", "demo-objects");
    fs.mkdirSync(path.join(backendsDir, "backends", "demo-api"), { recursive: true });
    fs.writeFileSync(
      path.join(backendsDir, "backends.json"),
      JSON.stringify({ "demo-api": { installed: true, enabled: true } }),
      "utf8",
    );

    const loaded = await loadExtensions(root, {
      extensionConfig: { "demo-objects": { config: { marker: "own" } } },
      extensionSecrets: { "demo-objects": { cookie: "secret-cookie" } },
    });
    expect(loaded.errors).toEqual([]);
    expect(loaded.fetch).toEqual([]);
    expect(loaded.engines).toEqual([]);
    expect([...loaded.objects.keys()]).toEqual(["demo-objects"]);

    const plugin = loaded.objects.get("demo-objects")!;
    expect(plugin.pluginId).toBe("demo-objects");
    expect(plugin.objects).toEqual([OBJECT_MANIFEST]);

    const signal = new AbortController().signal;
    const resolved = await plugin.resolve("video.comment=123", { version: "v7", signal });
    expect(resolved.ref).toBe("demo-objects@video.comment=123");
    expect(resolved.type).toBe("video.comment");
    expect(resolved.version).toBe("v7");
    expect(resolved.data).toMatchObject({
      address: "video.comment=123",
      version: "v7",
      signalIsAbortSignal: true,
      ctxKeys: ["pluginBackends", "pluginConfig", "pluginSecrets"],
      config: { marker: "own" },
      configFrozen: true,
      secrets: { cookie: "secret-cookie" },
      secretsFrozen: true,
      backends: ["demo-api"],
      hasHost: false,
    });
  });

  it("manifest 声明 objects 但缺少 resolve 导出时记录错误", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "missing-resolve",
      {
        id: "missing-resolve",
        name: "Missing",
        version: "1.0.0",
        api_version: 2,
        provides: [],
        entry: "index.mjs",
        objects: [OBJECT_MANIFEST],
      },
      "export const value = 1;\n",
    );

    const loaded = await loadExtensions(root);
    expect([...loaded.objects.keys()]).toEqual([]);
    expect(loaded.errors).toEqual([
      { id: "missing-resolve", error: expect.stringContaining("resolve") },
    ]);
  });

  it("校验返回 type / data / version，版本请求无法匹配时明确报错", async () => {
    const root = tempRoot();
    writeExtension(
      root,
      "demo-objects",
      {
        id: "demo-objects",
        name: "Demo Objects",
        version: "1.0.0",
        api_version: 2,
        provides: [],
        entry: "index.mjs",
        objects: [OBJECT_MANIFEST],
      },
      PROBE_ENTRY,
    );
    const plugin = (await loadExtensions(root)).objects.get("demo-objects")!;
    const signal = new AbortController().signal;

    await expect(plugin.resolve("wrong-type", { signal })).rejects.toMatchObject({
      code: "OBJECT_INVALID_RESULT",
      message: expect.stringContaining("未声明"),
    });
    await expect(plugin.resolve("missing-data", { signal })).rejects.toMatchObject({
      code: "OBJECT_INVALID_RESULT",
      message: expect.stringContaining("data"),
    });
    await expect(plugin.resolve("bad-version", { signal })).rejects.toMatchObject({
      code: "OBJECT_INVALID_RESULT",
      message: expect.stringContaining("version"),
    });
    await expect(plugin.resolve("fail-return", { signal })).rejects.toMatchObject({
      code: "OBJECT_INVALID_RESULT",
    });
    await expect(plugin.resolve("throw", { signal })).rejects.toMatchObject({
      message: "对象已禁用",
      code: "OBJECT_DISABLED",
    });
    await expect(plugin.resolve("fixed-version", { version: "v2", signal })).rejects.toMatchObject({
      code: "OBJECT_VERSION_MISMATCH",
      message: expect.stringContaining("v2"),
    });
    await expect(plugin.resolve("fixed-version", { version: "v1", signal })).resolves.toMatchObject({
      ref: "demo-objects@fixed-version",
      version: "v1",
    });
  });

  it("支持取消：已取消时不调用插件，挂起读取在取消时及时结束", async () => {
    const root = tempRoot();
    const counterKey = "__asgObjectResolveCalls";
    writeExtension(
      root,
      "demo-objects",
      {
        id: "demo-objects",
        name: "Demo Objects",
        version: "1.0.0",
        api_version: 2,
        provides: [],
        entry: "index.mjs",
        objects: [OBJECT_MANIFEST],
      },
      [
        "export async function resolve(address, options, ctx) {",
        `  globalThis[${JSON.stringify(counterKey)}] = (globalThis[${JSON.stringify(counterKey)}] ?? 0) + 1;`,
        "  if (address === 'hang') return await new Promise(() => {});",
        "  return { type: 'video.comment', data: 'ok' };",
        "}",
        "",
      ].join("\n"),
    );

    const plugin = (await loadExtensions(root)).objects.get("demo-objects")!;
    const calls = () => ((globalThis as Record<string, unknown>)[counterKey] as number | undefined) ?? 0;
    delete (globalThis as Record<string, unknown>)[counterKey];
    try {
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(plugin.resolve("any", { signal: preAborted.signal })).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(calls()).toBe(0);

      const sameTurn = new AbortController();
      const sameTurnPending = plugin.resolve("any", { signal: sameTurn.signal });
      sameTurn.abort();
      await expect(sameTurnPending).rejects.toMatchObject({ name: "AbortError" });
      expect(calls()).toBe(0);

      vi.useFakeTimers();
      const controller = new AbortController();
      const pending = plugin.resolve("hang", { signal: controller.signal });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls()).toBe(1);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      delete (globalThis as Record<string, unknown>)[counterKey];
    }
  });
});
