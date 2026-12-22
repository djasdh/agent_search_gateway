import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFetchProviderRegistry } from "../src/fetch/plugins/registry.js";
import type { FetchProvider } from "../src/fetch/plugins/types.js";
import type { NativeFetchProvider } from "../src/fetch/providers/native.js";
import { createFetchService } from "../src/fetch/service.js";
import { FetchStore } from "../src/fetch/store.js";
import { createSourceState } from "../src/sources/state.js";
import type { Settings } from "../src/settings/index.js";
import { createSilentLogger } from "./helpers/logger.js";
import {
  deepMerge,
  fetchServiceDeps,
  makeSecrets,
  makeSettings,
  type DeepPartial,
} from "./helpers/settings.js";

const PAGE_HTML =
  "<html><head><title>来源页</title></head><body><article><h1>正文</h1>" +
  "<p>来源与分页 😀 内容</p></article></body></html>";
const LONG_TEXT = "来源测试文本😀 ABC 继续 🚀 结尾";

let server: Server;
let base = "";
const tmpDirs: string[] = [];
const states: ReturnType<typeof createSourceState>[] = [];

function routes(req: { url?: string }, res: import("node:http").ServerResponse): void {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (path === "/redirect") {
    res.writeHead(302, { location: "/page" });
    res.end();
    return;
  }
  const reply = replyFor(path);
  res.writeHead(reply.status, { "content-type": reply.type });
  res.end(reply.body);
}

function replyFor(path: string): { status: number; type: string; body: string | Buffer } {
  if (path === "/page") return { status: 200, type: "text/html; charset=utf-8", body: PAGE_HTML };
  if (path === "/plain") return { status: 200, type: "text/plain; charset=utf-8", body: LONG_TEXT };
  if (path === "/long") return { status: 200, type: "text/html; charset=utf-8", body: PAGE_HTML };
  if (path === "/binary") {
    return {
      status: 200,
      type: "image/png",
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]),
    };
  }
  return { status: 404, type: "text/plain; charset=utf-8", body: "missing" };
}

beforeAll(async () => {
  server = createServer(routes);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeConfig(overrides: DeepPartial<Settings> = {}) {
  const cfg: DeepPartial<Settings> = {
    fetch: {
      timeout_ms: 3000,
      max_bytes: 5 * 1024 * 1024,
      max_download_bytes: 1024 * 1024,
      block_private_ips: false,
      private_ip_exempt_cidrs: [],
    },
    flaresolverr: { enabled: false },
    browser: { enabled: false },
  };
  return fetchServiceDeps(makeSettings(deepMerge(cfg, overrides)));
}

function makeStore(): FetchStore {
  const dir = mkdtempSync(join(tmpdir(), "fetch-meta-"));
  tmpDirs.push(dir);
  return new FetchStore(dir, 600000, 1024 * 1024 * 64);
}

function makePlugin(id: string, fetchImpl: FetchProvider["fetch"]): FetchProvider {
  return {
    id,
    platform: id,
    displayName: id,
    capabilities: [{ name: "page" }],
    match: () => true,
    fetch: fetchImpl,
  };
}

function makeNative(
  id: string,
  fetchImpl: NativeFetchProvider["fetch"],
): NativeFetchProvider {
  return {
    id,
    displayName: id,
    enabled: true,
    available: true,
    timeoutMs: 1000,
    fetch: fetchImpl,
  };
}

function withNative(providers: NativeFetchProvider[], extra: DeepPartial<Settings> = {}) {
  const settings = makeSettings(deepMerge({
    fetch: {
      timeout_ms: 3000,
      max_bytes: 65536,
      block_private_ips: false,
      tavily: { enabled: true, timeout_ms: 1000 },
      firecrawl: { enabled: true, timeout_ms: 1000 },
    },
    browser: { enabled: false },
    flaresolverr: { enabled: false },
  }, extra));
  const deps = fetchServiceDeps(settings);
  const state = createSourceState();
  states.push(state);
  deps.native = { settings, secrets: makeSecrets(), state, providers };
  return createFetchService(deps, createSilentLogger());
}

describe("fetch 成功来源与 URL 元数据（#35）", () => {
  it("内置 Web 成功返回 builtin:web 与重定向后的最终 URL，并透传 offset 元数据", async () => {
    const svc = createFetchService(makeConfig(), createSilentLogger(), undefined, makeStore());
    const r = await svc.fetch({ url: `${base}/redirect`, maxChars: 8, offset: 0 });
    expect(r).toMatchObject({
      ok: true,
      source: "builtin:web",
      url: `${base}/page`,
      offset: 0,
      next_offset: 8,
      truncated: true,
    });
    expect(r.text).not.toContain("内容已截断");

    const cached = await svc.fetch({ url: `${base}/redirect`, maxChars: 200 });
    expect(cached).toMatchObject({
      ok: true,
      source: "builtin:web",
      url: `${base}/page`,
      offset: 0,
      next_offset: null,
      truncated: false,
    });
  });

  it("显式 builtin:web 不触发插件或商业源，来源仍是 builtin:web", async () => {
    const pluginFetch = vi.fn<FetchProvider["fetch"]>(async () => ({ ok: true, bytes: Buffer.from("插件") }));
    const nativeFetch = vi.fn<NativeFetchProvider["fetch"]>(async () => ({ ok: true, text: "商业" }));
    const settings = makeSettings({
      fetch: { timeout_ms: 3000, max_bytes: 65536, block_private_ips: false, tavily: { enabled: true } },
      browser: { enabled: false },
      flaresolverr: { enabled: false },
    });
    const deps = fetchServiceDeps(settings);
    deps.plugins.registry = createFetchProviderRegistry([makePlugin("plugin-source", pluginFetch)]);
    const state = createSourceState();
    states.push(state);
    deps.native = {
      settings,
      secrets: makeSecrets(),
      state,
      providers: [makeNative("native:tavily", nativeFetch)],
    };
    const svc = createFetchService(deps, createSilentLogger());
    const r = await svc.fetch({ url: `${base}/page`, source: "builtin:web" });
    expect(r).toMatchObject({ ok: true, source: "builtin:web", url: `${base}/page` });
    expect(pluginFetch).not.toHaveBeenCalled();
    expect(nativeFetch).not.toHaveBeenCalled();
  });

  it("插件成功返回真实插件 ID、最终 URL 与回退错误计数；后续插件不执行", async () => {
    const first = makePlugin("plugin-first", async () => ({
      ok: false,
      errorCode: "P_FIRST",
      errorMessage: "失败",
    }));
    const second = makePlugin("plugin-real", async () => ({
      ok: true,
      status: 200,
      contentType: "text/plain; charset=utf-8",
      finalUrl: "https://plugin.example/final",
      bytes: Buffer.from(LONG_TEXT),
    }));
    const later = makePlugin("plugin-later", async () => ({
      ok: true,
      bytes: Buffer.from("不应执行"),
    }));
    const cfg = makeConfig();
    cfg.plugins.registry = createFetchProviderRegistry([first, second, later]);
    const svc = createFetchService(cfg, createSilentLogger(), undefined, makeStore());
    const firstPage = await svc.fetch({ url: "https://plugin.example/start", maxChars: 4 });
    expect(firstPage).toMatchObject({
      ok: true,
      source: "plugin-real",
      url: "https://plugin.example/final",
      offset: 0,
      next_offset: 4,
      truncated: true,
      errorCounts: { P_FIRST: 1 },
    });
    const nextPage = await svc.fetch({
      url: "https://plugin.example/start",
      maxChars: 4,
      offset: 4,
    });
    expect(nextPage).toMatchObject({
      ok: true,
      source: "plugin-real",
      url: "https://plugin.example/final",
      offset: 4,
    });
    const laterBytes = await svc.fetch({ url: "https://plugin.example/start", maxChars: 200 });
    expect(laterBytes.ok && laterBytes.text).toBeTruthy();
    expect(String(laterBytes.ok ? laterBytes.text : "")).not.toContain("不应执行");
  });

  it("原生商业源成功返回 native:<vendor> 与请求 URL，回退 Web 时返回 builtin:web", async () => {
    const success = withNative([makeNative("native:tavily", async () => ({ ok: true, text: LONG_TEXT }))]);
    const ok = await success.fetch({ url: `${base}/plain`, maxChars: 5, offset: 2 });
    expect(ok).toMatchObject({
      ok: true,
      source: "native:tavily",
      url: `${base}/plain`,
      offset: 2,
      next_offset: 7,
      truncated: true,
    });
    expect(ok.text).toBe(Array.from(LONG_TEXT).slice(2, 7).join(""));

    const truncatedNative = withNative([
      makeNative("native:tavily", async () => ({ ok: true, text: "abc", truncated: true })),
    ]);
    const sourceTruncated = await truncatedNative.fetch({ url: `${base}/plain`, maxChars: 200 });
    expect(sourceTruncated).toMatchObject({
      ok: true,
      source: "native:tavily",
      url: `${base}/plain`,
      next_offset: null,
      truncated: true,
    });
    expect(sourceTruncated.text).toBe("abc");

    const fallback = withNative([
      makeNative("native:tavily", async () => ({
        ok: false,
        code: "T_FAIL",
        message: "失败",
      })),
    ]);
    const fallbackOutcome = await fallback.fetch({ url: `${base}/redirect` });
    expect(fallbackOutcome).toMatchObject({
      ok: true,
      source: "builtin:web",
      url: `${base}/page`,
      errorCounts: { T_FAIL: 1 },
    });
  });
});

describe("web@ 读取语义（#35 / #38）", () => {
  it("web@ 强制内置 Web，跳过插件与商业源，支持 offset/maxChars 且不返回重复 data", async () => {
    const pluginFetch = vi.fn<FetchProvider["fetch"]>(async () => ({
      ok: true,
      contentType: "text/plain",
      bytes: Buffer.from("插件不应执行"),
    }));
    const nativeFetch = vi.fn<NativeFetchProvider["fetch"]>(async () => ({
      ok: true,
      text: "商业源不应执行",
    }));
    const settings = makeSettings({
      fetch: { timeout_ms: 3000, max_bytes: 65536, block_private_ips: false, tavily: { enabled: true } },
      browser: { enabled: false },
      flaresolverr: { enabled: false },
    });
    const deps = fetchServiceDeps(settings);
    deps.plugins.registry = createFetchProviderRegistry([makePlugin("plugin-source", pluginFetch)]);
    const state = createSourceState();
    states.push(state);
    deps.native = {
      settings,
      secrets: makeSecrets(),
      state,
      providers: [makeNative("native:tavily", nativeFetch)],
    };
    const svc = createFetchService(deps, createSilentLogger(), undefined, makeStore());
    const ref = `web@${base}/redirect`;
    const first = await svc.resolve(ref, { offset: 0, maxChars: 6 });
    expect(first).toMatchObject({
      ok: true,
      ref,
      type: "web.page",
      source: "builtin:web",
      url: `${base}/page`,
      offset: 0,
      next_offset: 6,
      truncated: true,
    });
    expect(first).not.toHaveProperty("data");
    expect(pluginFetch).not.toHaveBeenCalled();
    expect(nativeFetch).not.toHaveBeenCalled();

    const full = await svc.resolve(ref, { maxChars: 200 });
    expect(full.ok).toBe(true);
    if (!full.ok || !first.ok) return;
    expect(first.text).toBe(Array.from(full.text).slice(0, 6).join(""));
    expect(Array.from(first.text).length).toBe(6);
    const second = await svc.resolve(ref, { offset: 6, maxChars: 200 });
    expect(second).toMatchObject({
      ok: true,
      source: "builtin:web",
      url: `${base}/page`,
      offset: 6,
      next_offset: null,
      truncated: false,
    });
    expect(second).not.toHaveProperty("data");
    expect(first.text + second.text).toBe(full.text);
  });

  it("web@ 二进制只返回 text 元数据，不分页也不返回 data；版本校验仍拒绝", async () => {
    const svc = createFetchService(makeConfig(), createSilentLogger(), undefined, makeStore());
    const ref = `web@${base}/binary`;
    const r = await svc.resolve(ref, { offset: 5, maxChars: 3 });
    expect(r).toMatchObject({ ok: true, ref, type: "web.page", source: "builtin:web", url: `${base}/binary` });
    expect(r).not.toHaveProperty("data");
    expect(r).not.toHaveProperty("offset");
    expect(r).not.toHaveProperty("next_offset");
    expect(r).not.toHaveProperty("truncated");
    expect(r.text).toContain("sha256");
    const badVersion = await svc.resolve(ref, { version: "v1", offset: 0, maxChars: 3 });
    expect(badVersion).toMatchObject({ ok: false, code: "OBJECT_VERSION_MISMATCH" });
  });

  it("其他对象契约不变：file@ 与第三方对象仍返回 data，不带网页来源/分页字段", async () => {
    const store = makeStore();
    const file = store.put(Buffer.from("hello"), {
      contentType: "text/plain",
      sourceUrl: "https://example.com/a",
    });
    const svc = createFetchService(makeConfig(), createSilentLogger(), undefined, store);
    const fileResult = await svc.resolve(`file@${file.id}`);
    expect(fileResult).toMatchObject({
      ok: true,
      ref: `file@${file.id}`,
      type: "file",
      version: file.id,
      data: { id: file.id, size: 5 },
    });
    expect(fileResult).not.toHaveProperty("source");
    expect(fileResult).not.toHaveProperty("offset");

    const cfg = makeConfig();
    cfg.plugins.objects = new Map([
      ["demo", {
        pluginId: "demo",
        objects: [{ type: "note", schema: { type: "object" } }],
        resolve: async () => ({ type: "note", data: { title: "标题" } }),
      }],
    ]) as never;
    const objectSvc = createFetchService(cfg, createSilentLogger());
    const obj = await objectSvc.resolve("demo@note=1");
    expect(obj).toMatchObject({
      ok: true,
      ref: "demo@note=1",
      type: "note",
      data: { title: "标题" },
      text: "{\"title\":\"标题\"}",
    });
    expect(obj).not.toHaveProperty("source");
  });
});
