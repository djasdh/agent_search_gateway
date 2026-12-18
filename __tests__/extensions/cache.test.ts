import { AsyncResource } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCacheRuntime, type CacheRuntime, type PluginCache } from "../../src/extensions/cache.js";
import { cacheStoreAvailable, createCacheStore, type CacheStore } from "../../src/extensions/cache-store.js";

const CACHE = { name: "CacheError" };
const CLOSED = { name: "CacheError", message: /关闭/ };
const freshSignal = () => new AbortController().signal;
const expectAborted = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ name: "AbortError" });
const expectCacheError = (p: Promise<unknown>) => expect(p).rejects.toMatchObject(CACHE);
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const runtimes: CacheRuntime[] = [];

function memoryStore(): CacheStore {
  return createCacheStore({ path: ":memory:", maxBytes: 1_000_000, maxEntries: 1_000 });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}
function runtimeOf(openStore: () => CacheStore): CacheRuntime {
  const runtime = createCacheRuntime(openStore);
  runtimes.push(runtime);
  return runtime;
}
function bind(runtime: CacheRuntime, scope = "s") {
  const controller = new AbortController();
  return { controller, cache: runtime.bind(scope, controller.signal) };
}
function setup(scope = "s") {
  const store = memoryStore();
  const runtime = runtimeOf(() => store);
  return { store, runtime, ...bind(runtime, scope) };
}
function pending<T>(cache: PluginCache, key: string, ttlMs = 10_000, lateError?: Error) {
  const gate = deferred<T>();
  const started = deferred<void>();
  const state = { shared: undefined as AbortSignal | undefined, calls: 0 };
  const promise = cache.remember(key, ttlMs, (signal) => {
    state.calls += 1;
    state.shared = signal;
    started.resolve(undefined);
    return lateError ? gate.promise.then(() => { throw lateError; }) : gate.promise;
  });
  return {
    promise, gate, started: started.promise,
    get signal() { return state.shared; }, get calls() { return state.calls; },
  };
}
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.close();
  vi.restoreAllMocks();
});

describe.skipIf(!cacheStoreAvailable())("扩展缓存运行时", () => {
  it("基础读写：空值与缺失、快照隔离、作用域隔离及 TTL 时钟边界", async () => {
    const { runtime, cache } = setup("a");
    const other = runtime.bind("b", freshSignal());
    expect(await cache.get("missing")).toBeUndefined();
    for (const value of [null, false, 0, "", []]) {
      await cache.set("k", value, 60_000);
      expect(await cache.get("k")).toEqual(value);
    }
    await cache.set("obj", { v: [1, null] }, 60_000);
    const copy = (await cache.get("obj")) as { v: unknown[] };
    copy.v.push("mutated");
    expect(await cache.get("obj")).toEqual({ v: [1, null] });
    expect(await other.get("obj")).toBeUndefined();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    await cache.set("exp", "v", 100);
    clock.mockReturnValue(1_099);
    expect(await cache.get("exp")).toBe("v");
    clock.mockReturnValue(1_100);
    expect(await cache.get("exp")).toBeUndefined();
  });

  it.each(["", "a\0b", "\uD800", "a".repeat(4097), "😀".repeat(1025)])("拒绝非法键 %#", async (key) => {
    const { cache } = setup();
    await expectCacheError(cache.get(key));
    await expectCacheError(cache.set(key, 1, 1_000));
    await expectCacheError(cache.delete(key));
    await expectCacheError(cache.remember(key, 1_000, () => 1));
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("拒绝非法 TTL %#", async (ttl) => {
    const { cache } = setup();
    await expectCacheError(cache.set("k", 1, ttl));
    await expectCacheError(cache.remember("k", ttl, () => { throw new Error("不应加载"); }));
  });

  it("键/TTL 边界、溢出与预取消不触发建库", async () => {
    let opens = 0;
    const openStore = (): CacheStore => {
      opens += 1;
      return memoryStore();
    };
    const runtime = runtimeOf(openStore);
    runtimeOf(openStore).close();
    const pre = new AbortController();
    pre.abort();
    const aborted = runtime.bind("s", pre.signal);
    await expectAborted(aborted.get("k"));
    await expectAborted(aborted.remember("k", 1_000, () => 1));
    const cache = runtime.bind("s", freshSignal());
    const clock = vi.spyOn(Date, "now").mockReturnValue(Number.MAX_SAFE_INTEGER - 10);
    await expect(cache.set("k", 1, 100)).rejects.toMatchObject({ name: "CacheError", message: /溢出/ });
    await expectCacheError(cache.remember("k", 100, () => 1));
    expect(opens).toBe(0);
    clock.mockReturnValue(1_000);
    const longKey = "é".repeat(2048);
    await cache.set(longKey, 1, 1_000);
    await cache.set("😀键", 2, 1_000);
    expect([await cache.get(longKey), await cache.get("😀键")]).toEqual([1, 2]);
    expect(opens).toBe(1);
  });

  it("严格 JSON：拒绝非 JSON 与隐式丢失，保留旧值，错误与损坏数据脱敏", async () => {
    const { store, cache } = setup();
    await cache.set("keep", "old", 10_000);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const sparse: unknown[] = [1];
    sparse.length = 2;
    let getterCalled = false;
    const withGetter = { get x() { getterCalled = true; return 1; } };
    const invalid: unknown[] = [
      undefined, () => 1, Symbol("s"), 1n, Number.NaN, Number.POSITIVE_INFINITY,
      new Date(), new Map(), { a: undefined }, [undefined], [, 1], sparse,
      Object.assign([1], { x: 1 }), withGetter, { [Symbol("k")]: 1 },
      Object.defineProperty({ a: 1 }, "h", { value: 2 }), cycle,
    ];
    for (const value of invalid) await expectCacheError(cache.set("k", value, 10_000));
    expect(await cache.get("keep")).toBe("old");
    expect(getterCalled).toBe(false);
    const secret = "credential-secret-xyz";
    const sanitized = { name: "CacheError", message: expect.not.stringContaining(secret) };
    await expect(cache.set("secret-key", { token: secret, bad: undefined }, 1_000)).rejects.toMatchObject(sanitized);
    await expect(cache.remember("r", 1_000, () => ({ token: secret, bad: undefined }))).rejects.toMatchObject(sanitized);
    await expect(cache.get("secret-key\0")).rejects.toMatchObject({ name: "CacheError", message: expect.not.stringContaining("secret-key") });
    expect(await cache.get("r")).toBeUndefined();
    await expect(cache.remember("r", 1_000, () => ({ ok: 1 }))).resolves.toEqual({ ok: 1 });
    store.set("s", "corrupt", `{"token":"${secret}`, Date.now() + 10_000, Date.now());
    await expect(cache.get("corrupt")).rejects.toMatchObject(sanitized);
  });

  it("同键并发：共用 loader，等待者独立取消，sharedSignal 与 scope 各自独立", async () => {
    const { runtime } = setup();
    const a = bind(runtime);
    const b = bind(runtime);
    const first = pending<string>(a.cache, "k", 60_000);
    const second = b.cache.remember("k", 60_000, () => "never");
    const other = bind(runtime, "other").cache;
    const otherLoad = pending<string>(other, "k", 60_000);
    await first.started;
    await otherLoad.started;
    expect(first.calls).toBe(1);
    expect(first.signal).toBeInstanceOf(AbortSignal);
    expect(new Set([first.signal, otherLoad.signal, a.controller.signal, b.controller.signal]).size).toBe(4);
    a.controller.abort();
    await expectAborted(first.promise);
    expect([first.signal?.aborted, otherLoad.signal?.aborted]).toEqual([false, false]);
    first.gate.resolve("ok");
    await expect(second).resolves.toBe("ok");
    expect(await b.cache.get("k")).toBe("ok");
    otherLoad.gate.resolve("other");
    await expect(otherLoad.promise).resolves.toBe("other");
    expect(await other.get("k")).toBe("other");
  });

  it("全部取消后中止共享信号并作废旧任务；迟到结果与拒绝不回写且可重试", async () => {
    const { runtime, cache } = setup();
    const a = bind(runtime);
    const b = bind(runtime);
    const first = pending<string>(a.cache, "k", 1_000);
    const second = b.cache.remember("k", 1_000, () => "never");
    await first.started;
    a.controller.abort();
    b.controller.abort();
    await expectAborted(first.promise);
    await expectAborted(second);
    expect(first.signal?.aborted).toBe(true);
    await expect(cache.remember("k", 1_000, () => "fresh")).resolves.toBe("fresh");
    first.gate.resolve("late");
    await turn();
    expect(await cache.get("k")).toBe("fresh");
    const rejectHandle = bind(runtime);
    const lateReject = pending<string>(rejectHandle.cache, "reject", 1_000, new Error("late failure"));
    await lateReject.started;
    rejectHandle.controller.abort();
    await expectAborted(lateReject.promise);
    lateReject.gate.resolve("go");
    await turn();
    expect(await cache.get("reject")).toBeUndefined();
    await expect(cache.remember("reject", 1_000, () => "ok")).resolves.toBe("ok");
  });

  it("显式 set/delete 成功取消同键等待者并以 AbortError 结束，迟到结果不回写", async () => {
    const { runtime } = setup();
    const a = bind(runtime);
    const b = bind(runtime);
    const load = pending<string>(a.cache, "k", 1_000);
    const waiting = b.cache.remember("k", 1_000, () => "never");
    await load.started;
    const setting = a.cache.set("k", "override", 1_000);
    await expectAborted(load.promise);
    await expectAborted(waiting);
    await setting;
    expect(load.signal?.aborted).toBe(true);
    load.gate.resolve("late");
    await turn();
    expect(await a.cache.get("k")).toBe("override");
    const removing = pending<string>(a.cache, "k2", 1_000);
    await removing.started;
    const deleting = a.cache.delete("k2");
    await expectAborted(removing.promise);
    await deleting;
    expect(removing.signal?.aborted).toBe(true);
    removing.gate.resolve("late2");
    await turn();
    expect(await a.cache.get("k2")).toBeUndefined();
  });

  it("set/delete 失败保留旧值、脱敏且不取消同键加载；写入或 loader 失败可重试", async () => {
    const { store, cache } = setup();
    const secret = "credential-secret-xyz";
    await cache.set("old", "old", 10_000);
    const sanitized = { name: "CacheError", message: expect.not.stringContaining(secret) };
    const setSpy = vi.spyOn(store, "set");
    setSpy.mockImplementationOnce(() => { throw new Error(secret); });
    await expect(cache.set("old", "new", 10_000)).rejects.toMatchObject(sanitized);
    expect(await cache.get("old")).toBe("old");
    const deleteSpy = vi.spyOn(store, "delete");
    deleteSpy.mockImplementationOnce(() => { throw new Error(secret); });
    await expect(cache.delete("old")).rejects.toMatchObject(sanitized);
    expect(await cache.get("old")).toBe("old");
    const load = pending<string>(cache, "active", 10_000);
    setSpy.mockImplementationOnce(() => { throw new Error(secret); });
    await expectCacheError(cache.set("active", "x", 10_000));
    load.gate.resolve("loaded");
    await expect(load.promise).resolves.toBe("loaded");
    setSpy.mockImplementationOnce(() => { throw new Error(secret); });
    await expectCacheError(cache.remember("retry", 10_000, () => "first"));
    await expect(cache.remember("retry", 10_000, () => "second")).resolves.toBe("second");
    const boom = new Error("loader boom");
    await expect(cache.remember("boom", 1_000, () => { throw boom; })).rejects.toBe(boom);
    await expect(cache.remember("boom", 1_000, () => "ok")).resolves.toBe("ok");
  });

  it("remember 首次 TTL 不被后加入者改变，且从实际写入时起算", async () => {
    const { runtime, cache } = setup();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const load = pending<string>(cache, "k", 100);
    const joiner = runtime.bind("s", freshSignal()).remember("k", 60_000, () => "ignored");
    await load.started;
    clock.mockReturnValue(5_000);
    load.gate.resolve("v");
    await expect(Promise.all([load.promise, joiner])).resolves.toEqual(["v", "v"]);
    clock.mockReturnValue(5_099);
    expect(await cache.get("k")).toBe("v");
    clock.mockReturnValue(5_100);
    expect(await cache.get("k")).toBeUndefined();
  });

  it("重入：loader 可操作其它键；同键 remember 拒绝；同键 set 取消自身任务", async () => {
    const { cache } = setup();
    const result = await cache.remember("main", 10_000, async () => {
      await cache.set("side", { n: 1 }, 10_000);
      const side = await cache.get("side");
      await cache.delete("side");
      return { side, child: await cache.remember("child", 10_000, () => "inner") };
    });
    expect(result).toEqual({ side: { n: 1 }, child: "inner" });
    expect(await cache.get("side")).toBeUndefined();
    let innerCalled = false;
    await expect(cache.remember("self", 10_000, async () => {
      await Promise.resolve();
      await expectCacheError(cache.remember("self", 10_000, () => {
        innerCalled = true;
        return "inner";
      }));
      return "outer";
    })).resolves.toBe("outer");
    expect(innerCalled).toBe(false);
    let selfSignal: AbortSignal | undefined;
    const selfSet = cache.remember("self-set", 10_000, async (signal) => {
      selfSignal = signal;
      await cache.set("self-set", "explicit", 10_000);
      return "late";
    });
    await expectAborted(selfSet);
    expect(selfSignal?.aborted).toBe(true);
    await turn();
    expect(await cache.get("self-set")).toBe("explicit");
  });

  it("回归：同键首个 loader 同步抛错时，同轮第二个 remember 也失败且只调用一次", async () => {
    const { runtime } = setup();
    const boom = new Error("sync loader boom");
    let calls = 0;
    await runtime.run("s", freshSignal(), async (cache) => {
      const first = cache.remember("k", 10_000, () => {
        calls += 1;
        throw boom;
      });
      const second = cache.remember("k", 10_000, () => "second");
      await expect(first).rejects.toBe(boom);
      await expect(second).rejects.toBe(boom);
      expect(calls).toBe(1);
      await expect(cache.remember("k", 10_000, () => "retry")).resolves.toBe("retry");
    });
  }, 2_000);

  it("回归：延迟开库不提前消耗首次 set 的 TTL", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const runtime = runtimeOf(() => {
      clock.mockReturnValue(1_300);
      return memoryStore();
    });
    const c = runtime.bind("s", freshSignal());
    await c.set("v", 1, 100);
    expect(await c.get("v")).toBe(1);
    clock.mockReturnValue(1_400);
    expect(await c.get("v")).toBeUndefined();
  });

  it("回归：A 等待 remember B、B 反向 remember A 时快速以 CacheError 拒绝，不悬挂", async () => {
    const { cache } = setup();
    const outer = cache.remember("cycle-a", 10_000, async () => {
      return await cache.remember("cycle-b", 10_000, () => cache.remember("cycle-a", 10_000, () => "never"));
    });
    await expectCacheError(outer);
    await expect(cache.remember("cycle-a", 10_000, () => "retry")).resolves.toBe("retry");
  }, 2_000);

  it("close 取消等待者、失效旧句柄与新绑定、幂等关闭存储并阻止迟到回写", async () => {
    const { store, runtime } = setup();
    const closeSpy = vi.spyOn(store, "close");
    const handle = bind(runtime);
    await handle.cache.set("existing", "v", 10_000);
    const load = pending<string>(handle.cache, "k", 10_000);
    await load.started;
    const setSpy = vi.spyOn(store, "set");
    runtime.close();
    expect(load.signal?.aborted).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    await expectAborted(load.promise);
    await expect(handle.cache.get("existing")).rejects.toMatchObject(CLOSED);
    await expect(handle.cache.set("x", 1, 1_000)).rejects.toMatchObject(CLOSED);
    await expect(handle.cache.delete("existing")).rejects.toMatchObject(CLOSED);
    await expect(handle.cache.remember("x", 1_000, () => 1)).rejects.toMatchObject(CLOSED);
    expect(() => runtime.bind("s", freshSignal())).toThrow(/关闭/);
    runtime.close();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    load.gate.resolve("late");
    await turn();
    expect(setSpy).not.toHaveBeenCalled();
  });
});

describe.skipIf(!cacheStoreAvailable())("缓存生命周期与上下文丢失", () => {
  it("P01：A 取消但 B 仍活跃时 loader 可操作其它键，嵌套等待绑定真实任务生命周期", async () => {
    const { runtime } = setup();
    const a = bind(runtime);
    const b = bind(runtime);
    const started = deferred<void>();
    const proceed = deferred<void>();
    const childStarted = deferred<void>();
    const childGate = deferred<string>();
    let childSignal: AbortSignal | undefined;
    const outer = a.cache.remember("shared", 10_000, async () => {
      started.resolve(undefined);
      await proceed.promise;
      await a.cache.set("side", { n: 1 }, 10_000);
      const side = await a.cache.get("side");
      await a.cache.delete("side");
      return {
        side,
        child: await a.cache.remember("child", 10_000, (signal) => {
          childSignal = signal;
          childStarted.resolve(undefined);
          return childGate.promise;
        }),
      };
    });
    const outerCaught = outer.catch((error) => error);
    const second = b.cache.remember("shared", 10_000, () => "never");
    const secondCaught = second.catch((error) => error);
    await started.promise;
    a.controller.abort();
    expect(await outerCaught).toMatchObject({ name: "AbortError" });
    // 已失效的普通句柄不能借仍活跃的任务续命。
    await expectAborted(a.cache.get("side"));
    await expectAborted(a.cache.set("side", 1, 1_000));
    await expectAborted(a.cache.delete("side"));
    await expectAborted(a.cache.remember("pre", 1_000, () => 1));
    proceed.resolve(undefined);
    await childStarted.promise;
    expect(childSignal?.aborted).toBe(false);
    b.controller.abort();
    expect(await secondCaught).toMatchObject({ name: "AbortError" });
    expect(childSignal?.aborted).toBe(true);
    childGate.resolve("late");
    await turn();
    const fresh = runtime.bind("s", freshSignal());
    expect(await fresh.get("shared")).toBeUndefined();
    expect(await fresh.get("side")).toBeUndefined();
    expect(await fresh.get("child")).toBeUndefined();
  }, 2_000);

  it("P01：loader 内不借用跨请求/账户失效句柄的生命周期", async () => {
    const { runtime } = setup();
    const a = bind(runtime, "account-a");
    const foreign = bind(runtime, "account-b");
    foreign.controller.abort();
    const started = deferred<void>();
    const proceed = deferred<void>();
    const done = deferred<void>();
    const errors: unknown[] = [];
    const outer = a.cache.remember("k", 10_000, async () => {
      started.resolve(undefined);
      await proceed.promise;
      const attempts = [
        () => foreign.cache.get("x"),
        () => foreign.cache.set("x", 1, 10_000),
        () => foreign.cache.delete("x"),
        () => foreign.cache.remember("x", 10_000, () => "never"),
      ];
      for (const attempt of attempts) {
        try {
          await attempt();
        } catch (error) {
          errors.push(error);
        }
      }
      done.resolve(undefined);
      return "ok";
    });
    await started.promise;
    proceed.resolve(undefined);
    await done.promise;
    await expect(outer).resolves.toBe("ok");
    expect(errors).toHaveLength(4);
    for (const error of errors) expect(error).toMatchObject({ name: "AbortError" });
    const foreignCheck = runtime.bind("account-b", freshSignal());
    expect(await foreignCheck.get("x")).toBeUndefined();
  }, 2_000);

  it("P02：可信请求上下文内，外部异步 emit 用原句柄同键重入明确报 CacheError，不自锁", async () => {
    const { runtime } = setup();
    const emitter = new EventEmitter();
    const outcome = runtime.run("s", freshSignal(), (cache) =>
      cache.remember("emitter", 10_000, () => new Promise<unknown>((resolve) => {
        emitter.once("go", () => resolve(cache.remember("emitter", 10_000, () => "inner")));
      })));
    const caught = outcome.catch((error) => error);
    await Promise.resolve();
    emitter.emit("go");
    expect(await caught).toMatchObject(CACHE);
    await expect(runtime.run("s", freshSignal(), (cache) =>
      cache.remember("emitter", 10_000, () => "fresh"))).resolves.toBe("fresh");
  }, 2_000);

  it("P02：上下文丢失的 A→B→A 循环同样以 CacheError 拒绝，不悬挂", async () => {
    const { runtime } = setup();
    const emitter = new EventEmitter();
    const outer = runtime.run("s", freshSignal(), (cache) =>
      cache.remember("cycle-a", 10_000, () => new Promise<unknown>((resolve) => {
        emitter.once("go", () => {
          resolve(cache.remember("cycle-b", 10_000, async () =>
            await cache.remember("cycle-a", 10_000, () => "never")));
        });
      })));
    const caught = outer.catch((error) => error);
    await Promise.resolve();
    emitter.emit("go");
    expect(await caught).toMatchObject(CACHE);
    await expect(runtime.run("s", freshSignal(), (cache) =>
      cache.remember("cycle-a", 10_000, () => "retry"))).resolves.toBe("retry");
  }, 2_000);

  it("删除后原请求仍活跃时，外部事件回调不能借旧句柄读写缓存", async () => {
    const { runtime } = setup();
    const emitter = new EventEmitter();
    const b = bind(runtime);
    const gate = deferred<void>();
    const started = deferred<void>();
    const attempts = deferred<PromiseSettledResult<unknown>[]>();
    const request = runtime.run("s", freshSignal(), async (cache) => {
      const load = cache.remember("emitter-delete", 10_000, () => {
        started.resolve(undefined);
        return new Promise<string>((resolve) => {
          emitter.once("go", () => {
            const writes = [
              cache.get("emitter-delete"),
              cache.set("emitter-delete", "stale", 10_000),
              cache.delete("emitter-delete"),
              cache.remember("emitter-delete", 10_000, () => "stale2"),
            ];
            void Promise.allSettled(writes).then(attempts.resolve);
            resolve("late");
          });
        });
      });
      await expectAborted(load);
      await gate.promise;
      expect(await cache.get("emitter-delete")).toBeUndefined();
    });
    await started.promise;
    await b.cache.delete("emitter-delete");
    emitter.emit("go");
    const outcomes = await attempts.promise;
    expect(outcomes).toHaveLength(4);
    for (const outcome of outcomes) expect(outcome).toMatchObject({ status: "rejected", reason: CACHE });
    gate.resolve(undefined);
    await request;
  }, 2_000);

  it("P02：loader 内 AsyncResource.bind 捕获上下文后 get 其它键可用，同键递归仍报 CacheError", async () => {
    const { runtime } = setup();
    const started = deferred<void>();
    const gate = deferred<void>();
    let boundGet: (() => Promise<unknown>) | undefined;
    let boundSame: (() => Promise<unknown>) | undefined;
    const load = runtime.run("s", freshSignal(), (cache) =>
      cache.remember("same", 10_000, async () => {
        await cache.set("other", "value", 10_000);
        boundGet = AsyncResource.bind(() => cache.get("other"));
        boundSame = AsyncResource.bind(() =>
          cache.remember("same", 10_000, () => "never"));
        started.resolve(undefined);
        await gate.promise;
        return "loaded";
      }));
    await started.promise;
    await expect(boundGet!()).resolves.toBe("value");
    await expect(boundSame!()).rejects.toMatchObject(CACHE);
    gate.resolve(undefined);
    await expect(load).resolves.toBe("loaded");
    await expect(boundGet!()).rejects.toMatchObject({ name: "AbortError" });
  }, 2_000);

  it("P02：正式请求内同句柄跨微任务/轮次与同轮独立并发均合并，独立请求也可汇合", async () => {
    const { runtime } = setup();
    const gate = deferred<string>();
    let calls = 0;
    const joined = runtime.run("s", freshSignal(), async (cache) => {
      const first = cache.remember("cross-turn", 10_000, () => {
        calls += 1;
        return gate.promise;
      });
      await Promise.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const second = cache.remember("cross-turn", 10_000, () => {
        calls += 1;
        return "never";
      });
      gate.resolve("shared");
      return await Promise.all([first, second]);
    });
    await expect(joined).resolves.toEqual(["shared", "shared"]);
    expect(calls).toBe(1);

    const sameGate = deferred<string>();
    let sameCalls = 0;
    const sameRound = runtime.run("s", freshSignal(), async (cache) => {
      const first = cache.remember("same-round", 10_000, () => {
        sameCalls += 1;
        return sameGate.promise;
      });
      const second = cache.remember("same-round", 10_000, () => {
        sameCalls += 1;
        return "never";
      });
      sameGate.resolve("same");
      return await Promise.all([first, second]);
    });
    await expect(sameRound).resolves.toEqual(["same", "same"]);
    expect(sameCalls).toBe(1);

    const independentGate = deferred<string>();
    const started = deferred<void>();
    const firstRequest = runtime.run("s", freshSignal(), (cache) =>
      cache.remember("independent", 10_000, () => {
        started.resolve(undefined);
        return independentGate.promise;
      }));
    await started.promise;
    const secondRequest = runtime.run("s", freshSignal(), async (cache) => {
      await Promise.resolve();
      return cache.remember("independent", 10_000, () => "never");
    });
    independentGate.resolve("joined");
    await expect(Promise.all([firstRequest, secondRequest])).resolves.toEqual(["joined", "joined"]);

    const bare = bind(runtime);
    const bareGate = deferred<string>();
    let bareCalls = 0;
    const bareFirst = bare.cache.remember("bare-late", 10_000, () => {
      bareCalls += 1;
      return bareGate.promise;
    });
    await Promise.resolve();
    const bareSecond = bare.cache.remember("bare-late", 10_000, () => {
      bareCalls += 1;
      return "never";
    });
    bareGate.resolve("bare-shared");
    await expect(Promise.all([bareFirst, bareSecond])).resolves.toEqual(["bare-shared", "bare-shared"]);
    expect(bareCalls).toBe(1);
  }, 2_000);

  it("P02：独立句柄的在途 loader 互相等待形成依赖环时报 CacheError 且可重试", async () => {
    const { runtime } = setup();
    const a = bind(runtime);
    const b = bind(runtime);
    const startedA = deferred<void>();
    const startedB = deferred<void>();
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const first = a.cache.remember("cycle-a", 10_000, async () => {
      startedA.resolve(undefined);
      await gateA.promise;
      return await a.cache.remember("cycle-b", 10_000, () => "never");
    });
    const second = b.cache.remember("cycle-b", 10_000, async () => {
      startedB.resolve(undefined);
      await gateB.promise;
      return await b.cache.remember("cycle-a", 10_000, () => "never");
    });
    await Promise.all([startedA.promise, startedB.promise]);
    gateA.resolve(undefined);
    gateB.resolve(undefined);
    await expectCacheError(first);
    await expectCacheError(second);
    await expect(a.cache.remember("cycle-a", 10_000, () => "retry-a")).resolves.toBe("retry-a");
    await expect(b.cache.remember("cycle-b", 10_000, () => "retry-b")).resolves.toBe("retry-b");
  }, 2_000);

  it("P02：同 scope 不同句柄的无环多分支等待不误报依赖环", async () => {
    const { runtime } = setup();
    const d = bind(runtime);
    const b = bind(runtime);
    const c = bind(runtime);
    const a = bind(runtime);
    const startedD = deferred<void>();
    const gateD = deferred<void>();
    const startedB = deferred<void>();
    const gateB = deferred<void>();
    const startedC = deferred<void>();
    const gateC = deferred<void>();
    const pendingD = d.cache.remember("d", 10_000, async () => {
      startedD.resolve(undefined);
      await gateD.promise;
      return "d-value";
    });
    await startedD.promise;
    const pendingB = b.cache.remember("b", 10_000, async () => {
      startedB.resolve(undefined);
      await gateB.promise;
      return await b.cache.remember("d", 10_000, () => "never");
    });
    const pendingC = c.cache.remember("c", 10_000, async () => {
      startedC.resolve(undefined);
      await gateC.promise;
      return await c.cache.remember("d", 10_000, () => "never");
    });
    await Promise.all([startedB.promise, startedC.promise]);
    const pendingA = a.cache.remember("a", 10_000, async () =>
      await Promise.all([
        a.cache.remember("b", 10_000, () => "never"),
        a.cache.remember("c", 10_000, () => "never"),
      ]));
    gateB.resolve(undefined);
    gateC.resolve(undefined);
    await Promise.resolve();
    await Promise.resolve();
    gateD.resolve(undefined);
    await expect(Promise.all([pendingA, pendingB, pendingC, pendingD]))
      .resolves.toEqual([["d-value", "d-value"], "d-value", "d-value", "d-value"]);
  }, 2_000);

  it("P02：父 loader 完成/失败释放未等待的嵌套 waiter；有独立等待者的子任务继续，无等待者不迟到写入", async () => {
    const { runtime } = setup();
    const fresh = () => runtime.bind("s", freshSignal());

    const childStarted = deferred<void>();
    const childGate = deferred<string>();
    const parentGate = deferred<void>();
    let nestedOutcome: Promise<unknown> | undefined;
    const parentRun = runtime.run("s", freshSignal(), (cache) =>
      cache.remember("parent-ok", 10_000, async () => {
        const nested = cache.remember("child-keep", 10_000, () => {
          childStarted.resolve(undefined);
          return childGate.promise;
        });
        nestedOutcome = nested.catch((error) => error);
        await parentGate.promise;
        return "parent-value";
      }));
    await childStarted.promise;
    const externalRun = runtime.run("s", freshSignal(), (cache) =>
      cache.remember("child-keep", 10_000, () => "never"));
    await Promise.resolve();
    parentGate.resolve(undefined);
    await expect(parentRun).resolves.toBe("parent-value");
    expect(await nestedOutcome).toMatchObject({ name: "AbortError" });
    childGate.resolve("child-value");
    await expect(externalRun).resolves.toBe("child-value");
    expect(await fresh().get("child-keep")).toBe("child-value");

    const failChildStarted = deferred<void>();
    const failChildGate = deferred<string>();
    const failGate = deferred<void>();
    let failNested: Promise<unknown> | undefined;
    let failChildSignal: AbortSignal | undefined;
    const boom = new Error("parent boom");
    const failRun = runtime.run("s", freshSignal(), (cache) =>
      cache.remember("parent-fail", 10_000, async () => {
        const nested = cache.remember("child-drop", 10_000, (signal) => {
          failChildSignal = signal;
          failChildStarted.resolve(undefined);
          return failChildGate.promise;
        });
        failNested = nested.catch((error) => error);
        await failGate.promise;
        throw boom;
      }));
    await failChildStarted.promise;
    failGate.resolve(undefined);
    await expect(failRun).rejects.toBe(boom);
    expect(await failNested).toMatchObject({ name: "AbortError" });
    expect(failChildSignal?.aborted).toBe(true);
    failChildGate.resolve("late-child");
    await turn();
    expect(await fresh().get("child-drop")).toBeUndefined();
  }, 2_000);

  it.each(["set", "delete"] as const)("P03：成功 %s 取消后，原请求活跃且旧 loader 主动重入/写入也不能恢复失效数据", async (kind) => {
    const { runtime } = setup();
    const a = bind(runtime);
    const b = bind(runtime);
    const key = `p03-${kind}`;
    const started = deferred<void>();
    const gate = deferred<void>();
    const done = deferred<void>();
    const errors: unknown[] = [];
    const load = a.cache.remember(key, 10_000, async () => {
      started.resolve(undefined);
      await gate.promise;
      const attempts = [
        () => a.cache.set(key, "stale", 10_000),
        () => a.cache.remember(key, 10_000, () => "stale2"),
        () => a.cache.delete(key),
      ];
      for (const attempt of attempts) {
        try {
          await attempt();
        } catch (error) {
          errors.push(error);
        }
      }
      done.resolve(undefined);
      return "late";
    });
    const loadCaught = load.catch((error) => error);
    await started.promise;
    if (kind === "set") await b.cache.set(key, "fresh", 10_000);
    else await b.cache.delete(key);
    expect(await loadCaught).toMatchObject({ name: "AbortError" });
    gate.resolve(undefined);
    await done.promise;
    expect(errors).toHaveLength(3);
    for (const error of errors) expect(error).toMatchObject({ name: "AbortError" });
    const check = runtime.bind("s", freshSignal());
    expect(await check.get(key)).toBe(kind === "set" ? "fresh" : undefined);
    expect(a.controller.signal.aborted).toBe(false);
  }, 2_000);

  it("P03：嵌套任务被外部独立请求合并时，父任务取消不会误杀子任务", async () => {
    const { runtime } = setup();
    const a = bind(runtime);
    const external = bind(runtime);
    const childStarted = deferred<void>();
    const childGate = deferred<void>();
    let childSignal: AbortSignal | undefined;
    const parent = a.cache.remember("parent", 10_000, () => {
      return a.cache.remember("child", 10_000, async (signal) => {
        childSignal = signal;
        childStarted.resolve(undefined);
        await childGate.promise;
        await a.cache.set("child-side", "ok", 10_000);
        return "child-value";
      });
    });
    const parentCaught = parent.catch((error) => error);
    await childStarted.promise;
    const joined = external.cache.remember("child", 10_000, () => "never");
    a.controller.abort();
    expect(await parentCaught).toMatchObject({ name: "AbortError" });
    expect(childSignal?.aborted).toBe(false);
    childGate.resolve(undefined);
    await expect(joined).resolves.toBe("child-value");
    expect(await external.cache.get("child")).toBe("child-value");
    expect(await external.cache.get("child-side")).toBe("ok");
    expect(await external.cache.get("parent")).toBeUndefined();
  }, 2_000);

  it("P03：取消时旧 loader 的中止回调主动重入/写入同样被拒绝", async () => {
    const { runtime } = setup();
    const a = bind(runtime);
    const b = bind(runtime);
    const started = deferred<void>();
    const done = deferred<void>();
    const outcomes: unknown[] = [];
    const load = a.cache.remember("abort-write", 10_000, (signal) => {
      started.resolve(undefined);
      signal.addEventListener("abort", () => {
        void (async () => {
          const attempts = [
            ["set", () => a.cache.set("abort-write", "stale", 10_000)],
            ["remember", () => a.cache.remember("abort-write", 10_000, () => "stale2")],
          ];
          for (const [name, attempt] of attempts) {
            try {
              await (attempt as () => Promise<unknown>)();
              outcomes.push(`${name}:ok`);
            } catch (error) {
              outcomes.push(error);
            }
          }
          done.resolve(undefined);
        })();
      }, { once: true });
      return new Promise(() => {});
    });
    const loadCaught = load.catch((error) => error);
    await started.promise;
    await b.cache.set("abort-write", "fresh", 10_000);
    expect(await loadCaught).toMatchObject({ name: "AbortError" });
    await done.promise;
    expect(outcomes).toHaveLength(2);
    for (const outcome of outcomes) expect(outcome).toMatchObject({ name: "AbortError" });
    const check = runtime.bind("s", freshSignal());
    expect(await check.get("abort-write")).toBe("fresh");
  }, 2_000);
});
