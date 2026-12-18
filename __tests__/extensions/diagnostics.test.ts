import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "../../src/logger.js";
import { extensionsDir, loadExtensions } from "../../src/extensions/loader.js";
import type { EngineProviderContext, SourceSearchOptions } from "../../src/engines/provider.js";
import type { FetchProviderContext } from "../../src/fetch/plugins/types.js";
import type { ExtensionServices } from "../../src/extensions/services.js";
import type { FetchStore } from "../../src/fetch/store.js";
import { ObjectResolveError, type ObjectPluginContext, type ObjectPluginResult } from "../../src/extensions/objects.js";
import { redactFetchFailure, redactPluginError } from "../../src/extensions/diagnostics.js";
import { buildSourceCatalog } from "../../src/engines/source-catalog.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../../src/engines/registry.js";
import { defaultSettings } from "../../src/settings/index.js";
import { redactString } from "../../src/utils/redact.js";

const tempDirs: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-diagnostics-"));
  tempDirs.push(dir);
  return dir;
}

function writeManifest(root: string, id: string, overrides: Record<string, unknown> = {}): void {
  const dir = path.join(extensionsDir(root), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "asg-extension.json"),
    JSON.stringify({
      id,
      name: id,
      version: "1.0.0",
      api_version: 2,
      entry: "index.mjs",
      provides: [],
      ...overrides,
    }),
    "utf8",
  );
}

function fakeFilesServices(): ExtensionServices {
  const store = {
    getScoped: () => undefined,
    openReadStream: () => undefined,
  } as unknown as FetchStore;
  return {
    close: () => {},
    files: { store, fetch: defaultSettings().fetch, filesBaseUrl: "http://files.local" },
  };
}

function secretOf(ctx: { pluginSecrets?: Record<string, string> }): string {
  return ctx.pluginSecrets?.secret ?? "";
}

function markerOf(ctx: { pluginConfig?: Readonly<Record<string, unknown>> }): unknown {
  return ctx.pluginConfig?.marker;
}

function fileProbe(ctx: EngineProviderContext, tempRef: string) {
  return {
    hasFiles: Boolean(ctx.files),
    hasPut: typeof ctx.files?.put === "function",
    temp: ctx.files?.get(tempRef) ?? null,
    other: ctx.files?.get(`file@${"b".repeat(64)}`) ?? null,
  };
}

function captureThrow(call: () => unknown): unknown {
  try {
    call();
    return undefined;
  } catch (error) {
    return error;
  }
}

function metadataError(secret: string, label: string): Error {
  return Object.freeze(Object.assign(new Error(`meta ${label} ${secret} keep`), {
    name: `Meta_${secret}`,
    code: `META_${secret}`,
    status: 503,
  }));
}

function expectSanitizedMetadataError(error: unknown, secret: string): void {
  expect(error).toMatchObject({
    name: "Meta_[REDACTED]",
    code: "META_[REDACTED]",
    status: 503,
    message: expect.stringContaining("keep"),
  });
  expect(String(error)).not.toContain(secret);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("插件失败诊断脱敏", () => {
  it("三入口失败只脱敏本插件私有密钥，保留错误分类、status、自定义 code 与消息", async () => {
    const root = tempRoot();
    const id = "diag-plugin";
    const secret = "ext-private-secret-value";
    const module = {
      engine: {
        id: "gateway.search:diag",
        group: "gateway.search",
        name: "diag",
        kind: "gateway",
        capabilities: () => [{ category: "diag", own: true, requiresQuery: true }],
        available: () => true,
        runtime: {
          kind: "search",
          search: async (
            query: string,
            _options: SourceSearchOptions,
            ctx: EngineProviderContext,
          ) => {
            if (query === "throw") {
              throw Object.assign(new Error(`search throw ${secretOf(ctx)} keep thrown`), {
                name: "PluginError",
                code: "PLUGIN_THROW",
              });
            }
            return {
              ok: false,
              latencyMs: 7,
              billing: {
                upstreamCalls: 1,
                usage: [{ unit: "requests", amount: 1 }],
                cost: { currency: "USD", amount: 0.002, estimated: true },
              },
              error: {
                kind: "auth",
                message: `search failed ${secretOf(ctx)} keep search Bearer raw.token`,
                status: 401,
                upstreamCode: `UP_${secretOf(ctx)}`,
                retryable: false,
              },
            };
          },
        },
      },
      fetch: {
        match: () => true,
        fetch: async (url: URL, ctx: FetchProviderContext) => {
          if (url.pathname === "/throw") {
            throw Object.assign(new Error(`fetch throw ${secretOf(ctx)} keep fetch`), {
              code: "FETCH_THROW_CODE",
            });
          }
          return {
            ok: false,
            status: 403,
            errorCode: "CUSTOM_SAFE",
            errorMessage: `fetch failed ${secretOf(ctx)} keep fetch`,
            finalUrl: "https://example.com/kept",
            contentType: "text/plain",
          };
        },
      },
      resolve: async (
        address: string,
        _options: { version?: string; signal: AbortSignal },
        ctx: ObjectPluginContext,
      ): Promise<ObjectPluginResult> => {
        if (address === "throw") {
          throw new ObjectResolveError(
            "OBJECT_DENIED",
            `resolve failed ${secretOf(ctx)} keep resolve`,
          );
        }
        if (address === "throw-record") {
          throw { code: `CODE_${secretOf(ctx)}`, message: "record failure" };
        }
        if (address === "invalid-type") {
          return { type: String(secretOf(ctx) || "missing"), data: 1 };
        }
        return {
          type: "item",
          data: { marker: markerOf(ctx), secretValue: secretOf(ctx) },
          version: "v1",
        };
      },
    };
    writeManifest(root, id, {
      provides: ["search", "fetch"],
      objects: [{ type: "item", schema: { type: "object" } }],
    });
    const loaded = await loadExtensions(root, {
      extensionConfig: { [id]: { config: { marker: "configured" } } },
      extensionSecrets: { [id]: { secret } },
      importModule: async () => module,
    });
    expect(loaded.errors).toEqual([]);

    const runtime = loaded.engines[0]!.runtime!;
    const host = { config: {}, secrets: {} };
    const search = await runtime.search(
      "search",
      { categories: ["diag"], signal: new AbortController().signal },
      host,
    );
    if (search.ok) throw new Error("expected search failure");
    expect(search).toMatchObject({
      latencyMs: 7,
      billing: {
        upstreamCalls: 1,
        usage: [{ unit: "requests", amount: 1 }],
        cost: { currency: "USD", amount: 0.002, estimated: true },
      },
      error: { kind: "auth", status: 401, retryable: false },
    });
    expect(search.error.message).toContain("keep search");
    expect(search.error.message).toContain("[REDACTED]");
    expect(search.error.message).not.toContain(secret);
    expect(search.error.message).not.toContain("raw.token");
    expect(search.error.upstreamCode).toBe("UP_[REDACTED]");
    await expect(
      runtime.search("throw", { categories: ["diag"], signal: new AbortController().signal }, host),
    ).rejects.toMatchObject({
      name: "PluginError",
      code: "PLUGIN_THROW",
      message: expect.stringContaining("keep thrown"),
    });
    await expect(
      runtime.search("throw", { categories: ["diag"], signal: new AbortController().signal }, host),
    ).rejects.toMatchObject({ message: expect.not.stringContaining(secret) });

    const fetched = await loaded.fetch[0]!.fetch(new URL("https://example.com/x"), {} as never);
    expect(fetched).toMatchObject({
      ok: false,
      status: 403,
      errorCode: "CUSTOM_SAFE",
      finalUrl: "https://example.com/kept",
      contentType: "text/plain",
    });
    expect(fetched.errorMessage).toContain("keep fetch");
    expect(fetched.errorMessage).toContain("[REDACTED]");
    expect(fetched.errorMessage).not.toContain(secret);
    const thrownFetch = await loaded.fetch[0]!
      .fetch(new URL("https://example.com/throw"), {} as never)
      .then(undefined, (error: unknown) => error);
    expect(thrownFetch).toMatchObject({ code: "FETCH_THROW_CODE", message: expect.stringContaining("keep fetch") });
    expect(String(thrownFetch)).not.toContain(secret);

    const objects = loaded.objects.get(id)!;
    await expect(objects.resolve("throw")).rejects.toBeInstanceOf(ObjectResolveError);
    await expect(objects.resolve("throw")).rejects.toMatchObject({
      code: "OBJECT_DENIED",
      message: expect.stringContaining("keep resolve"),
    });
    await expect(objects.resolve("throw")).rejects.toMatchObject({
      message: expect.not.stringContaining(secret),
    });
    await expect(objects.resolve("invalid-type")).rejects.toMatchObject({
      code: "OBJECT_INVALID_RESULT",
      message: expect.not.stringContaining(secret),
    });
    const thrownRecord = await objects.resolve("throw-record").then(undefined, (error: unknown) => error);
    expect(thrownRecord).toMatchObject({ code: "CODE_[REDACTED]" });
    const resolved = await objects.resolve("ok", { version: "v1" });
    expect(resolved).toMatchObject({
      ref: `${id}@ok`,
      type: "item",
      version: "v1",
      data: { marker: "configured", secretValue: secret },
    });
  });

  it("成功搜索结果、取件数据与对象 ref/version 保持原样不清洗", async () => {
    const root = tempRoot();
    const id = "ok-plugin";
    const secret = "success-business-secret";
    const module = {
      engine: {
        id: "gateway.search:ok",
        group: "gateway.search",
        name: "ok",
        kind: "gateway",
        capabilities: () => [{ category: "ok", own: true, requiresQuery: true }],
        available: () => true,
        runtime: {
          kind: "search",
          search: async () => ({
            ok: true,
            latencyMs: 1,
            results: [{ ref: "web@https://example.com/a", text: `result ${secret}` }],
            display: { corrections: [`correction ${secret}`] },
          }),
        },
      },
      fetch: {
        match: () => true,
        fetch: async (_url: URL, ctx: FetchProviderContext) => ({
          ok: true,
          status: 200,
          contentType: "text/plain",
          finalUrl: `https://example.com/${secretOf(ctx)}`,
          bytes: Buffer.from(`body ${secretOf(ctx)}`, "utf8"),
        }),
      },
      resolve: async (
        _address: string,
        _options: { version?: string; signal: AbortSignal },
        ctx: ObjectPluginContext,
      ): Promise<ObjectPluginResult> => ({
        type: "item",
        data: { secretValue: secretOf(ctx) },
        version: "v1",
      }),
    };
    writeManifest(root, id, {
      provides: ["search", "fetch"],
      objects: [{ type: "item", schema: { type: "object" } }],
    });
    const loaded = await loadExtensions(root, {
      extensionSecrets: { [id]: { secret } },
      importModule: async () => module,
    });
    const search = await loaded.engines[0]!.runtime!.search(
      "q",
      { categories: ["ok"], signal: new AbortController().signal },
      { config: {}, secrets: {} },
    );
    expect(search).toMatchObject({
      ok: true,
      results: [{ ref: "web@https://example.com/a", text: `result ${secret}` }],
      display: { corrections: [`correction ${secret}`] },
    });
    const fetched = await loaded.fetch[0]!.fetch(new URL("https://example.com/x"), {} as never);
    expect(fetched.ok).toBe(true);
    expect(fetched.finalUrl).toBe(`https://example.com/${secret}`);
    expect(fetched.bytes?.toString("utf8")).toBe(`body ${secret}`);
    const resolved = await loaded.objects.get(id)!.resolve("ok", { version: "v1" });
    expect(resolved).toEqual({
      ref: `${id}@ok`,
      type: "item",
      data: { secretValue: secret },
      version: "v1",
    });
  });

  it("冻结 ObjectResolveError 不原地改写，保留原型、安全字段并脱敏", async () => {
    const root = tempRoot();
    const id = "frozen-resolve";
    const secret = "frozen-secret-value";
    let originalError: ObjectResolveError | undefined;
    const module = {
      engine: {
        id: "gateway.search:frozen",
        group: "gateway.search",
        name: "frozen",
        kind: "gateway",
        capabilities: () => [{ category: "frozen", own: true, requiresQuery: true }],
        available: () => true,
        runtime: {
          kind: "search",
          search: async () => ({ ok: true, results: [], latencyMs: 0 }),
        },
      },
      resolve: async (
        _address: string,
        _options: { version?: string; signal: AbortSignal },
        ctx: ObjectPluginContext,
      ): Promise<ObjectPluginResult> => {
        const value = secretOf(ctx);
        const error = Object.freeze(Object.assign(
          new ObjectResolveError(`OBJECT_${value}`, `resolve ${value} keep`),
          { status: 451, upstreamCode: `UP_${value}` },
        ));
        originalError = error;
        throw error;
      },
    };
    writeManifest(root, id, { provides: ["search"], objects: [{ type: "item", schema: { type: "object" } }] });
    const loaded = await loadExtensions(root, {
      extensionSecrets: { [id]: { secret } },
      importModule: async () => module,
    });
    expect(loaded.errors).toEqual([]);
    const rejected = await loaded.objects.get(id)!.resolve("frozen").then(undefined, (error: unknown) => error);
    expect(rejected).toBeInstanceOf(ObjectResolveError);
    expect(rejected).toMatchObject({
      name: "ObjectResolveError",
      code: "OBJECT_[REDACTED]",
      upstreamCode: "UP_[REDACTED]",
      status: 451,
      message: expect.stringContaining("keep"),
    });
    expect(String(rejected)).not.toContain(secret);
    expect(originalError).toBeDefined();
    expect(originalError).not.toBe(rejected);
    expect(originalError!.message).toContain(secret);
    expect(originalError!.code).toContain(secret);
    expect(Object.isFrozen(originalError!)).toBe(true);
  });

  it("fetch 失败 errorCode/finalUrl 与异常 name/code 同样脱敏，保留安全字段", async () => {
    const root = tempRoot();
    const id = "fetch-redact";
    const secret = "fetch-secret-value";
    const module = {
      engine: {
        id: "gateway.search:fetch-redact",
        group: "gateway.search",
        name: "fetch-redact",
        kind: "gateway",
        capabilities: () => [{ category: "fetch-redact", own: true, requiresQuery: true }],
        available: () => true,
        runtime: {
          kind: "search",
          search: async () => ({ ok: true, results: [], latencyMs: 0 }),
        },
      },
      fetch: {
        match: () => true,
        fetch: async (url: URL, ctx: FetchProviderContext) => {
          if (url.pathname === "/throw") {
            throw Object.freeze(Object.assign(new Error(`throw ${secretOf(ctx)} keep`), {
              name: `Err_${secretOf(ctx)}`,
              code: `CODE_${secretOf(ctx)}`,
              upstreamCode: `UP_${secretOf(ctx)}`,
              status: 418,
            }));
          }
          return {
            ok: false,
            status: 403,
            contentType: "text/plain",
            errorCode: `CUSTOM_${secretOf(ctx)}`,
            errorMessage: `failed ${secretOf(ctx)} keep`,
            finalUrl: `https://example.com/${secretOf(ctx)}?q=1`,
          };
        },
      },
    };
    writeManifest(root, id, { provides: ["search", "fetch"] });
    const loaded = await loadExtensions(root, {
      extensionSecrets: { [id]: { secret } },
      importModule: async () => module,
    });
    expect(loaded.errors).toEqual([]);
    const failed = await loaded.fetch[0]!.fetch(new URL("https://example.com/fail"), {} as never);
    expect(failed).toMatchObject({
      ok: false,
      status: 403,
      contentType: "text/plain",
      errorCode: "CUSTOM_[REDACTED]",
      finalUrl: "https://example.com/[REDACTED]?q=1",
      errorMessage: expect.stringContaining("keep"),
    });
    expect(String(failed.errorMessage)).not.toContain(secret);
    const thrown = await loaded.fetch[0]!
      .fetch(new URL("https://example.com/throw"), {} as never)
      .then(undefined, (error: unknown) => error);
    expect(thrown).toMatchObject({
      name: "Err_[REDACTED]",
      code: "CODE_[REDACTED]",
      upstreamCode: "UP_[REDACTED]",
      status: 418,
      message: expect.stringContaining("keep"),
    });
    expect(String(thrown)).not.toContain(secret);
  });

  it("元数据钩子抛错脱敏后再进入目录诊断，保留 this 与原错误字段", async () => {
    const root = tempRoot();
    const id = "meta-plugin";
    const secret = "meta-secret-value";
    const module = {
      engine: {
        id: "gateway.search:meta",
        group: "gateway.search",
        name: "meta",
        kind: "gateway",
        marker: "engine-this",
        capabilities(ctx: EngineProviderContext) {
          if ((this as { marker?: string }).marker !== "engine-this") return [];
          throw metadataError(secretOf(ctx), "capabilities");
        },
        enabled(ctx: EngineProviderContext) {
          if ((this as { marker?: string }).marker !== "engine-this") return false;
          throw metadataError(secretOf(ctx), "enabled");
        },
        available(ctx: EngineProviderContext) {
          if ((this as { marker?: string }).marker !== "engine-this") return false;
          throw metadataError(secretOf(ctx), "available");
        },
        timeoutMs(ctx: EngineProviderContext) {
          if ((this as { marker?: string }).marker !== "engine-this") return 1;
          throw metadataError(secretOf(ctx), "timeoutMs");
        },
        runtime: {
          kind: "search",
          search: async () => ({ ok: true, results: [], latencyMs: 0 }),
        },
      },
      fetch: {
        marker: "fetch-this",
        match: () => true,
        enabled(ctx: FetchProviderContext) {
          if ((this as { marker?: string }).marker !== "fetch-this") return false;
          throw metadataError(secretOf(ctx), "fetch-enabled");
        },
        available(ctx: FetchProviderContext) {
          if ((this as { marker?: string }).marker !== "fetch-this") return false;
          throw metadataError(secretOf(ctx), "fetch-available");
        },
        fetch: async () => ({ ok: true }),
      },
    };
    writeManifest(root, id, { provides: ["search", "fetch"] });
    const loaded = await loadExtensions(root, {
      extensionConfig: { "gateway.search:meta": { routing: { category: "news" } } },
      extensionSecrets: { [id]: { secret } },
      importModule: async () => module,
    });
    expect(loaded.errors).toEqual([]);
    const host = { config: {}, secrets: {} };
    const provider = loaded.engines[0]!;
    expectSanitizedMetadataError(captureThrow(() => provider.capabilities(host)), secret);
    expectSanitizedMetadataError(captureThrow(() => provider.enabled!(host)), secret);
    expectSanitizedMetadataError(captureThrow(() => provider.available(host)), secret);
    expectSanitizedMetadataError(captureThrow(() => provider.timeoutMs!(host)), secret);
    const fetchPlugin = loaded.fetch[0]!;
    expectSanitizedMetadataError(captureThrow(() => fetchPlugin.enabled!(host as never)), secret);
    expectSanitizedMetadataError(captureThrow(() => fetchPlugin.available!(host as never)), secret);
    const routeError = await provider.runtime!.search(
      "q",
      { categories: ["news"], signal: new AbortController().signal },
      host,
    ).then(undefined, (error: unknown) => error);
    expectSanitizedMetadataError(routeError, secret);
    setExternalEngineProviders(loaded.engines);
    try {
      const catalog = buildSourceCatalog(host);
      const warnings = catalog.warnings.join("\n");
      expect(warnings).toContain("[REDACTED]");
      expect(warnings).not.toContain(secret);
    } finally {
      resetExternalEngineProvidersForTests();
    }
  });
});

describe("共享 redactString 密钥形态覆盖", () => {
  it("短密钥、URL 编码与长短重叠密钥都完整替换", () => {
    expect(redactString("hidden ab key", ["ab"])).toBe("hidden [REDACTED] key");
    const token = "secret-token-value";
    expect(redactString(`leak ${token}`, ["token", token])).toBe("leak [REDACTED]");
    expect(redactString(`leak ${token}`, [token, "token"])).toBe("leak [REDACTED]");
    const raw = "p@ss/word value";
    const encoded = encodeURIComponent(raw);
    expect(redactString(`url ${encoded} end`, [raw])).toBe("url [REDACTED] end");
    expect(redactString(`url ${encoded.replaceAll("%20", "+")} end`, [raw])).toBe("url [REDACTED] end");
    expect(redactString("CUSTOM_SAFE", ["ab"])).toBe("CUSTOM_SAFE");
  });

  it("整串密钥先于凭据规则替换，并覆盖孤立代理项与超长值", () => {
    const cookie = "sid=privatepart; token=secretpart";
    expect(redactString(`Cookie: ${cookie}`, [cookie])).toBe("Cookie: [REDACTED]");
    const bearer = "Bearer whole-secret";
    expect(redactString(`Authorization: ${bearer}`, [bearer])).toBe("Authorization: [REDACTED]");
    const surrogate = "a\ud800b";
    expect(redactString(`x ${surrogate} y`, [surrogate])).toBe("x [REDACTED] y");
    const huge = "a".repeat(70000);
    expect(redactString(`pre ${huge} post`, [huge])).toBe("pre [REDACTED] post");
    expect(redactString("safe", [huge])).toBe("safe");
  });

  it("短密钥只掩码独立 token 与值，保留安全分类和错误码", () => {
    expect(redactString("EXAMPLE_TIMEOUT AbortError", ["X"])).toBe("EXAMPLE_TIMEOUT AbortError");
    expect(redactString("EXAMPLE_TIMEOUT AbortError", ["E"])).toBe("EXAMPLE_TIMEOUT AbortError");
    expect(redactString("key X end", ["X"])).toBe("key [REDACTED] end");
    expect(redactString('"code":"X"', ["X"])).toBe('"code":"[REDACTED]"');
    const safeError = Object.freeze(Object.assign(new Error("plain"), {
      name: "AbortError",
      code: "EXAMPLE_TIMEOUT",
    }));
    expect(redactPluginError(safeError, ["X"])).toMatchObject({
      name: "AbortError",
      code: "EXAMPLE_TIMEOUT",
      message: "plain",
    });
    expect(redactPluginError(Object.assign(new Error("X"), { code: "X" }), ["X"])).toMatchObject({
      name: "Error",
      code: "[REDACTED]",
      message: "[REDACTED]",
    });
    expect(redactFetchFailure({
      ok: false,
      errorCode: "EXAMPLE_TIMEOUT",
      errorMessage: "X",
      finalUrl: "https://e.test/X",
    }, ["X"])).toEqual({
      ok: false,
      errorCode: "EXAMPLE_TIMEOUT",
      errorMessage: "[REDACTED]",
      finalUrl: "https://e.test/[REDACTED]",
    });
  });
});

describe("搜索 ctx.logger 隔离与脱敏", () => {
  it("记录文本擦除私有密钥，且插件不能关闭或篡改宿主 logger", async () => {
    const root = tempRoot();
    const id = "log-plugin";
    const secret = "logger-private-secret";
    const lines: string[] = [];
    let closeCalls = 0;
    const hostLogger = {
      debug: (message: string) => lines.push(`debug:${message}`),
      info: (message: string) => lines.push(`info:${message}`),
      warn: (message: string) => lines.push(`warn:${message}`),
      error: (message: string) => lines.push(`error:${message}`),
      close: () => {
        closeCalls += 1;
      },
    } as unknown as Logger;
    let seenLogger: Logger | undefined;
    const module = {
      engine: {
        id: "gateway.search:log",
        group: "gateway.search",
        name: "log",
        kind: "gateway",
        capabilities: (ctx: EngineProviderContext) => {
          ctx.logger?.warn(`meta ${secretOf(ctx)}`);
          return [{ category: "log", own: true, requiresQuery: true }];
        },
        available: () => true,
        runtime: {
          kind: "search",
          search: async (
            _query: string,
            _options: SourceSearchOptions,
            ctx: EngineProviderContext,
          ) => {
            seenLogger = ctx.logger;
            ctx.logger?.debug(`debug ${secretOf(ctx)}`);
            ctx.logger?.info(`info ${secretOf(ctx)}`);
            ctx.logger?.warn(`warn ${secretOf(ctx)}`);
            ctx.logger?.error(`error ${secretOf(ctx)}`);
            ctx.logger?.close();
            if (ctx.logger) {
              ctx.logger.warn = () => {};
              ctx.logger.info(`after-tamper ${secretOf(ctx)}`);
            }
            return { ok: true, results: [], latencyMs: 0 };
          },
        },
      },
    };
    writeManifest(root, id, { provides: ["search"] });
    const loaded = await loadExtensions(root, {
      extensionSecrets: { [id]: { secret } },
      importModule: async () => module,
    });
    expect(loaded.errors).toEqual([]);
    const host = { config: {}, secrets: {}, logger: hostLogger };
    const provider = loaded.engines[0]!;
    expect(provider.capabilities(host)[0]!.category).toBe("log");
    const runtime = provider.runtime!;
    await runtime.search(
      "q",
      { categories: ["log"], signal: new AbortController().signal },
      host,
    );
    expect(seenLogger).toBeDefined();
    expect(seenLogger).not.toBe(hostLogger);
    expect(closeCalls).toBe(0);
    expect(lines).toHaveLength(6);
    expect(lines.join("\n")).toContain("[REDACTED]");
    expect(lines.join("\n")).not.toContain(secret);
    hostLogger.warn("host still works");
    expect(lines.at(-1)).toBe("warn:host still works");
  });
});

describe("反图文件视图边界", () => {
  it("已声明通用 files 时 URL 仍注入完整服务，file@ 临时授权优先", async () => {
    const root = tempRoot();
    const id = "reverse-files";
    const tempRef = `file@${"a".repeat(64)}`;
    const tempMeta = { ref: tempRef, name: "in.png", contentType: "image/png", size: 3 };
    const module = {
      engine: {
        id: "gateway.reverse_image:reverse-files",
        group: "gateway.reverse_image",
        name: "reverse-files",
        kind: "gateway",
        capabilities: () => [{ category: "search_by_image", own: true, requiresQuery: false }],
        available: () => true,
        runtime: {
          kind: "reverse_image",
          search: async (
            _query: string,
            _options: SourceSearchOptions,
            ctx: EngineProviderContext,
          ) => ({
            ok: true,
            results: [],
            latencyMs: 0,
            probe: fileProbe(ctx, tempRef),
          }),
        },
      },
    };
    writeManifest(root, id, { provides: ["search"], services: ["files"] });
    const loaded = await loadExtensions(root, {
      services: fakeFilesServices(),
      importModule: async () => module,
    });
    expect(loaded.errors).toEqual([]);
    const runtime = loaded.engines[0]!.runtime!;
    const urlResult = (await runtime.search(
      "https://example.com/a.jpg",
      { categories: ["search_by_image"], signal: new AbortController().signal },
      { config: {}, secrets: {} },
    )) as unknown as { probe?: { hasFiles: boolean; hasPut: boolean; temp: unknown; other: unknown } };
    expect(urlResult.probe).toEqual({ hasFiles: true, hasPut: true, temp: null, other: null });
    const fileResult = (await runtime.search(
      tempRef,
      { categories: ["search_by_image"], signal: new AbortController().signal },
      {
        config: {},
        secrets: {},
        files: {
          get: (ref: string) => (ref === tempRef ? tempMeta : undefined),
          openReadStream: () => undefined,
        },
      },
    )) as unknown as { probe?: { hasFiles: boolean; hasPut: boolean; temp: unknown; other: unknown } };
    expect(fileResult.probe).toEqual({ hasFiles: true, hasPut: true, temp: tempMeta, other: null });
  });
});
