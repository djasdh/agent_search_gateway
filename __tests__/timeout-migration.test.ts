import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeGateway, probeUrl } from "../src/cli/runtime/health.js";
import { SearxngStore } from "../src/cli/engines/stores/searxng.js";
import { fetchAdList } from "../src/filter/adlist.js";
import { searchBaiduReverse } from "../src/search/baidu-reverse.js";
import { searchDeepSeekRaw } from "../src/search/deepseek.js";
import { createEmbeddingProvider } from "../src/search/embedding/provider.js";
import { publishImage } from "../src/search/image-publish.js";
import { searchTraceMoe } from "../src/search/reverse-image.js";
import { searchSaucenao } from "../src/search/saucenao.js";
import { makeSettings } from "./helpers/settings.js";
import { hangUntilAbort, makeFetchStub, responseWithStream } from "./helpers/network.js";
// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { searxngStatus } from "../scripts/install/deps/searxng.mjs";

const dirs: string[] = [];
const realSetTimeout = globalThis.setTimeout.bind(globalThis);

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = process.hrtime.bigint();
  while (!predicate()) {
    if (Number(process.hrtime.bigint() - started) / 1_000_000 > timeoutMs) {
      throw new Error("等待条件超时");
    }
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
  }
}

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "asg-timeout-migration-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function hangBodyFetch(): void {
  const stub = makeFetchStub((_url, init) =>
    responseWithStream(init.signal, {
      headers: { "Content-Type": "application/json" },
      chunks: [{ text: '{"partial":' }],
      hang: true,
    }),
  );
  vi.stubGlobal("fetch", stub.fetch);
}

describe("超时迁移：CLI / 安装脚本代表路径", () => {
  it("CLI probeUrl：响应头挂起 → ETIMEDOUT；响应体挂起 → 定时器覆盖 body 后清理", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit = {}) => hangUntilAbort(init.signal)),
    );
    const headPromise = probeUrl("http://gw.test/health", 100);
    await vi.advanceTimersByTimeAsync(100);
    const head = await headPromise;
    expect(head.up).toBe(false);
    expect(head.error).toBe("ETIMEDOUT");
    expect(vi.getTimerCount()).toBe(0);

    const bodyStub = makeFetchStub((_url, init) =>
      responseWithStream(init.signal, {
        status: 200,
        headers: { "Content-Type": "application/json" },
        chunks: [{ text: '{"gateway":' }],
        hang: true,
      }),
    );
    vi.stubGlobal("fetch", bodyStub.fetch);
    const bodyPromise = probeUrl("http://gw.test/health", 100);
    await vi.advanceTimersByTimeAsync(100);
    const body = await bodyPromise;
    expect(body.up).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("CLI probeGateway：响应体超时也能结束并清理定时器", async () => {
    vi.useFakeTimers();
    hangBodyFetch();
    const promise = probeGateway(3100, 100);
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.probe.up).toBe(true);
    expect(result.body).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("CLI SearxngStore.listAll：/config 响应体挂起报 BACKEND_DOWN（超时），不误报非法 JSON", async () => {
    vi.useFakeTimers();
    hangBodyFetch();
    const store = new SearxngStore();
    const ctx = {
      searxng: [],
      configPlain: {},
      searxngUrl: "http://searx.test",
    } as unknown as Parameters<SearxngStore["listAll"]>[0];
    const assertion = expect(store.listAll(ctx)).rejects.toMatchObject({
      code: "BACKEND_DOWN",
      message: expect.stringContaining("超时"),
    });
    await vi.advanceTimersByTimeAsync(3000);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("adlist 后台拉取：响应体挂起到 60s 超时 → false，并清理定时器", async () => {
    vi.useFakeTimers();
    hangBodyFetch();
    const root = tempRoot();
    const settings = makeSettings({
      ad_filter: { enabled: true, level: "ads", hosts_file: join(root, "hosts") },
    });
    const promise = fetchAdList(settings.ad_filter);
    await vi.advanceTimersByTimeAsync(59_999);
    let settled = false;
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("安装器 searxngStatus：健康检查挂起 → healthy=false 且不遗留定时器", async () => {
    vi.useFakeTimers();
    const root = tempRoot();
    const depsDir = join(root, "data", "deps", "searxng");
    mkdirSync(depsDir, { recursive: true });
    writeFileSync(
      join(depsDir, "install.json"),
      JSON.stringify({ url: "http://searx.test", mode: "native", version: "abc", port: 18888 }),
    );
    const fetchSpy = vi.fn((_url: string, init: RequestInit = {}) => hangUntilAbort(init.signal));
    vi.stubGlobal("fetch", fetchSpy);
    const promise = searxngStatus({ root, logger: () => {} });
    await waitFor(() => fetchSpy.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(3000);
    const status = await promise;
    expect(status.healthy).toBe(false);
    expect(status.health.ok).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("超时迁移：响应体超时不再误判为非法 JSON", () => {
  it("图床发布 publishImage", async () => {
    vi.useFakeTimers();
    hangBodyFetch();
    const promise = publishImage("https://img.test/upload", 100, {
      path: "a.png",
      filename: "a.png",
      mime: "image/png",
      size: 4,
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    });
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("trace.moe 反向图搜", async () => {
    vi.useFakeTimers();
    hangBodyFetch();
    const promise = searchTraceMoe("http://trace.test", 100, "https://img.test/a.jpg", 5);
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("SauceNAO 反向图搜", async () => {
    vi.useFakeTimers();
    hangBodyFetch();
    const promise = searchSaucenao(
      { apiKey: "k", timeoutMs: 100, maxResults: 5, minsim: 0, baseUrl: "http://sauce.test" },
      { kind: "bytes", bytes: new Uint8Array([1, 2, 3]), filename: "a.jpg", mime: "image/jpeg" },
    );
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("百度识图上传", async () => {
    vi.useFakeTimers();
    hangBodyFetch();
    const promise = searchBaiduReverse(
      { timeoutMs: 100, maxResults: 5, maxBytes: 1024, baseUrl: "http://baidu.test" },
      { kind: "bytes", bytes: new Uint8Array([1, 2, 3]), filename: "a.jpg", mime: "image/jpeg" },
    );
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("DeepSeek raw 上游", async () => {
    vi.useFakeTimers();
    hangBodyFetch();
    const promise = searchDeepSeekRaw("q", {
      baseUrl: "http://deep.test/v1/tools",
      apiKey: "k",
      timeoutMs: 100,
      limit: 5,
      needContent: false,
      localization: "",
    });
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("embedding provider", async () => {
    vi.useFakeTimers();
    hangBodyFetch();
    const provider = createEmbeddingProvider({
      provider: "openai",
      baseUrl: "http://embed.test/v1",
      apiKey: "k",
      model: "m",
      dim: 0,
      timeoutMs: 100,
      batchSize: 2,
      maxInputChars: 100,
    });
    const promise = provider.embed(["hello"], "passage");
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });
});
