import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchCandidate } from "../../src/engines/provider.js";
import {
  IndexError,
  createIndexRuntime,
  type IndexRuntime,
  type PluginIndex,
} from "../../src/extensions/vector-index.js";
import {
  createEmbeddingProvider,
  type EmbeddingProvider,
} from "../../src/search/embedding/provider.js";
import { indexStoreAvailable } from "../../src/search/embedding/store.js";
import type { EmbedKind, EmbedResult } from "../../src/search/embedding/types.js";
import type { Settings } from "../../src/settings/index.js";
import { startDeadline, startTimeout, registerDeadlineCheck } from "../../src/utils/timeout.js";
import { normalize } from "../../src/utils/vector.js";
import { makeSettings } from "../helpers/settings.js";

type EmbedBehavior = (
  texts: string[],
  kind: EmbedKind,
  signal?: AbortSignal,
) => EmbedResult | Promise<EmbedResult>;

interface EmbedCall {
  texts: string[];
  kind: EmbedKind;
  signal?: AbortSignal;
}

function vectorFor(text: string, dim: number): Float32Array {
  const digest = createHash("sha256").update(text, "utf8").digest();
  const vector = new Float32Array(dim);
  for (let index = 0; index < dim; index += 1) {
    vector[index] = digest[index % digest.length]! - 127.5;
  }
  if (vector.every((value) => value === 0)) vector[0] = 1;
  return normalize(vector);
}

class TestProvider implements EmbeddingProvider {
  readonly calls: EmbedCall[] = [];
  behavior?: EmbedBehavior;

  constructor(
    readonly dimension: number,
    readonly name: string,
    readonly model: string,
  ) {}

  defaultResult(texts: string[]): EmbedResult {
    return {
      ok: true,
      vectors: texts.map((text) => vectorFor(text, this.dimension)),
      dim: this.dimension,
    };
  }

  async dim(): Promise<number> {
    return this.dimension;
  }

  async embed(texts: string[], kind: EmbedKind, signal?: AbortSignal): Promise<EmbedResult> {
    this.calls.push({ texts: [...texts], kind, signal });
    return this.behavior ? this.behavior(texts, kind, signal) : this.defaultResult(texts);
  }

  async probe(): Promise<{ ok: boolean; dim?: number; detail?: string }> {
    return { ok: true, dim: this.dimension };
  }

  passageCalls(): string[][] {
    return this.calls.filter((call) => call.kind === "passage").map((call) => call.texts);
  }

  queryCalls(): string[][] {
    return this.calls.filter((call) => call.kind === "query").map((call) => call.texts);
  }
}

const tempDirs: string[] = [];
const runtimes: IndexRuntime[] = [];
const plugins = new Map<string, unknown>([
  ["demo", {}],
  ["other", {}],
]);

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "asg-vector-index-"));
  tempDirs.push(dir);
  return join(dir, "vector-index.sqlite");
}

function embeddingConfig(overrides: Partial<Settings["embedding"]> = {}): Settings["embedding"] {
  return makeSettings({
    embedding: {
      enabled: true,
      provider: "openai",
      base_url: "http://127.0.0.1:11434/v1",
      model: "model-a",
      ...overrides,
    },
  }).embedding;
}

function makeRuntime(
  path: string,
  provider: TestProvider,
  embedding = embeddingConfig({ model: provider.model }),
): IndexRuntime {
  const runtime = createIndexRuntime({
    path,
    provider,
    dim: provider.dimension,
    embedding,
  });
  runtimes.push(runtime);
  return runtime;
}

function makeRealProvider(model: string, embedding = embeddingConfig({ model })): EmbeddingProvider {
  return createEmbeddingProvider({
    provider: "openai",
    baseUrl: embedding.base_url,
    apiKey: "",
    model,
    dim: 2,
    timeoutMs: 1_000,
    batchSize: 1,
    concurrency: 1,
    maxInputChars: embedding.max_input_chars,
    queryPrefix: embedding.query_prefix,
    passagePrefix: embedding.passage_prefix,
  });
}

function makeRealRuntime(
  path: string,
  provider: EmbeddingProvider,
  embedding = embeddingConfig({ model: provider.model }),
): IndexRuntime {
  const runtime = createIndexRuntime({ path, provider, dim: 2, embedding });
  runtimes.push(runtime);
  return runtime;
}

function mockEmbeddingFetch(requests: string[][]): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    requests.push([...body.input]);
    return Response.json({ data: [{ embedding: [1, 0] }] });
  });
}

function gate(): { promise: Promise<void>; open(): void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function createSignal(): AbortController {
  return new AbortController();
}

function bindHandle(
  runtime: IndexRuntime,
  scope = "scope-a",
  signal: AbortSignal = createSignal().signal,
): PluginIndex {
  return runtime.bind(scope, signal, plugins);
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

async function expectIndexError(promise: Promise<unknown>, pattern?: RegExp): Promise<void> {
  const error = await captureError(promise);
  expect(error).toBeInstanceOf(IndexError);
  if (pattern) expect((error as Error).message).toMatch(pattern);
}

async function expectAbort(promise: Promise<unknown>): Promise<void> {
  const error = await captureError(promise);
  expect(error).toMatchObject({ name: "AbortError" });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe.skipIf(!indexStoreAvailable())("向量索引运行层（真实存储）", () => {
  it("支持 range/ranges、按 key 整对象替换、删除与原始定位", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const handle = bindHandle(makeRuntime(tempDb(), provider));
    await handle.put({
      ref: "demo@item=1",
      key: "item:1",
      version: "v1",
      text: "第一行\n第二行\r\n第三行",
      ranges: [[0, 0], [1, 2]],
    });

    const hits = await handle.search("第一行", 10);
    expect(hits.length).toBeGreaterThanOrEqual(1);
    const first = hits.find((hit) => hit.range[0] === 0);
    expect(first).toMatchObject({
      ref: "demo@item=1",
      key: "item:1",
      version: "v1",
      text: "第一行",
      range: [0, 0],
    });
    expect(first?.similarity).toBeGreaterThan(0.99);
    expect(first).not.toHaveProperty("hash");
    const crossLine = hits.find((hit) => hit.range[0] === 1);
    expect(crossLine).toMatchObject({ text: "第二行\r\n第三行", range: [1, 2] });

    await handle.put({
      ref: "demo@item=2",
      key: "item:1",
      version: "v2",
      text: "替换文本",
    });
    const replaced = await handle.search("第一行", 10);
    expect(replaced.length).toBeGreaterThan(0);
    expect(replaced.every((hit) => hit.ref === "demo@item=2" && hit.version === "v2")).toBe(true);
    expect((await handle.search("替换文本", 1)).length).toBe(1);
    await handle.delete("item:1");
    expect(await handle.search("替换文本", 10)).toEqual([]);

    await handle.put({ ref: "demo@lines", text: "甲\n\n乙" });
    const lineHit = (await handle.search("乙", 10))[0];
    expect(lineHit).toMatchObject({ ref: "demo@lines", text: "乙", range: [2, 2] });
    await handle.put({ ref: "demo@slice", text: "片段", range: [40, 50] });
    expect((await handle.search("片段", 10))[0]).toMatchObject({ range: [40, 50], text: "片段" });
    await handle.delete("demo@lines");
    expect((await handle.search("乙", 10)).some((hit) => hit.ref === "demo@lines")).toBe(false);
  });

  it("空分段更新清除该身份的命中，不嵌入未选中的正文或删除其他对象共用的向量", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const handle = bindHandle(makeRuntime(tempDb(), provider));
    const shared = { ref: "demo@other", text: "共同正文" };
    await handle.put(shared);
    await handle.put({ ref: "demo@object", text: "共同正文\n独有正文" });
    provider.calls.length = 0;
    await handle.put({ ref: "demo@object", version: "v2", text: "不应发往模型", ranges: [] });
    expect(await handle.search("共同正文", 5)).toEqual([expect.objectContaining(shared)]);
    await handle.put(shared);
    expect(provider.passageCalls()).toEqual([]);
  });

  it("SHA256 正文去重覆盖单批与 DB，重启后仍可查", async () => {
    const path = tempDb();
    const provider = new TestProvider(4, "fake", "model-a");
    const firstRuntime = makeRuntime(path, provider);
    const handle = bindHandle(firstRuntime);
    await handle.put({ ref: "demo@dup1", text: "same\nsame" });
    expect(provider.passageCalls()).toEqual([["same"]]);

    const dupHits = await handle.search("same", 10);
    expect(dupHits.map((hit) => hit.range).sort()).toEqual([[0, 0], [1, 1]]);

    provider.calls.length = 0;
    await handle.put({ ref: "demo@dup2", text: "same" });
    expect(provider.calls).toEqual([]);
    expect((await handle.search("same", 10)).filter((hit) => hit.text === "same").length).toBe(3);
    expect(provider.queryCalls()).toEqual([["same"]]);

    provider.calls.length = 0;
    await handle.put({ ref: "demo@multi", text: "alpha\nbeta" });
    expect(provider.passageCalls()).toEqual([["alpha", "beta"]]);

    firstRuntime.close();
    const reopened = bindHandle(makeRuntime(path, provider));
    provider.calls.length = 0;
    const persisted = await reopened.search("same", 10);
    expect(persisted.filter((hit) => hit.text === "same").length).toBe(3);
    expect(provider.passageCalls()).toEqual([]);
    expect(provider.queryCalls()).toEqual([["same"]]);
  });

  it("拒绝非法输入、NUL 与无效 ref，错误脱敏且失败更新保留旧值", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const handle = bindHandle(makeRuntime(tempDb(), provider));
    await expectIndexError(handle.put({ ref: "demo@item=1", text: "bad\0text" }), /NUL/);
    await expectIndexError(handle.put({ ref: "web@https://a.test/a\0b", text: "x" }), /NUL/);
    await expectIndexError(handle.put({ ref: "demo@item=1", text: "x", key: "k\0" }), /NUL/);
    await expectIndexError(handle.put({ ref: "demo@item=1", text: "x", version: "v\0" }), /NUL/);
    await expectIndexError(handle.put({ ref: "bad", text: "x" }), /索引引用/);
    await expectIndexError(handle.put({ ref: "missing@item=1", text: "x" }), /未注册/);
    await expectIndexError(handle.put({ ref: "web@javascript:alert(1)", text: "x" }), /http/);
    await expectIndexError(handle.put({ ref: "file@abc", text: "x" }), /文件地址/);
    await expectIndexError(
      handle.put({
        ref: "demo@item=1",
        text: "x",
        range: [0, 0],
        ranges: [[0, 0]],
      } as unknown as SearchCandidate),
      /ranges/,
    );
    await expectIndexError(
      handle.put({ ref: "demo@item=1", text: "a\nb", ranges: [[0, 1], [1, 1]] }),
      /乱序/,
    );
    await expectIndexError(
      handle.put({ ref: "demo@item=1", text: "a", ranges: [[0, 1]] }),
      /越界/,
    );
    await expectIndexError(handle.search("  ", 1));
    await expectIndexError(handle.search("bad\0query", 1), /NUL/);
    for (const limit of [0, 1001, 1.5, Number.NaN]) {
      await expectIndexError(handle.search("ok", limit), /1 到 1000/);
    }
    await expectIndexError(handle.delete(""), /不能为空/);
    await expectIndexError(handle.delete("x\0y"), /NUL/);

    await handle.put({ ref: "demo@old", version: "v1", text: "old-content" });
    provider.behavior = (texts, kind) => {
      if (kind === "passage" && texts.some((text) => text.includes("bad"))) {
        return { ok: false, error: { kind: "network", message: "SECRET-UPSTREAM" } };
      }
      return provider.defaultResult(texts);
    };
    await expectIndexError(handle.put({ ref: "demo@old", version: "v2", text: "bad-new" }));
    const stillOld = await handle.search("old-content", 10);
    expect(stillOld[0]).toMatchObject({ ref: "demo@old", version: "v1", text: "old-content" });

    provider.behavior = (texts, kind) => {
      if (kind === "passage") {
        return { ok: true, vectors: texts.map(() => new Float32Array(4)), dim: 4 };
      }
      return provider.defaultResult(texts);
    };
    await expectIndexError(handle.put({ ref: "demo@old", version: "v3", text: "zero-vector" }), /向量/);
    provider.behavior = (texts, kind) => {
      if (kind === "passage") {
        return { ok: true, vectors: texts.map(() => normalize(new Float32Array([NaN, 1, 0, 0]))), dim: 4 };
      }
      return provider.defaultResult(texts);
    };
    await expectIndexError(handle.put({ ref: "demo@old", version: "v4", text: "nan-vector" }), /向量/);
    provider.behavior = (texts, kind) => {
      if (kind === "passage") {
        return { ok: true, vectors: texts.map(() => new Float32Array(3)), dim: 4 };
      }
      return provider.defaultResult(texts);
    };
    await expectIndexError(handle.put({ ref: "demo@old", version: "v5", text: "wrong-dim" }), /向量/);
    provider.behavior = undefined;
    expect((await handle.search("old-content", 10))[0]).toMatchObject({ version: "v1" });

    provider.behavior = () => ({ ok: false, error: { kind: "network", message: "SECRET-UPSTREAM" } });
    const failed = await captureError(handle.search("secret", 1));
    expect(failed).toBeInstanceOf(IndexError);
    expect((failed as Error).message).not.toContain("SECRET");
  });

  it("并发相同提交单飞，首个等待者中止不影响其他等待者", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(tempDb(), provider);
    const started = gate();
    const release = gate();
    provider.behavior = async (texts) => {
      if (texts.some((text) => text.includes("gated"))) {
        started.open();
        await release.promise;
      }
      return provider.defaultResult(texts);
    };
    const controllerA = createSignal();
    const controllerB = createSignal();
    const handleA = bindHandle(runtime, "scope-a", controllerA.signal);
    const handleB = bindHandle(runtime, "scope-a", controllerB.signal);
    const candidate: SearchCandidate = { ref: "demo@gated", text: "gated-shared" };

    const first = handleA.put(candidate);
    const second = handleB.put(candidate);
    await started.promise;
    expect(provider.passageCalls()).toEqual([["gated-shared"]]);
    controllerA.abort();
    await expectAbort(first);
    release.open();
    await expect(second).resolves.toBeUndefined();
    expect(provider.passageCalls()).toEqual([["gated-shared"]]);
    expect((await handleB.search("gated-shared", 10))[0]).toMatchObject({ ref: "demo@gated" });

    const startedLate = gate();
    const releaseLate = gate();
    provider.behavior = async (texts) => {
      if (texts.some((text) => text.includes("gated-late"))) {
        startedLate.open();
        await releaseLate.promise;
      }
      return provider.defaultResult(texts);
    };
    const controllerC = createSignal();
    const controllerD = createSignal();
    const handleC = bindHandle(runtime, "scope-a", controllerC.signal);
    const handleD = bindHandle(runtime, "scope-a", controllerD.signal);
    const lateCandidate: SearchCandidate = { ref: "demo@gated-late", text: "gated-late" };
    const third = handleC.put(lateCandidate);
    const fourth = handleD.put(lateCandidate);
    await startedLate.promise;
    controllerC.abort();
    controllerD.abort();
    await expectAbort(third);
    await expectAbort(fourth);
    releaseLate.open();
    await flushMicrotasks();
    const lateHits = await handleB.search("gated-late", 10);
    expect(lateHits.some((hit) => hit.ref === "demo@gated-late")).toBe(false);
  });

  it("删除后迟到写被拒绝，取消、虚拟时钟与关闭均不写入", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(tempDb(), provider);
    const started = gate();
    const release = gate();
    provider.behavior = async (texts) => {
      if (texts.some((text) => text.includes("late-delete"))) {
        started.open();
        await release.promise;
      }
      return provider.defaultResult(texts);
    };
    const handle = bindHandle(runtime);
    const pending = handle.put({ ref: "demo@late-delete", text: "late-delete" });
    await started.promise;
    await handle.delete("demo@late-delete");
    release.open();
    await expectIndexError(pending, /失效/);
    expect(await handle.search("late-delete", 10)).toEqual([]);

    const clockStarted = gate();
    const clockRelease = gate();
    provider.behavior = async (texts) => {
      if (texts.some((text) => text.includes("clock-write"))) {
        clockStarted.open();
        await clockRelease.promise;
      }
      return provider.defaultResult(texts);
    };
    vi.useFakeTimers();
    const clockRuntime = makeRuntime(tempDb(), provider);
    const deadline = startDeadline(1_000);
    const clockHandle = bindHandle(clockRuntime, "scope-clock", deadline.signal);
    const clockPending = clockHandle.put({ ref: "demo@clock", text: "clock-write" });
    await clockStarted.promise;
    vi.advanceTimersByTime(1_000);
    await expectAbort(clockPending);
    clockRelease.open();
    deadline.dispose();
    await flushMicrotasks();
    expect(await bindHandle(clockRuntime, "scope-clock").search("clock-write", 10)).toEqual([]);

    const closeStarted = gate();
    const closeRelease = gate();
    provider.behavior = async (texts) => {
      if (texts.some((text) => text.includes("closing-write"))) {
        closeStarted.open();
        await closeRelease.promise;
      }
      return provider.defaultResult(texts);
    };
    const closePath = tempDb();
    const closingRuntime = makeRuntime(closePath, provider);
    const closingHandle = bindHandle(closingRuntime, "scope-close");
    const closingPending = closingHandle.put({ ref: "demo@closing", text: "closing-write" });
    await closeStarted.promise;
    closingRuntime.close();
    await expectAbort(closingPending);
    closeRelease.open();
    await flushMicrotasks();
    await expectIndexError(closingHandle.search("closing-write", 10), /已关闭/);
    const afterClose = closingRuntime.bind("scope-close", createSignal().signal, plugins);
    expect(afterClose).toBeDefined();
    await expectIndexError(afterClose.search("closing-write", 10), /已关闭/);
    await expectIndexError(afterClose.put({ ref: "demo@closed", text: "x" }), /已关闭/);
    await expectIndexError(afterClose.delete("demo@closed"), /已关闭/);
  });

  it("ServiceSignal 每次调用重新取信号，bind 不捕获，关闭后异步拒绝", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(tempDb(), provider);
    let calls = 0;
    let active = createSignal();
    const serviceSignal = () => {
      calls += 1;
      return active.signal;
    };
    const handle = runtime.bind("scope-a", serviceSignal, plugins);
    expect(calls).toBe(0);
    await handle.put({ ref: "demo@sig", text: "signal-one" });
    expect(calls).toBe(1);
    active.abort();
    await expectAbort(handle.search("signal-one", 10));
    expect(calls).toBe(2);
    active = createSignal();
    const hits = await handle.search("signal-one", 10);
    expect(calls).toBe(3);
    expect(hits[0]).toMatchObject({ ref: "demo@sig" });

    runtime.close();
    const late = runtime.bind("scope-a", serviceSignal, plugins);
    expect(calls).toBe(3);
    const pending = late.put({ ref: "demo@sig2", text: "signal-two" });
    expect(pending).toBeInstanceOf(Promise);
    await expectIndexError(pending, /已关闭/);
  });

  it("在途 put(A) 经 delete 后同内容新提交不合并旧任务", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(tempDb(), provider);
    const started = gate();
    const release = gate();
    let first = true;
    provider.behavior = async (texts) => {
      if (texts.includes("same-a") && first) {
        first = false;
        started.open();
        await release.promise;
      }
      return provider.defaultResult(texts);
    };
    const handle = bindHandle(runtime);
    const candidate: SearchCandidate = {
      ref: "demo@same",
      key: "k",
      version: "v1",
      text: "same-a",
    };
    const oldPut = handle.put(candidate);
    await started.promise;
    await handle.delete("k");
    await expectIndexError(oldPut, /失效/);
    await expect(handle.put(candidate)).resolves.toBeUndefined();
    await handle.put({ ...candidate, version: "v2" });
    release.open();
    await flushMicrotasks();
    const hits = await handle.search("same-a", 10);
    expect(hits[0]).toMatchObject({
      ref: "demo@same",
      key: "k",
      version: "v2",
      text: "same-a",
    });
  });

  it("在途 put(A) 经 put(B) 后再提交 A 不等待旧任务", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(tempDb(), provider);
    const started = gate();
    const release = gate();
    let first = true;
    provider.behavior = async (texts) => {
      if (texts.includes("cycle-a") && first) {
        first = false;
        started.open();
        await release.promise;
      }
      return provider.defaultResult(texts);
    };
    const handle = bindHandle(runtime);
    const candidate: SearchCandidate = {
      ref: "demo@cycle",
      key: "cycle-key",
      version: "v1",
      text: "cycle-a",
    };
    const oldA = handle.put(candidate);
    await started.promise;
    await expect(
      handle.put({ ...candidate, text: "cycle-b" }),
    ).resolves.toBeUndefined();
    await expectIndexError(oldA, /失效/);
    await expect(handle.put(candidate)).resolves.toBeUndefined();
    release.open();
    await flushMicrotasks();
    const hits = await handle.search("cycle-a", 10);
    expect(hits[0]).toMatchObject({
      ref: "demo@cycle",
      key: "cycle-key",
      version: "v1",
      text: "cycle-a",
    });
  });

  it("旧等待者期限在合并前刷新，过期后新等待者不复活旧任务", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(tempDb(), provider);
    const started = gate();
    const release = gate();
    let first = true;
    provider.behavior = async (texts) => {
      if (texts.includes("stale-waiter") && first) {
        first = false;
        started.open();
        await release.promise;
      }
      return provider.defaultResult(texts);
    };
    const controller = createSignal();
    let expired = false;
    registerDeadlineCheck(controller.signal, () => {
      if (expired) controller.abort();
    });
    const candidate: SearchCandidate = { ref: "demo@waiter", text: "stale-waiter" };
    const oldPut = bindHandle(runtime, "scope-a", controller.signal).put(candidate);
    await started.promise;
    expired = true;
    const freshPut = bindHandle(runtime).put(candidate);
    await expectAbort(oldPut);
    await expect(freshPut).resolves.toBeUndefined();
    release.open();
    await flushMicrotasks();
    const hits = await bindHandle(runtime).search("stale-waiter", 10);
    expect(hits[0]).toMatchObject({ ref: "demo@waiter", text: "stale-waiter" });
  });

  it("跨运行期失效后再次提交同内容可成功", async () => {
    const path = tempDb();
    const providerA = new TestProvider(4, "fake", "model-a");
    const runtimeA = makeRuntime(path, providerA);
    const started = gate();
    const release = gate();
    let first = true;
    providerA.behavior = async (texts) => {
      if (texts.includes("cross-a") && first) {
        first = false;
        started.open();
        await release.promise;
      }
      return providerA.defaultResult(texts);
    };
    const handleA = bindHandle(runtimeA);
    const candidate: SearchCandidate = {
      ref: "demo@cross",
      key: "cross-key",
      version: "v1",
      text: "cross-a",
    };
    const oldPut = handleA.put(candidate);
    await started.promise;
    const runtimeB = makeRuntime(path, new TestProvider(4, "fake", "model-a"));
    await bindHandle(runtimeB).delete("cross-key");
    release.open();
    await expectIndexError(oldPut, /失效/);
    await expect(handleA.put(candidate)).resolves.toBeUndefined();
    const hits = await handleA.search("cross-a", 10);
    expect(hits[0]).toMatchObject({
      ref: "demo@cross",
      key: "cross-key",
      version: "v1",
      text: "cross-a",
    });
  });

  it("更新失败后切换模型仍按已提交正文重建，删除与存储失败不被吞掉", async () => {
    const path = tempDb();
    const providerA = new TestProvider(4, "fake", "model-a");
    const runtimeA = makeRuntime(path, providerA);
    const handleA = bindHandle(runtimeA);
    await handleA.put({
      ref: "demo@kept",
      key: "kept-key",
      version: "v1",
      text: "kept-old",
    });
    providerA.behavior = (texts, kind) => {
      if (kind === "passage" && texts.some((text) => text.includes("failed-new"))) {
        return { ok: false, error: { kind: "network", message: "fail" } };
      }
      return providerA.defaultResult(texts);
    };
    await expectIndexError(
      handleA.put({ ref: "demo@kept", key: "kept-key", version: "v2", text: "failed-new" }),
    );
    runtimeA.close();

    const providerB = new TestProvider(4, "fake", "model-b");
    const runtimeB = makeRuntime(path, providerB);
    const hits = await bindHandle(runtimeB).search("kept-old", 5);
    expect(providerB.passageCalls()).toEqual([["kept-old"]]);
    expect(hits[0]).toMatchObject({
      ref: "demo@kept",
      key: "kept-key",
      version: "v1",
      text: "kept-old",
    });
    runtimeB.close();

    const deletePath = tempDb();
    const providerDeleteOld = new TestProvider(4, "fake", "model-a");
    const deleteRuntimeOld = makeRuntime(deletePath, providerDeleteOld);
    await bindHandle(deleteRuntimeOld).put({ ref: "demo@gone", key: "gone-key", text: "gone-text" });
    deleteRuntimeOld.close();
    const gateStart = gate();
    const gateRelease = gate();
    const providerDeleteNew = new TestProvider(4, "fake", "model-b");
    providerDeleteNew.behavior = async (texts) => {
      if (texts.some((text) => text.includes("gone-text"))) {
        gateStart.open();
        await gateRelease.promise;
      }
      return providerDeleteNew.defaultResult(texts);
    };
    const deleteRuntimeNew = makeRuntime(deletePath, providerDeleteNew);
    const deleteHandle = bindHandle(deleteRuntimeNew);
    const deleteSearch = deleteHandle.search("gone-text", 5);
    await gateStart.promise;
    await deleteHandle.delete("gone-key");
    gateRelease.open();
    expect(await deleteSearch).toEqual([]);
    deleteRuntimeNew.close();

    const failPath = tempDb();
    const providerFailOld = new TestProvider(4, "fake", "model-a");
    const failRuntimeOld = makeRuntime(failPath, providerFailOld);
    await bindHandle(failRuntimeOld).put({ ref: "demo@fail", key: "fail-key", text: "fail-text" });
    failRuntimeOld.close();
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const raw = new DatabaseSync(failPath);
    try {
      raw.exec(`
        CREATE TRIGGER fail_rebuild BEFORE INSERT ON index_vectors
        BEGIN SELECT RAISE(ABORT, 'boom'); END
      `);
      const providerFailNew = new TestProvider(4, "fake", "model-b");
      const failRuntimeNew = makeRuntime(failPath, providerFailNew);
      await expectIndexError(bindHandle(failRuntimeNew).search("fail-text", 5), /存储操作失败/);
    } finally {
      raw.close();
    }
  });

  it("同步跨期在事务 guard 内回滚，旧索引保持可查", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(tempDb(), provider);
    await bindHandle(runtime).put({ ref: "demo@keep", text: "keep-me" });

    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { StatementSync } = process.getBuiltinModule("node:sqlite");
    const originalRun = StatementSync.prototype.run;
    let triggered = false;
    // 真实写入后模拟同步耗时，事务必须在 COMMIT 前回滚。
    const spy = vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (
      this: import("node:sqlite").StatementSync,
      ...args: Parameters<typeof originalRun>
    ) {
      const result = originalRun.apply(this, args);
      const sql = this.sourceSQL;
      const target =
        sql.includes("INSERT INTO index_state") || sql.includes("DELETE FROM index_segments");
      if (!triggered && target) {
        triggered = true;
        now.mockReturnValue(550);
      }
      return result;
    });
    const deadline = startDeadline(500);
    const handle = bindHandle(runtime, "scope-a", deadline.signal);
    try {
      await expectAbort(handle.delete("demo@keep"));
    } finally {
      deadline.dispose();
      spy.mockRestore();
      now.mockRestore();
    }
    expect(triggered).toBe(true);
    const hits = await bindHandle(runtime).search("keep-me", 10);
    expect(hits[0]).toMatchObject({ ref: "demo@keep", text: "keep-me" });

    vi.useFakeTimers();
    const timeout = startTimeout(10);
    const timeoutHandle = bindHandle(runtime, "scope-a", timeout.signal);
    vi.advanceTimersByTime(10);
    await expectAbort(timeoutHandle.search("keep-me", 1));
    timeout.dispose();
  });

  it("按作用域过滤并限制返回条数", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(tempDb(), provider);
    const handleA = bindHandle(runtime, "scope-a");
    const handleB = bindHandle(runtime, "scope-b");
    await handleA.put({ ref: "demo@one", text: "alpha one" });
    await handleA.put({ ref: "demo@two", text: "alpha two" });
    await handleA.put({ ref: "demo@three", text: "alpha three" });

    expect((await handleA.search("alpha one", 10)).length).toBe(3);
    expect(await handleB.search("alpha one", 10)).toEqual([]);
    await handleB.delete("demo@one");
    expect((await handleA.search("alpha one", 10)).some((hit) => hit.ref === "demo@one")).toBe(true);
    expect((await handleA.search("alpha one", 2)).length).toBe(2);
    expect((await handleA.search("alpha one", 1)).length).toBe(1);
  });

  it("模型切换后仅在显式 search 时按保存正文重建，且旧重建不覆盖新提交", async () => {
    const path = tempDb();
    const providerA = new TestProvider(4, "fake", "model-a");
    const runtimeA = makeRuntime(path, providerA);
    await bindHandle(runtimeA).put({
      ref: "demo@old",
      key: "k",
      version: "v1",
      text: "旧内容",
    });
    runtimeA.close();

    const providerB = new TestProvider(4, "fake", "model-b");
    const runtimeB = makeRuntime(path, providerB);
    const handleB = bindHandle(runtimeB, "scope-a");
    expect(providerB.passageCalls()).toEqual([]);
    const hits = await handleB.search("旧内容", 5);
    expect(providerB.passageCalls()).toEqual([["旧内容"]]);
    expect(providerB.queryCalls()).toEqual([["旧内容"]]);
    expect(hits[0]).toMatchObject({
      ref: "demo@old",
      key: "k",
      version: "v1",
      text: "旧内容",
      range: [0, 0],
    });
    runtimeB.close();

    const path2 = tempDb();
    const providerOld = new TestProvider(4, "fake", "model-old");
    const runtimeOld = makeRuntime(path2, providerOld);
    await bindHandle(runtimeOld).put({
      ref: "demo@old",
      key: "k",
      version: "v1",
      text: "旧版本",
    });
    runtimeOld.close();

    const gateStart = gate();
    const gateRelease = gate();
    const providerC = new TestProvider(4, "fake", "model-c");
    providerC.behavior = async (texts) => {
      if (texts.some((text) => text.includes("旧版本"))) {
        gateStart.open();
        await gateRelease.promise;
      }
      return providerC.defaultResult(texts);
    };
    const runtimeC = makeRuntime(path2, providerC);
    const controller = createSignal();
    const handleC = bindHandle(runtimeC, "scope-a", controller.signal);
    const rebuildSearch = handleC.search("新版本", 5);
    const newPut = handleC.put({
      ref: "demo@old",
      key: "k",
      version: "v2",
      text: "新版本",
    });
    await gateStart.promise;
    await newPut;
    gateRelease.open();
    const rebuiltHits = await rebuildSearch;
    expect(rebuiltHits[0]).toMatchObject({
      ref: "demo@old",
      key: "k",
      version: "v2",
      text: "新版本",
      range: [0, 0],
    });
    expect(rebuiltHits.some((hit) => hit.text === "旧版本")).toBe(false);
  });

  it.each([
    ["query_prefix", { query_prefix: "query: " }, 4],
    ["passage_prefix", { passage_prefix: "passage: " }, 4],
    ["max_input_chars", { max_input_chars: 200 }, 4],
    ["base_url", { base_url: "http://127.0.0.1:11435/v1" }, 4],
    ["实际维度", {}, 8],
  ] as const)(
    "仅变更 %s 时切换命名空间，按保存正文与位置重建且不重复嵌入",
    async (_field, changed, nextDim) => {
      const path = tempDb();
      const base = { model: "model-a", max_input_chars: 100 };
      const runtimeA = makeRuntime(path, new TestProvider(4, "fake", "model-a"), embeddingConfig(base));
      await bindHandle(runtimeA).put({
        ref: "demo@cfg",
        key: "cfg",
        version: "v1",
        text: "配置内容",
        range: [3, 5],
      });
      runtimeA.close();

      const providerB = new TestProvider(nextDim, "fake", "model-a");
      const runtimeB = makeRuntime(path, providerB, embeddingConfig({ ...base, ...changed }));
      const handleB = bindHandle(runtimeB);
      const first = await handleB.search("配置内容", 5);
      expect(providerB.passageCalls()).toEqual([["配置内容"]]);
      expect(first[0]).toMatchObject({
        ref: "demo@cfg",
        key: "cfg",
        version: "v1",
        text: "配置内容",
        range: [3, 5],
      });

      const second = await handleB.search("配置内容", 5);
      expect(providerB.passageCalls()).toEqual([["配置内容"]]);
      expect(providerB.queryCalls()).toEqual([["配置内容"], ["配置内容"]]);
      expect(second[0]).toMatchObject({
        ref: "demo@cfg",
        key: "cfg",
        version: "v1",
        text: "配置内容",
        range: [3, 5],
      });
    },
  );

  it("跨运行期删除后在途同内容提交不复用失效旧任务", async () => {
    const path = tempDb();
    const providerA = new TestProvider(4, "fake", "model-a");
    const runtimeA = makeRuntime(path, providerA);
    const started = gate();
    const release = gate();
    let first = true;
    providerA.behavior = async (texts) => {
      if (texts.includes("cross-join") && first) {
        first = false;
        started.open();
        await release.promise;
      }
      return providerA.defaultResult(texts);
    };
    const handleA = bindHandle(runtimeA);
    const candidate: SearchCandidate = {
      ref: "demo@cross-join",
      key: "cross-join-key",
      version: "v1",
      text: "cross-join",
    };
    const oldPut = handleA.put(candidate);
    await started.promise;
    const runtimeB = makeRuntime(path, new TestProvider(4, "fake", "model-a"));
    await bindHandle(runtimeB).delete("cross-join-key");

    await expect(handleA.put(candidate)).resolves.toBeUndefined();
    await expectIndexError(oldPut, /失效/);
    release.open();
    await flushMicrotasks();
    const hits = await handleA.search("cross-join", 10);
    expect(hits[0]).toMatchObject({
      ref: "demo@cross-join",
      key: "cross-join-key",
      version: "v1",
      text: "cross-join",
    });
  });

  it("同运行期后发不同内容 reserve 失败不废弃有效在途写", async () => {
    const path = tempDb();
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(path, provider);
    const started = gate();
    const release = gate();
    let first = true;
    provider.behavior = async (texts) => {
      if (texts.includes("keep-old") && first) {
        first = false;
        started.open();
        await release.promise;
      }
      return provider.defaultResult(texts);
    };
    const handle = bindHandle(runtime);
    const oldPut = handle.put({
      ref: "demo@reserve",
      key: "reserve-key",
      version: "v1",
      text: "keep-old",
    });
    await started.promise;

    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const raw = new DatabaseSync(path);
    raw.exec(`
      CREATE TRIGGER fail_reserve BEFORE UPDATE OF generation ON index_state
      BEGIN SELECT RAISE(ABORT, 'reserve boom'); END
    `);
    try {
      await expectIndexError(
        handle.put({
          ref: "demo@reserve",
          key: "reserve-key",
          version: "v2",
          text: "replace-new",
        }),
        /存储操作失败/,
      );
    } finally {
      raw.exec("DROP TRIGGER fail_reserve");
      raw.close();
    }
    expect(provider.passageCalls()).toEqual([["keep-old"]]);
    release.open();
    await expect(oldPut).resolves.toBeUndefined();
    const hits = await handle.search("keep-old", 5);
    expect(hits[0]).toMatchObject({
      ref: "demo@reserve",
      key: "reserve-key",
      version: "v1",
      text: "keep-old",
    });
  });

  it("预取消与同步跨期在 embedding 出站前复核", async () => {
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(tempDb(), provider);
    const controller = createSignal();
    let armed = false;
    registerDeadlineCheck(controller.signal, () => {
      if (armed) controller.abort();
    });
    const handle = bindHandle(runtime, "scope-a", controller.signal);
    const pending = handle.put({ ref: "demo@unauth", key: "unauth", text: "SECRET-PASSAGE" });
    armed = true;
    await expectAbort(pending);
    expect(provider.calls).toEqual([]);

    const pre = createSignal();
    pre.abort();
    const preHandle = bindHandle(runtime, "scope-a", pre.signal);
    await expectAbort(preHandle.put({ ref: "demo@pre", text: "SECRET-PRE" }));
    await expectAbort(preHandle.search("SECRET-QUERY", 1));
    expect(provider.calls).toEqual([]);

    await bindHandle(runtime).put({ ref: "demo@visible", text: "visible" });
    provider.calls.length = 0;
    const searchController = createSignal();
    let searchArmed = false;
    registerDeadlineCheck(searchController.signal, () => {
      if (searchArmed) searchController.abort();
    });
    const searchHandle = bindHandle(runtime, "scope-a", searchController.signal);
    const searching = searchHandle.search("SECRET-SEARCH", 5);
    searchArmed = true;
    await expectAbort(searching);
    expect(provider.calls).toEqual([]);
  });

  it("跨批次期限在真实 embedding 每批出站前生效，仅发出首批", async () => {
    const requests: string[][] = [];
    mockEmbeddingFetch(requests);
    const runtime = makeRealRuntime(tempDb(), makeRealProvider("model-a"));
    const controller = createSignal();
    registerDeadlineCheck(controller.signal, () => {
      if (requests.length > 0) controller.abort();
    });
    const handle = runtime.bind("scope-a", controller.signal, plugins);
    await expectAbort(handle.put({ ref: "demo@batch", text: "line1\nline2\nline3" }));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toHaveLength(1);
    expect(requests[0]![0]).toContain("line1");
  });

  it("跨批次刷新单个等待者取消时仍继续有效等待者的批次", async () => {
    const requests: string[][] = [];
    mockEmbeddingFetch(requests);
    const runtime = makeRealRuntime(tempDb(), makeRealProvider("model-a"));
    const controllerA = createSignal();
    registerDeadlineCheck(controllerA.signal, () => {
      if (requests.length > 0) controllerA.abort();
    });
    const handleA = bindHandle(runtime, "scope-a", controllerA.signal);
    const handleB = bindHandle(runtime, "scope-a");
    const candidate: SearchCandidate = {
      ref: "demo@shared-waiter",
      key: "shared-waiter",
      text: "line1\nline2\nline3",
    };
    const first = handleA.put(candidate);
    const second = handleB.put(candidate);
    const [firstError, secondValue] = await Promise.all([captureError(first), second]);
    expect(firstError).toMatchObject({ name: "AbortError" });
    expect(secondValue).toBeUndefined();
    expect(requests).toHaveLength(3);
  });

  it("model 切换重建遇跨批次期限时在出站下一批前中止", async () => {
    const path = tempDb();
    const oldRuntime = makeRuntime(
      path,
      new TestProvider(2, "fake", "model-old"),
      embeddingConfig({ model: "model-old" }),
    );
    await bindHandle(oldRuntime).put({
      ref: "demo@rebuild-batch",
      key: "rebuild-batch",
      version: "v1",
      text: "line1\nline2\nline3",
    });
    oldRuntime.close();

    const requests: string[][] = [];
    mockEmbeddingFetch(requests);
    const runtime = makeRealRuntime(path, makeRealProvider("model-new"), embeddingConfig({ model: "model-new" }));
    const controller = createSignal();
    registerDeadlineCheck(controller.signal, () => {
      if (requests.length > 0) controller.abort();
    });
    const handle = runtime.bind("scope-a", controller.signal, plugins);
    await expectAbort(handle.search("query", 5));
    expect(requests).toHaveLength(1);
    expect(requests[0]).toHaveLength(1);
  });

  it("score 不入库，相同内容不同分段位置持久且 KNN 真实有序", async () => {
    const path = tempDb();
    const provider = new TestProvider(4, "fake", "model-a");
    const runtime = makeRuntime(path, provider);
    const handle = bindHandle(runtime);
    await handle.put({
      ref: "demo@pos",
      key: "pos",
      version: "v1",
      text: "same\nsame",
      ranges: [[0, 0], [1, 1]],
      score: 0.9,
    });
    expect(provider.passageCalls()).toEqual([["same"]]);
    provider.calls.length = 0;
    await handle.put({
      ref: "demo@pos",
      key: "pos",
      version: "v1",
      text: "same\nsame",
      ranges: [[0, 0], [1, 1]],
      score: 0.1,
    });
    expect(provider.calls).toEqual([]);
    await handle.put({ ref: "demo@other", key: "other", version: "v1", text: "different" });

    provider.calls.length = 0;
    const hits = await handle.search("same", 10);
    expect(hits.slice(0, 2).map((hit) => hit.range)).toEqual([[0, 0], [1, 1]]);
    expect(hits[2]).toMatchObject({ ref: "demo@other", text: "different" });
    expect(hits[0]!.similarity).toBeCloseTo(1, 5);
    expect(hits[0]!.similarity).toBeGreaterThanOrEqual(hits[1]!.similarity);
    expect(hits[1]!.similarity).toBeGreaterThanOrEqual(hits[2]!.similarity);
    for (const hit of hits.slice(0, 2)) {
      expect(hit).not.toHaveProperty("score");
      expect(hit).not.toHaveProperty("hash");
    }
    expect(provider.queryCalls()).toEqual([["same"]]);

    runtime.close();
    const reopenedProvider = new TestProvider(4, "fake", "model-a");
    const persisted = await bindHandle(makeRuntime(path, reopenedProvider)).search("same", 10);
    expect(persisted.slice(0, 2).map((hit) => hit.range)).toEqual([[0, 0], [1, 1]]);
    expect(reopenedProvider.passageCalls()).toEqual([]);
  });
});
