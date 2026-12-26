import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserPool } from "../src/browser/pool.js";
import type { FetchOutcome } from "../src/fetch/service.js";
import type { FetchProvider } from "../src/fetch/plugins/types.js";
import { createFetchProviderRegistry } from "../src/fetch/plugins/registry.js";
import type { NativeFetchProvider } from "../src/fetch/providers/native.js";
import { createFetchService } from "../src/fetch/service.js";
import { FetchStore } from "../src/fetch/store.js";
import { makeSecrets } from "./helpers/settings.js";
import { createSilentLogger } from "./helpers/logger.js";
import { deepMerge, fetchServiceDeps, makeSettings, type DeepPartial } from "./helpers/settings.js";
import type { Settings } from "../src/settings/index.js";
import { createSourceState } from "../src/sources/state.js";
import { makeMinimalPdf } from "./helpers/pdf-fixture.js";

const LONG_HTML =
  "<html><head><title>分页标题</title></head><body><article><h1>正文</h1>" +
  "<p>中英文混合 abc 😀🚀 继续阅读 end</p><p>第二段：更多内容 🧪✨</p>" +
  "</article></body></html>";
const LONG_TEXT = "中英文abc😀🚀结尾\n第二行 emoji 🧪✨ done";
const LONG_PDF_TEXT = "PDF 分页正文 abc 😀 继续 🚀 结束 ".repeat(4);

const routes: Record<string, { contentType: string; body: () => string | Buffer }> = {
  "/html": { contentType: "text/html; charset=utf-8", body: () => LONG_HTML },
  "/text": { contentType: "text/plain; charset=utf-8", body: () => LONG_TEXT },
  "/cache": { contentType: "text/plain; charset=utf-8", body: () => "缓存分页内容😀 ABCD 结尾" },
  "/pdf": {
    contentType: "application/pdf",
    body: () => makeMinimalPdf(LONG_PDF_TEXT),
  },
  "/binary": {
    contentType: "image/png",
    body: () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]),
  },
  "/large": { contentType: "text/plain; charset=utf-8", body: () => "大响应体".repeat(100) },
};

let server: Server;
let base = "";
const hits: Record<string, number> = {};
const stores: FetchStore[] = [];
const tmpDirs: string[] = [];
const states: ReturnType<typeof createSourceState>[] = [];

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

function tmpStore(): FetchStore {
  const dir = mkdtempSync(join(tmpdir(), "fetch-offset-"));
  tmpDirs.push(dir);
  const store = new FetchStore(dir, 600000, 1024 * 1024 * 64);
  stores.push(store);
  return store;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    hits[path] = (hits[path] ?? 0) + 1;
    const route = routes[path];
    if (!route) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
      return;
    }
    res.writeHead(200, { "content-type": route.contentType });
    res.end(route.body());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const key of Object.keys(hits)) delete hits[key];
});

afterEach(() => {
  for (const state of states.splice(0)) state.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fetchAll(
  svc: ReturnType<typeof createFetchService>,
  url: string,
  maxChars: number,
  extra: Record<string, unknown> = {},
): Promise<string[]> {
  const chunks: string[] = [];
  let offset = 0;
  for (let guard = 0; guard < 200; guard++) {
    const r = await svc.fetch({ url, maxChars, offset, ...extra });
    expect(r.ok).toBe(true);
    if (!r.ok) break;
    expect(r.offset).toBe(offset);
    expect(Array.from(r.text).length).toBeLessThanOrEqual(maxChars);
    expect(r.text).not.toContain("内容已截断");
    chunks.push(r.text);
    if (r.next_offset === null) {
      expect(r.truncated).toBe(false);
      break;
    }
    expect(r.truncated).toBe(true);
    expect(r.next_offset).toBeGreaterThan(offset);
    offset = r.next_offset!;
  }
  return chunks;
}

async function fullText(
  svc: ReturnType<typeof createFetchService>,
  url: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const r = await svc.fetch({ url, maxChars: 200000, ...extra });
  expect(r.ok).toBe(true);
  if (!r.ok) return "";
  return r.text;
}

describe("fetch offset / maxChars 分页", () => {
  it("HTML 连续分页可逐字拼回全文，中英文与 emoji 不丢不乱码", async () => {
    const svc = createFetchService(makeConfig(), createSilentLogger(), undefined, tmpStore());
    const full = await fullText(svc, `${base}/html`);
    const chunks = await fetchAll(svc, `${base}/html`, 7);
    expect(chunks.join("")).toBe(full);
    expect(full).toContain("😀🚀");
    expect(chunks.length).toBeGreaterThan(2);
  });

  it("纯文本直接返回纯切片，支持恰好末尾与各种越界偏移", async () => {
    const svc = createFetchService(makeConfig(), createSilentLogger(), undefined, tmpStore());
    const full = await fullText(svc, `${base}/text`);
    expect(full).toContain("😀");
    const first = await svc.fetch({ url: `${base}/text`, maxChars: 5 });
    expect(first).toMatchObject({ ok: true, offset: 0, next_offset: 5, truncated: true });
    expect(first.text).toBe(Array.from(full).slice(0, 5).join(""));
    const last = await svc.fetch({ url: `${base}/text`, maxChars: 200, offset: 5 });
    expect(last).toMatchObject({ ok: true, offset: 5, next_offset: null, truncated: false });
    expect(last.text).toBe(Array.from(full).slice(5).join(""));

    const total = Array.from(full).length;
    const exact = await svc.fetch({ url: `${base}/text`, maxChars: total, offset: 0 });
    expect(exact).toMatchObject({ ok: true, offset: 0, next_offset: null, truncated: false });
    expect(exact.text).toBe(full);

    const fullFromTail = await svc.fetch({ url: `${base}/text`, maxChars: 3, offset: total });
    expect(fullFromTail).toMatchObject({ ok: true, text: "", offset: total, next_offset: null, truncated: false });
    const out = await svc.fetch({ url: `${base}/text`, maxChars: 3, offset: total + 99 });
    expect(out).toMatchObject({ ok: true, text: "", offset: total + 99, next_offset: null, truncated: false });
    const joined = await fetchAll(svc, `${base}/text`, 1);
    expect(joined.join("")).toBe(full);
  });

  it("缓存存全文：不同 offset / maxChars 命中同一缓存且不会把偏移拼进缓存", async () => {
    const svc = createFetchService(makeConfig(), createSilentLogger(), undefined, tmpStore());
    const url = `${base}/cache`;
    const p1 = await svc.fetch({ url, maxChars: 4, offset: 0 });
    const p2 = await svc.fetch({ url, maxChars: 4, offset: 4 });
    expect(hits["/cache"]).toBe(1);
    expect(p1.ok && p2.ok).toBe(true);
    if (!p1.ok || !p2.ok) return;
    expect(p1.next_offset).toBe(4);
    expect(p2.offset).toBe(4);
    const all = await svc.fetch({ url, maxChars: 200, offset: 0 });
    const sameUrlAgain = await svc.fetch({ url, maxChars: 3, offset: 2 });
    expect(hits["/cache"]).toBe(1);
    expect(all.ok && sameUrlAgain.ok).toBe(true);
    if (!all.ok || !sameUrlAgain.ok) return;
    expect(p1.text + p2.text + (all.text.slice(p1.text.length + p2.text.length))).toBe(all.text);
    expect(sameUrlAgain.text).toBe(Array.from(all.text).slice(2, 5).join(""));
  });

  it("PDF 抽取先取全文再按 offset 分页，连续拼接等于全文", async () => {
    const svc = createFetchService(makeConfig(), createSilentLogger(), undefined, tmpStore());
    const full = await fullText(svc, `${base}/pdf`);
    expect(full).toContain("PDF 正文");
    const chunks = await fetchAll(svc, `${base}/pdf`, 9);
    expect(chunks.join("")).toBe(full);
  });

  it("浏览器渲染结果同样全文缓存后按 offset 分页，且只渲染一次", async () => {
    const longRendered =
      "<html><head><title>渲染分页</title></head><body><article><h1>渲染正文</h1><p>" +
      "浏览器渲染长内容😀 abc ".repeat(6) +
      "</p></article></body></html>";
    let renders = 0;
    const pool = {
      enabled: true,
      acquireSession: async () => ({
        page: {
          goto: async () => {},
          waitForLoadState: async () => {},
          waitForSelector: async () => {},
          evaluate: async () => 100,
          content: async () => {
            renders += 1;
            return longRendered;
          },
          url: () => "https://rendered.example/",
        },
        lastActiveAt: Date.now(),
      }),
      acquireRenderSession: async () => ({
        page: {
          goto: async () => {},
          waitForLoadState: async () => {},
          waitForSelector: async () => {},
          evaluate: async () => 100,
          content: async () => {
            renders += 1;
            return longRendered;
          },
          url: () => "https://rendered.example/",
        },
        lastActiveAt: Date.now(),
      }),
      discardRenderPage: () => {},
    } as unknown as BrowserPool;
    const svc = createFetchService(makeConfig(), createSilentLogger(), pool, tmpStore());
    const url = `${base}/html`;
    const full = await svc.fetch({ url, render: "always", maxChars: 200000 });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    const first = await svc.fetch({ url, render: "always", maxChars: 6, offset: 0 });
    const second = await svc.fetch({ url, render: "always", maxChars: 6, offset: 6 });
    expect(renders).toBe(1);
    if (!first.ok || !second.ok) return;
    expect(first.text).toBe(Array.from(full.text).slice(0, 6).join(""));
    expect(second.text).toBe(Array.from(full.text).slice(6, 12).join(""));
    expect(first.truncated).toBe(true);
    expect(first.next_offset).toBe(6);
  });

  it("插件返回长文本/HTML 时不按 max_chars 预截断，分页可拼回全文", async () => {
    const calls: number[] = [];
    const provider: FetchProvider = {
      id: "long-plugin",
      platform: "long",
      displayName: "Long Plugin",
      capabilities: [{ name: "page" }],
      match: () => true,
      fetch: async () => {
        calls.push(1);
        return {
          ok: true,
          status: 200,
          contentType: "text/html; charset=utf-8",
          finalUrl: "https://plugin.example/final",
          html: LONG_HTML,
        };
      },
    };
    const cfg = makeConfig();
    cfg.plugins.registry = createFetchProviderRegistry([provider]);
    const svc = createFetchService(cfg, createSilentLogger(), undefined, tmpStore());
    const full = await fullText(svc, "https://plugin.example/page");
    const chunks = await fetchAll(svc, "https://plugin.example/page", 5);
    expect(chunks.join("")).toBe(full);
    expect(calls.length).toBe(1 + chunks.length);
  });

  it("原生商业源全文由外层分页切片；源自身截断不伪造下一页", async () => {
    const provider: NativeFetchProvider = {
      id: "native:tavily",
      displayName: "fake",
      enabled: true,
      available: true,
      timeoutMs: 1000,
      fetch: async () => ({ ok: true, text: LONG_TEXT }),
    };
    const config = makeSettings({
      fetch: { timeout_ms: 3000, max_bytes: 65536, block_private_ips: false },
      browser: { enabled: false },
      flaresolverr: { enabled: false },
    });
    const deps = fetchServiceDeps(config);
    const state = createSourceState();
    states.push(state);
    deps.native = { settings: config, secrets: makeSecrets(), state, providers: [provider] };
    const svc = createFetchService(deps, createSilentLogger());
    const full = await fullText(svc, "https://native.example/page");
    const chunks = await fetchAll(svc, "https://native.example/page", 4);
    expect(chunks.join("")).toBe(full);

    const truncatedProvider: NativeFetchProvider = {
      ...provider,
      id: "native:firecrawl",
      fetch: async () => ({ ok: true, text: "abc", truncated: true }),
    };
    const deps2 = fetchServiceDeps(config);
    const state2 = createSourceState();
    states.push(state2);
    deps2.native = { settings: config, secrets: makeSecrets(), state: state2, providers: [truncatedProvider] };
    const svc2 = createFetchService(deps2, createSilentLogger());
    const first = await svc2.fetch({ url: "https://truncated.example/page", maxChars: 2, offset: 0 });
    expect(first).toMatchObject({ ok: true, text: "ab", offset: 0, next_offset: 2, truncated: true });
    const end = await svc2.fetch({ url: "https://truncated.example/page", maxChars: 2, offset: 2 });
    expect(end).toMatchObject({ ok: true, text: "c", offset: 2, next_offset: null, truncated: true });
  });

  it("max_bytes 截断的上游内容只返回本地已有切片，末尾 next_offset 为 null 且标记不可续读", async () => {
    const svc = createFetchService(makeConfig({ fetch: { max_bytes: 16 } }), createSilentLogger(), undefined, tmpStore());
    const full = await svc.fetch({ url: `${base}/large`, maxChars: 200000 });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect(full.truncated).toBe(true);
    expect(full.next_offset).toBeNull();
    expect(full.text).toContain("超过");
    const total = Array.from(full.text).length;
    const tail = await svc.fetch({ url: `${base}/large`, maxChars: 5, offset: total });
    expect(tail).toMatchObject({ ok: true, text: "", next_offset: null });
  });

  it("二进制下载元数据不按 offset/maxChars 切片", async () => {
    const svc = createFetchService(makeConfig(), createSilentLogger(), undefined, tmpStore());
    const full = await svc.fetch({ url: `${base}/binary` });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    const sliced = await svc.fetch({ url: `${base}/binary`, maxChars: 3, offset: 5 });
    expect(sliced.ok).toBe(true);
    expect(sliced.text).toBe(full.text);
    expect(sliced.text.length).toBeGreaterThan(3);
    expect(sliced).not.toHaveProperty("offset");
    expect(sliced).not.toHaveProperty("next_offset");
    expect(sliced).not.toHaveProperty("truncated");
  });
});
