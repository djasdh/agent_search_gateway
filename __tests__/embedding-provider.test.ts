import { createServer, type RequestListener } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/logger.js";
import { createEmbeddingProvider, type EmbeddingProviderOptions } from "../src/search/embedding/provider.js";
import { profileFor, resolvePrefixes } from "../src/search/embedding/profiles.js";
import { registerDeadlineCheck } from "../src/utils/timeout.js";

function jsonResponse(body: unknown, status = 200) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => body,
  };
}

const openaiOpts: EmbeddingProviderOptions = {
  provider: "openai",
  baseUrl: "http://embed.local/v1/",
  apiKey: "k",
  model: "text-embedding-3-small",
  dim: 0,
  timeoutMs: 1000,
  batchSize: 2,
  maxInputChars: 1000,
};

const embeddingEndpoints: {
  name: string;
  opts: EmbeddingProviderOptions;
  response: (embeddingJson: string) => string;
}[] = [
  {
    name: "openai",
    opts: openaiOpts,
    response: (embeddingJson) => `{"data":[{"index":0,"embedding":${embeddingJson}}]}`,
  },
  {
    name: "ollama",
    opts: { ...openaiOpts, provider: "ollama", baseUrl: "http://embed.local" },
    response: (embeddingJson) => `{"embeddings":[${embeddingJson}]}`,
  },
];

const zeroVectors = [
  { name: "全零", json: "[0,0]" },
  { name: "负零", json: "[-0,-0]" },
  { name: "Float32 下溢", json: "[1e-50,-1e-50]" },
];

interface Captured {
  url: string;
  body: { model?: string; input?: string[] };
}

/** 记录请求并回显：每条输入按其长度生成向量，index 与输入序号一致。 */
function stubEchoFetch(): Captured[] {
  const calls: Captured[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      const inputs: string[] = body.input;
      return jsonResponse({ data: inputs.map((t, i) => ({ index: i, embedding: [t.length + 1, 0] })) });
    }),
  );
  return calls;
}

/** 在 127.0.0.1 动态端口启动回环测试服务。 */
async function startLoopback(handler: RequestListener): Promise<{
  server: ReturnType<typeof createServer>;
  baseUrl: string;
}> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("回环服务缺少端口");
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopLoopback(server: ReturnType<typeof createServer>): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("EmbeddingProvider (openai)", () => {
  it("取消后中断当前向量请求，不发起后续批次", async () => {
    const controller = new AbortController();
    const request = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
    vi.stubGlobal("fetch", request);
    const provider = createEmbeddingProvider({ ...openaiOpts, concurrency: 1, batchSize: 1 });
    const result = provider.embed(["first", "second"], "passage", controller.signal);
    controller.abort();
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![1].signal?.aborted).toBe(true);
  });

  it("批次向量缺项时返回错误，不用部分向量替换融合顺序", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] }));
    const result = await createEmbeddingProvider(openaiOpts).embed(["a", "b"], "passage");
    expect(result).toMatchObject({ ok: false, error: { kind: "invalid" } });
  });

  it("解析 data，按 index 排序，归一化，并打对端点", async () => {
    const calls: Captured[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { body: string }) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return jsonResponse({
          data: [
            { index: 1, embedding: [0, 2] },
            { index: 0, embedding: [3, 0] },
          ],
        });
      }),
    );
    const p = createEmbeddingProvider(openaiOpts);
    const r = await p.embed(["a", "b"], "passage");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.dim).toBe(2);
    expect(Array.from(r.vectors[0])).toEqual([1, 0]);
    expect(Array.from(r.vectors[1])).toEqual([0, 1]);
    expect(calls[0].url).toBe("http://embed.local/v1/embeddings");
    expect(calls[0].body.model).toBe("text-embedding-3-small");
  });

  it("批次拆分后顺序保持", async () => {
    const calls = stubEchoFetch();
    const p = createEmbeddingProvider({ ...openaiOpts, batchSize: 2 });
    const r = await p.embed(["a", "bb", "ccc"], "passage");
    expect(calls).toHaveLength(2);
    expect(calls[0].body.input).toEqual(["a", "bb"]);
    expect(calls[1].body.input).toEqual(["ccc"]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.vectors.map((v) => v.length)).toEqual([2, 2, 2]);
  });

  it("空输入不发请求", async () => {
    const calls = stubEchoFetch();
    const p = createEmbeddingProvider(openaiOpts);
    const r = await p.embed([], "query");
    expect(r).toEqual({ ok: true, vectors: [], dim: 0 });
    expect(calls).toHaveLength(0);
  });

  it("dim=0 时由首次调用解析维度", async () => {
    stubEchoFetch();
    const p = createEmbeddingProvider(openaiOpts);
    expect(await p.dim()).toBe(2);
  });

  it("维度不一致返回 dim_mismatch", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ data: [{ embedding: [1, 0] }] })));
    const p = createEmbeddingProvider({ ...openaiOpts, dim: 4 });
    const r = await p.embed(["a"], "passage");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("dim_mismatch");
  });

  it("maxInputChars 截断", async () => {
    const calls = stubEchoFetch();
    const p = createEmbeddingProvider({ ...openaiOpts, maxInputChars: 3 });
    await p.embed(["abcdef"], "passage");
    expect(calls[0].body.input).toEqual(["abc"]);
  });
});

describe("EmbeddingProvider 批次并发", () => {
  it("并发受限（maxInFlight≤concurrency）且结果与串行逐元素一致（顺序保持）", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const inputs: string[] = JSON.parse(init.body).input;
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return jsonResponse({ data: inputs.map((t, i) => ({ index: i, embedding: [t.charCodeAt(0), 1] })) });
      }),
    );
    const texts = ["a", "b", "c", "d", "e"];
    const serial = await createEmbeddingProvider({ ...openaiOpts, batchSize: 1, concurrency: 1 }).embed(
      texts,
      "passage",
    );
    const parallel = await createEmbeddingProvider({ ...openaiOpts, batchSize: 1, concurrency: 2 }).embed(
      texts,
      "passage",
    );
    expect(serial.ok && parallel.ok).toBe(true);
    if (!serial.ok || !parallel.ok) return;
    expect(parallel.batches).toBe(5);
    // 并发回填后顺序与串行完全一致
    expect(parallel.vectors.map((v) => Array.from(v))).toEqual(serial.vectors.map((v) => Array.from(v)));
    // 串行阶段峰值 1，并发阶段（上限 2）达到 2
    expect(maxInFlight).toBe(2);
  });

  it("默认并发下批次结果顺序仍与入参一致", async () => {
    const calls = stubEchoFetch();
    const p = createEmbeddingProvider({ ...openaiOpts, batchSize: 2 });
    const r = await p.embed(["a", "bb", "ccc"], "passage");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.batches).toBe(2);
    expect(calls[0].body.input).toEqual(["a", "bb"]);
    expect(calls[1].body.input).toEqual(["ccc"]);
  });

  it("任一批失败 → 整体失败（不返回半成品）", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        calls++;
        if (calls === 2) return jsonResponse({}, 500);
        const inputs: string[] = JSON.parse(init.body).input;
        return jsonResponse({ data: inputs.map((_, i) => ({ index: i, embedding: [1, 0] })) });
      }),
    );
    const p = createEmbeddingProvider({ ...openaiOpts, batchSize: 1, concurrency: 3 });
    const r = await p.embed(["a", "b", "c"], "passage");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("http");
  });
});

describe("EmbeddingProvider (ollama)", () => {
  it("解析 embeddings，走 /api/embed", async () => {
    const calls: Captured[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { body: string }) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return jsonResponse({ embeddings: [[1, 0], [0, 1]] });
      }),
    );
    const p = createEmbeddingProvider({ ...openaiOpts, provider: "ollama", baseUrl: "http://embed.local" });
    const r = await p.embed(["a", "b"], "passage");
    expect(r.ok).toBe(true);
    expect(calls[0].url).toBe("http://embed.local/api/embed");
  });
});

describe("EmbeddingProvider 错误处理", () => {
  it("超时返回 timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        const e = new Error("aborted");
        e.name = "AbortError";
        return Promise.reject(e);
      }),
    );
    const p = createEmbeddingProvider(openaiOpts);
    const r = await p.embed(["a"], "passage");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("timeout");
  });

  it("HTTP 错误返回 http + status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, 500)));
    const p = createEmbeddingProvider(openaiOpts);
    const r = await p.embed(["a"], "passage");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("http");
      expect(r.error.status).toBe(500);
    }
  });

  it("probe 失败不抛异常", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, 503)));
    const p = createEmbeddingProvider(openaiOpts);
    const pr = await p.probe();
    expect(pr.ok).toBe(false);
    expect(pr.detail).toContain("http");
  });

  it("配置 dim 时 probe 会校验端点维度一致性", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ data: [{ embedding: [1, 0] }] })));
    const mismatch = await createEmbeddingProvider({ ...openaiOpts, dim: 4 }).probe();
    expect(mismatch.ok).toBe(false);
    expect(mismatch.detail).toContain("dim_mismatch");

    const ok = await createEmbeddingProvider({ ...openaiOpts, dim: 2 }).probe();
    expect(ok.ok).toBe(true);
    expect(ok.dim).toBe(2);
  });
});

describe("EmbeddingProvider 响应校验与取消边界", () => {
  it("兼容完全无 index 且按输入顺序返回的响应", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({
      data: [{ embedding: [3, 0] }, { embedding: [0, 2] }],
    }));
    const r = await createEmbeddingProvider(openaiOpts).embed(["a", "b"], "passage");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.vectors.map((v) => Array.from(v))).toEqual([[1, 0], [0, 1]]);
  });

  it.each([
    { name: "重复 index", data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }] },
    { name: "负数 index", data: [{ index: -1, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }] },
    { name: "越界 index", data: [{ index: 0, embedding: [1, 0] }, { index: 2, embedding: [0, 1] }] },
    { name: "非整数 index", data: [{ index: 0.5, embedding: [1, 0] }, { index: 1, embedding: [0, 1] }] },
    { name: "混用缺失 index", data: [{ index: 0, embedding: [1, 0] }, { embedding: [0, 1] }] },
    { name: "字符串 index", data: [{ index: "0", embedding: [1, 0] }, { index: 1, embedding: [0, 1] }] },
  ])("openai 非法 index（$name）→ invalid", async ({ data }) => {
    vi.stubGlobal("fetch", async () => jsonResponse({ data }));
    const r = await createEmbeddingProvider(openaiOpts).embed(["a", "b"], "passage");
    expect(r).toMatchObject({ ok: false, error: { kind: "invalid" } });
  });

  it.each([
    { name: "字符串元素", embedding: [1, "2"] },
    { name: "null 元素", embedding: [1, null] },
    { name: "布尔元素", embedding: [true, 1] },
    { name: "零维向量", embedding: [] },
    { name: "Float32 溢出", embedding: [1, 1e300] },
  ])("openai 拒绝非法向量值（$name）", async ({ embedding }) => {
    vi.stubGlobal("fetch", async () => jsonResponse({ data: [{ index: 0, embedding }] }));
    const r = await createEmbeddingProvider(openaiOpts).embed(["a"], "passage");
    expect(r).toMatchObject({ ok: false, error: { kind: "invalid" } });
  });

  it("openai data 项为空对象/null 时返回 invalid 而不抛异常", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({ data: [null] }));
    const r = await createEmbeddingProvider(openaiOpts).embed(["a"], "passage");
    expect(r).toMatchObject({ ok: false, error: { kind: "invalid" } });
  });

  it.each([
    { name: "null 项", embeddings: [null] },
    { name: "字符串元素", embeddings: [[1, "2"]] },
    { name: "布尔元素", embeddings: [[true, 1]] },
    { name: "零维向量", embeddings: [[]] },
    { name: "Float32 溢出", embeddings: [[1, 1e300]] },
  ])("ollama 非法向量（$name）返回 invalid 而不抛异常", async ({ embeddings }) => {
    vi.stubGlobal("fetch", async () => jsonResponse({ embeddings }));
    const p = createEmbeddingProvider({ ...openaiOpts, provider: "ollama", baseUrl: "http://embed.local" });
    await expect(p.embed(["a"], "passage")).resolves.toMatchObject({
      ok: false,
      error: { kind: "invalid" },
    });
  });

  it("probe 拒绝零维响应", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({ data: [{ index: 0, embedding: [] }] }));
    const r = await createEmbeddingProvider(openaiOpts).probe();
    expect(r.ok).toBe(false);
    expect(r.dim).toBeUndefined();
    expect(r.detail).toContain("invalid");
  });

  describe.each(embeddingEndpoints)("$name 全零向量识别", ({ opts, response }) => {
    it.each(zeroVectors)("probe 拒绝$name", async ({ json }) => {
      vi.stubGlobal("fetch", async () => new Response(response(json), { status: 200 }));
      const r = await createEmbeddingProvider(opts).probe();
      expect(r).toMatchObject({ ok: false });
      expect(r.dim).toBeUndefined();
      expect(r.detail).toContain("invalid");
    });

    it.each(zeroVectors)("批量 embed 拒绝$name且不泄漏内容", async ({ json }) => {
      vi.stubGlobal("fetch", async () => new Response(response(json), { status: 200 }));
      const r = await createEmbeddingProvider(opts).embed(["secret-zero-input"], "passage");
      expect(r).toMatchObject({ ok: false, error: { kind: "invalid" } });
      expect(JSON.stringify(r)).not.toContain("secret-zero-input");
    });

    it("保留有正有负与单一非零有效向量", async () => {
      const p = createEmbeddingProvider(opts);
      vi.stubGlobal("fetch", async () => new Response(response("[3,-4,-0]"), { status: 200 }));
      const mixed = await p.embed(["a"], "passage");
      expect(mixed.ok).toBe(true);
      if (!mixed.ok) return;
      expect(mixed.dim).toBe(3);
      expect(mixed.vectors[0]![0]).toBeCloseTo(0.6, 6);
      expect(mixed.vectors[0]![1]).toBeCloseTo(-0.8, 6);
      expect(mixed.vectors[0]![2] === 0).toBe(true);

      vi.stubGlobal("fetch", async () => new Response(response("[-0,0,2]"), { status: 200 }));
      const single = await p.embed(["b"], "passage");
      expect(single.ok).toBe(true);
      if (!single.ok) return;
      expect(single.vectors[0]![0] === 0 && single.vectors[0]![1] === 0).toBe(true);
      expect(single.vectors[0]![2]).toBe(1);
    });
  });

  it("跨批维度不一致返回 dim_mismatch", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      const embedding = calls === 1 ? [1, 0] : [1, 0, 0];
      return jsonResponse({ data: [{ index: 0, embedding }] });
    });
    const p = createEmbeddingProvider({ ...openaiOpts, batchSize: 1, concurrency: 1 });
    const r = await p.embed(["a", "b"], "passage");
    expect(r).toMatchObject({ ok: false, error: { kind: "dim_mismatch" } });
  });

  it("取消后上游忽略 signal 仍立即失败、清理超时器且不发起后续批次", async () => {
    vi.useFakeTimers();
    const request = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", request);
    const controller = new AbortController();
    const p = createEmbeddingProvider({ ...openaiOpts, timeoutMs: 5000, concurrency: 1, batchSize: 1 });
    const result = p.embed(["first", "second"], "passage", controller.signal);
    controller.abort();
    await expect(result).resolves.toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时后上游忽略 signal 仍结束并清理超时器", async () => {
    vi.useFakeTimers();
    const request = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", request);
    const p = createEmbeddingProvider({ ...openaiOpts, timeoutMs: 100 });
    const result = p.embed(["a"], "passage");
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("取消后迟到的响应被拦截，取消 body 且不解析正文", async () => {
    vi.useFakeTimers();
    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; })));
    const controller = new AbortController();
    const p = createEmbeddingProvider({ ...openaiOpts, timeoutMs: 5000 });
    const result = p.embed(["secret query"], "passage", controller.signal);
    controller.abort();
    await expect(result).resolves.toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(vi.getTimerCount()).toBe(0);
    const cancel = vi.fn(async () => {});
    const text = vi.fn(async () => JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
    resolveFetch({ ok: true, status: 200, text, body: { cancel } } as unknown as Response);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(text).not.toHaveBeenCalled();
  });

  it("取消后真实悬挂 ReadableStream 被 reader 取消、释放锁并清理超时器", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":['));
      },
      cancel,
    });
    const res = new Response(stream, { status: 200 });
    vi.stubGlobal("fetch", vi.fn(async () => res));
    const controller = new AbortController();
    const p = createEmbeddingProvider({ ...openaiOpts, timeoutMs: 5000 });
    const result = p.embed(["a"], "passage", controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(res.body?.locked).toBe(true);
    controller.abort();
    await expect(result).resolves.toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(res.body?.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("超时后真实悬挂 ReadableStream 被 reader 取消并清理", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const res = new Response(new ReadableStream<Uint8Array>({
      start() {},
      cancel,
    }), { status: 200 });
    vi.stubGlobal("fetch", vi.fn(async () => res));
    const p = createEmbeddingProvider({ ...openaiOpts, timeoutMs: 100 });
    const result = p.embed(["a"], "passage");
    await vi.advanceTimersByTimeAsync(100);
    await expect(result).resolves.toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(res.body?.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("每批开始前刷新外部期限检查，到点后不再发起下一批", async () => {
    const controller = new AbortController();
    let armed = false;
    registerDeadlineCheck(controller.signal, () => {
      if (armed) controller.abort();
    });
    const request = vi.fn(async () => {
      armed = true;
      return jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] });
    });
    vi.stubGlobal("fetch", request);
    const p = createEmbeddingProvider({ ...openaiOpts, batchSize: 1, concurrency: 1 });
    const r = await p.embed(["a", "b"], "passage", controller.signal);
    expect(r).toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("请求显式设置 redirect 策略", async () => {
    const inits: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      inits.push(init);
      return jsonResponse({ data: [{ index: 0, embedding: [1, 0] }] });
    }));
    await createEmbeddingProvider(openaiOpts).embed(["a"], "passage");
    expect(inits[0]?.redirect).toBe("error");
  });

  it("拒绝重定向，不把授权文本发往重定向目标（回环）", async () => {
    let leaked = 0;
    let requested = 0;
    const target = await startLoopback((_req, res) => {
      leaked++;
      res.end("{}");
    });
    const source = await startLoopback((_req, res) => {
      requested++;
      res.writeHead(307, { Location: `${target.baseUrl}/steal` });
      res.end();
    });
    try {
      const p = createEmbeddingProvider({ ...openaiOpts, baseUrl: `${source.baseUrl}/v1`, timeoutMs: 1000 });
      const r = await p.embed(["authorized text"], "query");
      expect(r).toMatchObject({ ok: false, error: { kind: "network" } });
      expect(requested).toBe(1);
      expect(leaked).toBe(0);
    } finally {
      await stopLoopback(source.server);
      await stopLoopback(target.server);
    }
  });

  it("网络异常不向 logger 或探针泄漏路径、密钥、查询与向量正文", async () => {
    const logs: string[] = [];
    const logger = { debug: (msg: string) => logs.push(msg) } as unknown as Logger;
    const apiKey = "sk-embed-secret-N03";
    const baseUrl = "http://secret-host.internal/private/embedding";
    const query = "top-secret-query-text";
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error(`connect ${baseUrl}?key=${apiKey}&q=${query} vector=[1,2,3]`);
    }));
    const p = createEmbeddingProvider({ ...openaiOpts, baseUrl, apiKey }, logger);
    const result = await p.embed([query], "query");
    expect(result).toMatchObject({ ok: false, error: { kind: "network" } });
    const probe = await p.probe();
    expect(probe.ok).toBe(false);
    const output = JSON.stringify({ result, probe, logs });
    for (const secret of [apiKey, "secret-host", "private/embedding", query, "[1,2,3]"]) {
      expect(output).not.toContain(secret);
    }
  });
});

describe("profiles", () => {
  it("e5 内置 query/passage 前缀，bge-m3 无前缀", () => {
    expect(profileFor("multilingual-e5-small").queryPrefix).toBe("query: ");
    expect(profileFor("BAAI/bge-m3")).toEqual({ queryPrefix: "", passagePrefix: "" });
  });

  it("配置非空前缀可覆盖内置", () => {
    const p = resolvePrefixes("multilingual-e5-small", { queryPrefix: "Q: " });
    expect(p.queryPrefix).toBe("Q: ");
    expect(p.passagePrefix).toBe("passage: ");
  });

  it("e5 前缀实际拼进请求", async () => {
    const calls = stubEchoFetch();
    const p = createEmbeddingProvider({ ...openaiOpts, model: "multilingual-e5-small" });
    await p.embed(["hello"], "query");
    expect(calls[0].body.input).toEqual(["query: hello"]);
  });
});
