import { AsyncResource } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCacheRuntime,
  type CacheRuntime,
} from "../../src/extensions/cache.js";
import { cacheStoreAvailable, createCacheStore, type CacheStore } from "../../src/extensions/cache-store.js";
import { refreshDeadline, registerDeadlineCheck, startDeadline } from "../../src/utils/timeout.js";

const freshSignal = () => new AbortController().signal;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const runtimes: CacheRuntime[] = [];

function memoryStore(): CacheStore {
  return createCacheStore({ path: ":memory:", maxBytes: 1_000_000, maxEntries: 1_000 });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function setup() {
  const runtime = createCacheRuntime(memoryStore);
  runtimes.push(runtime);
  return { runtime, cache: runtime.bind("s", freshSignal()) };
}

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.close();
  vi.restoreAllMocks();
});

describe.skipIf(!cacheStoreAvailable())("缓存 remember 服务信号继承", () => {
  it("普通请求回退本次请求信号，loader 内使用独立服务信号且正常结束仅中止服务信号", async () => {
    const { runtime } = setup();
    const request = new AbortController();
    let loaderSignal: AbortSignal | undefined;
    let serviceSignal: AbortSignal | undefined;
    let outerSignal: AbortSignal | undefined;
    let pluginAborts = 0;
    const value = await runtime.run("s", request.signal, async (cache, currentSignal) => {
      outerSignal = currentSignal();
      return await cache.remember("k", 60_000, (sharedSignal) => {
        loaderSignal = sharedSignal;
        serviceSignal = currentSignal();
        sharedSignal.addEventListener("abort", () => { pluginAborts += 1; }, { once: true });
        return "ok";
      });
    });
    expect(value).toBe("ok");
    expect(outerSignal).toBe(request.signal);
    expect(serviceSignal).not.toBe(loaderSignal);
    expect(serviceSignal).not.toBe(request.signal);
    expect(loaderSignal!.aborted).toBe(false);
    expect(serviceSignal!.aborted).toBe(true);
    expect(pluginAborts).toBe(0);
  });

  it("loader 异常结束立即中止服务信号且不误触插件自己的中止监听器", async () => {
    const { runtime } = setup();
    const request = new AbortController();
    const boom = new Error("loader boom");
    let loaderSignal: AbortSignal | undefined;
    let serviceSignal: AbortSignal | undefined;
    let pluginAborts = 0;
    const load = runtime.run("s", request.signal, (cache, currentSignal) =>
      cache.remember("k", 60_000, (sharedSignal) => {
        loaderSignal = sharedSignal;
        serviceSignal = currentSignal();
        sharedSignal.addEventListener("abort", () => { pluginAborts += 1; }, { once: true });
        throw boom;
      }));
    await expect(load).rejects.toBe(boom);
    expect(serviceSignal!.aborted).toBe(true);
    expect(loaderSignal!.aborted).toBe(false);
    expect(pluginAborts).toBe(0);
  });

  it("首请求结束但仍有等待者时服务信号保持可用，完成后才中止", async () => {
    const { runtime } = setup();
    const firstRequest = new AbortController();
    const secondRequest = new AbortController();
    const started = deferred<void>();
    const releaseLoader = deferred<void>();
    const resumed = deferred<void>();
    let calls = 0;
    let serviceSignal: AbortSignal | undefined;
    let resumedSignal: AbortSignal | undefined;
    let resumedActive = false;
    const first = runtime.run("s", firstRequest.signal, (cache, currentSignal) =>
      cache.remember("k", 60_000, async () => {
        calls += 1;
        serviceSignal = currentSignal();
        started.resolve(undefined);
        await releaseLoader.promise;
        resumedSignal = currentSignal();
        resumedActive = !resumedSignal.aborted;
        resumed.resolve(undefined);
        return "shared-value";
      }));
    const firstCaught = first.catch((error) => error);
    await started.promise;
    const second = runtime.run("s", secondRequest.signal, (cache) =>
      cache.remember("k", 60_000, () => "never"));
    await Promise.resolve();
    firstRequest.abort();
    expect(await firstCaught).toMatchObject({ name: "AbortError" });
    expect(serviceSignal!.aborted).toBe(false);
    releaseLoader.resolve(undefined);
    await resumed.promise;
    expect(resumedSignal).toBe(serviceSignal);
    expect(resumedActive).toBe(true);
    await expect(second).resolves.toBe("shared-value");
    expect(serviceSignal!.aborted).toBe(true);
    expect(calls).toBe(1);
  });

  it("全部等待者取消立即中止服务信号并阻止迟到写入", async () => {
    const { runtime } = setup();
    const firstRequest = new AbortController();
    const secondRequest = new AbortController();
    const started = deferred<void>();
    const gate = deferred<string>();
    let loaderSignal: AbortSignal | undefined;
    let serviceSignal: AbortSignal | undefined;
    const first = runtime.run("s", firstRequest.signal, (cache, currentSignal) =>
      cache.remember("k", 60_000, (sharedSignal) => {
        loaderSignal = sharedSignal;
        serviceSignal = currentSignal();
        started.resolve(undefined);
        return gate.promise;
      }));
    const firstCaught = first.catch((error) => error);
    await started.promise;
    const second = runtime.run("s", secondRequest.signal, (cache) =>
      cache.remember("k", 60_000, () => "never"));
    const secondCaught = second.catch((error) => error);
    await Promise.resolve();
    firstRequest.abort();
    expect(await firstCaught).toMatchObject({ name: "AbortError" });
    expect(serviceSignal!.aborted).toBe(false);
    expect(loaderSignal!.aborted).toBe(false);
    secondRequest.abort();
    expect(await secondCaught).toMatchObject({ name: "AbortError" });
    expect(serviceSignal!.aborted).toBe(true);
    expect(loaderSignal!.aborted).toBe(true);
    gate.resolve("late");
    await turn();
    expect(await runtime.bind("s", freshSignal()).get("k")).toBeUndefined();
  });

  it.each(["set", "delete"] as const)("显式 %s 成功立即中止服务信号且迟到加载不回写", async (action) => {
    const { runtime } = setup();
    const request = new AbortController();
    const started = deferred<void>();
    const gate = deferred<string>();
    let serviceSignal: AbortSignal | undefined;
    const load = runtime.run("s", request.signal, (cache, currentSignal) =>
      cache.remember("k", 60_000, () => {
        serviceSignal = currentSignal();
        started.resolve(undefined);
        return gate.promise;
      }));
    const caught = load.catch((error) => error);
    await started.promise;
    const admin = runtime.bind("s", freshSignal());
    if (action === "set") await admin.set("k", "override", 60_000);
    else await admin.delete("k");
    expect(await caught).toMatchObject({ name: "AbortError" });
    expect(serviceSignal!.aborted).toBe(true);
    gate.resolve("late");
    await turn();
    expect(await admin.get("k")).toBe(action === "set" ? "override" : undefined);
  });

  it("运行期 close 立即中止服务信号，失效后 currentSignal 返回可传递的中止信号", async () => {
    const { runtime } = setup();
    const request = new AbortController();
    const started = deferred<void>();
    const gate = deferred<string>();
    let serviceSignal: AbortSignal | undefined;
    let currentSignalRef: (() => AbortSignal) | undefined;
    const load = runtime.run("s", request.signal, (cache, currentSignal) => {
      currentSignalRef = currentSignal;
      return cache.remember("k", 60_000, () => {
        serviceSignal = currentSignal();
        started.resolve(undefined);
        return gate.promise;
      });
    });
    const caught = load.catch((error) => error);
    await started.promise;
    runtime.close();
    expect(serviceSignal!.aborted).toBe(true);
    expect(await caught).toMatchObject({ name: "AbortError" });
    let afterClose: AbortSignal | undefined;
    expect(() => { afterClose = currentSignalRef!(); }).not.toThrow();
    expect(afterClose).toBeInstanceOf(AbortSignal);
    expect(afterClose!.aborted).toBe(true);
    expect(AbortSignal.any([afterClose!]).aborted).toBe(true);
    gate.resolve("late");
    await turn();
  });

  it("loader 正常结束后其上下文内迟到的 currentSignal 返回已中止服务信号", async () => {
    const { runtime } = setup();
    const request = new AbortController();
    const wait = deferred<void>();
    const done = deferred<AbortSignal>();
    const load = runtime.run("s", request.signal, (cache, currentSignal) =>
      cache.remember("k", 60_000, () => {
        void (async () => {
          await wait.promise;
          done.resolve(currentSignal());
        })();
        return "value";
      }));
    await expect(load).resolves.toBe("value");
    expect(request.signal.aborted).toBe(false);
    wait.resolve(undefined);
    const late = await done.promise;
    expect(late.aborted).toBe(true);
    expect(await runtime.bind("s", freshSignal()).get("k")).toBe("value");
  });

  it("丢失 ALS 返回已中止信号，显式 AsyncResource.bind 可恢复请求与 loader 上下文", async () => {
    const { runtime } = setup();
    const request = new AbortController();
    const started = deferred<void>();
    const gate = deferred<string>();
    let currentSignalRef: (() => AbortSignal) | undefined;
    let boundRequest: (() => AbortSignal) | undefined;
    let boundLoader: (() => AbortSignal) | undefined;
    let loaderService: AbortSignal | undefined;
    const load = runtime.run("s", request.signal, (cache, currentSignal) => {
      currentSignalRef = currentSignal;
      boundRequest = AsyncResource.bind(() => currentSignal());
      return cache.remember("k", 60_000, () => {
        loaderService = currentSignal();
        boundLoader = AsyncResource.bind(() => currentSignal());
        started.resolve(undefined);
        return gate.promise;
      });
    });
    await started.promise;
    const lost = currentSignalRef!();
    expect(lost).toBeInstanceOf(AbortSignal);
    expect(lost.aborted).toBe(true);
    expect(boundRequest!()).toBe(request.signal);
    expect(boundLoader!()).toBe(loaderService);
    expect(boundLoader!().aborted).toBe(false);
    gate.resolve("value");
    await expect(load).resolves.toBe("value");
    expect(loaderService!.aborted).toBe(true);
    expect(boundLoader!().aborted).toBe(true);
    expect(boundRequest!()).toBe(request.signal);
    request.abort();
    expect(boundRequest!().aborted).toBe(true);
  });

  it("嵌套 loader 取最内层服务信号，父取消时无独立等待者的子任务服务信号同样中止", async () => {
    const { runtime } = setup();
    const request = new AbortController();
    const childStarted = deferred<void>();
    const childGate = deferred<string>();
    let parentService: AbortSignal | undefined;
    let childService: AbortSignal | undefined;
    let childShared: AbortSignal | undefined;
    const load = runtime.run("s", request.signal, (cache, currentSignal) =>
      cache.remember("parent", 60_000, () => {
        parentService = currentSignal();
        return cache.remember("child", 60_000, (sharedSignal) => {
          childService = currentSignal();
          childShared = sharedSignal;
          childStarted.resolve(undefined);
          return childGate.promise;
        });
      }));
    const caught = load.catch((error) => error);
    await childStarted.promise;
    expect(childService).not.toBe(parentService);
    expect(parentService!.aborted).toBe(false);
    expect(childService!.aborted).toBe(false);
    request.abort();
    expect(await caught).toMatchObject({ name: "AbortError" });
    expect(parentService!.aborted).toBe(true);
    expect(childService!.aborted).toBe(true);
    expect(childShared!.aborted).toBe(true);
    childGate.resolve("late");
    await turn();
    const check = runtime.bind("s", freshSignal());
    expect(await check.get("parent")).toBeUndefined();
    expect(await check.get("child")).toBeUndefined();
  });

  it("嵌套子任务有独立等待者时，父正常结束只中止父服务信号并保留子服务信号", async () => {
    const { runtime } = setup();
    const parentStarted = deferred<void>();
    const releaseParent = deferred<void>();
    const childStarted = deferred<void>();
    const childGate = deferred<string>();
    let parentService: AbortSignal | undefined;
    let childService: AbortSignal | undefined;
    let nestedOutcome: Promise<unknown> | undefined;
    const parentRun = runtime.run("s", freshSignal(), (cache, currentSignal) =>
      cache.remember("parent", 60_000, async () => {
        parentService = currentSignal();
        const nested = cache.remember("child", 60_000, () => {
          childService = currentSignal();
          childStarted.resolve(undefined);
          return childGate.promise;
        });
        nestedOutcome = nested.catch((error) => error);
        parentStarted.resolve(undefined);
        await releaseParent.promise;
        return "parent-value";
      }));
    await parentStarted.promise;
    await childStarted.promise;
    const external = runtime.run("s", freshSignal(), (cache) =>
      cache.remember("child", 60_000, () => "never"));
    await Promise.resolve();
    releaseParent.resolve(undefined);
    await expect(parentRun).resolves.toBe("parent-value");
    expect(parentService!.aborted).toBe(true);
    expect(childService!.aborted).toBe(false);
    expect(await nestedOutcome).toMatchObject({ name: "AbortError" });
    childGate.resolve("child-value");
    await expect(external).resolves.toBe("child-value");
    expect(childService!.aborted).toBe(true);
    expect(await runtime.bind("s", freshSignal()).get("child")).toBe("child-value");
  });

  it("跨 owner 调用 currentSignal 只回退各自请求信号，不能借用对方 loader 服务信号", async () => {
    const { runtime } = setup();
    const firstRequest = new AbortController();
    const secondRequest = new AbortController();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    let firstCurrent: (() => AbortSignal) | undefined;
    let secondCurrent: (() => AbortSignal) | undefined;
    let firstService: AbortSignal | undefined;
    let secondService: AbortSignal | undefined;
    let firstSeesSecond: AbortSignal | undefined;
    let secondSeesFirst: AbortSignal | undefined;
    const first = runtime.run("scope-a", firstRequest.signal, (cache, currentSignal) => {
      firstCurrent = currentSignal;
      return cache.remember("key-a", 60_000, async () => {
        firstService = currentSignal();
        firstStarted.resolve(undefined);
        await secondStarted.promise;
        firstSeesSecond = secondCurrent!();
        return "first";
      });
    });
    const second = runtime.run("scope-b", secondRequest.signal, (cache, currentSignal) => {
      secondCurrent = currentSignal;
      return cache.remember("key-b", 60_000, async () => {
        secondService = currentSignal();
        secondStarted.resolve(undefined);
        await firstStarted.promise;
        secondSeesFirst = firstCurrent!();
        return "second";
      });
    });
    await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"]);
    expect(firstService).not.toBe(secondService);
    expect(firstSeesSecond).toBeInstanceOf(AbortSignal);
    expect(secondSeesFirst).toBeInstanceOf(AbortSignal);
    expect(firstSeesSecond!.aborted).toBe(true);
    expect(secondSeesFirst!.aborted).toBe(true);
    expect(firstSeesSecond).not.toBe(secondRequest.signal);
    expect(secondSeesFirst).not.toBe(firstRequest.signal);
    expect(firstService!.aborted).toBe(true);
    expect(secondService!.aborted).toBe(true);
  });

  it("refreshDeadline(服务信号) 惰性刷新活跃等待者，同步跨期限时不落库", async () => {
    const { runtime } = setup();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const deadline = startDeadline(100_000);
    try {
      let loads = 0;
      let serviceSignal: AbortSignal | undefined;
      const first = runtime.run("s", deadline.signal, (cache, currentSignal) =>
        cache.remember("k", 60_000, async () => {
          loads += 1;
          serviceSignal = currentSignal();
          now.mockReturnValue(100_000);
          refreshDeadline(serviceSignal);
          return "late";
        }));
      await expect(first).rejects.toMatchObject({ name: "AbortError" });
      expect(deadline.timedOut()).toBe(true);
      expect(serviceSignal!.aborted).toBe(true);
      const check = runtime.bind("s", freshSignal());
      expect(await check.get("k")).toBeUndefined();
      const retry = await runtime.run("s", freshSignal(), (cache) =>
        cache.remember("k", 60_000, () => {
          loads += 1;
          return "fresh";
        }));
      expect(retry).toBe("fresh");
      expect(loads).toBe(2);
      expect(await check.get("k")).toBe("fresh");
    } finally {
      deadline.dispose();
    }
  });

  it("refreshDeadline(服务信号) 只中止过期等待者，保留活跃等待者与共享服务信号", async () => {
    const { runtime } = setup();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const firstDeadline = startDeadline(100_000);
    now.mockReturnValue(50_000);
    const secondDeadline = startDeadline(100_000);
    try {
      const started = deferred<void>();
      const gate = deferred<string>();
      let serviceSignal: AbortSignal | undefined;
      let loads = 0;
      const first = runtime.run("s", firstDeadline.signal, (cache, currentSignal) =>
        cache.remember("k", 60_000, () => {
          loads += 1;
          serviceSignal = currentSignal();
          started.resolve(undefined);
          return gate.promise;
        }));
      const firstCaught = first.catch((error) => error);
      await started.promise;
      const second = runtime.run("s", secondDeadline.signal, (cache) =>
        cache.remember("k", 60_000, () => "never"));
      await Promise.resolve();
      now.mockReturnValue(120_000);
      refreshDeadline(serviceSignal!);
      expect(await firstCaught).toMatchObject({ name: "AbortError" });
      expect(secondDeadline.signal.aborted).toBe(false);
      expect(serviceSignal!.aborted).toBe(false);
      gate.resolve("shared-value");
      await expect(second).resolves.toBe("shared-value");
      expect(serviceSignal!.aborted).toBe(true);
      expect(await runtime.bind("s", freshSignal()).get("k")).toBe("shared-value");
      expect(loads).toBe(1);
    } finally {
      firstDeadline.dispose();
      secondDeadline.dispose();
    }
  });

  it("服务信号期限探针重入刷新不会循环", async () => {
    const { runtime } = setup();
    const controller = new AbortController();
    const started = deferred<void>();
    const gate = deferred<string>();
    let serviceSignal: AbortSignal | undefined;
    let expired = false;
    let reentered = false;
    registerDeadlineCheck(controller.signal, () => {
      if (!serviceSignal) return;
      reentered = true;
      refreshDeadline(serviceSignal);
      if (expired) controller.abort();
    });
    const load = runtime.run("s", controller.signal, (cache, currentSignal) =>
      cache.remember("k", 60_000, () => {
        serviceSignal = currentSignal();
        started.resolve(undefined);
        return gate.promise;
      }));
    const caught = load.catch((error) => error);
    await started.promise;
    expired = true;
    expect(() => refreshDeadline(serviceSignal!)).not.toThrow();
    expect(reentered).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(serviceSignal!.aborted).toBe(true);
    expect(await caught).toMatchObject({ name: "AbortError" });
    gate.resolve("late");
    await turn();
    expect(await runtime.bind("s", freshSignal()).get("k")).toBeUndefined();
  });
});
