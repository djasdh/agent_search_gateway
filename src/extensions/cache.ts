/** 扩展持久缓存的请求级运行时：严格 JSON、同键单飞、独立取消与防迟到回写。 */

import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import { abortError, refreshDeadline, registerDeadlineCheck } from "../utils/timeout.js";
import type { CacheStore } from "./cache-store.js";

type CacheLoader = (signal: AbortSignal) => unknown | Promise<unknown>;

/** 插件可见的请求级缓存接口。 */
export interface PluginCache {
  get(key: string): Promise<unknown | undefined>;
  set(key: string, value: unknown, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
  remember(key: string, ttlMs: number, loader: CacheLoader): Promise<unknown>;
}

/** 进程级缓存运行时：裸 bind、正式请求上下文运行与统一关闭。 */
export interface CacheRuntime {
  /** 低层句柄：唯一身份但不带请求标记，适合单次调用或 loader 内部使用。 */
  bind(scope: string, signal: AbortSignal): PluginCache;
  /** 为一次真实请求绑定唯一 owner 并建立 ALS 请求上下文。 */
  run<T>(
    scope: string,
    signal: AbortSignal,
    run: (cache: PluginCache, currentSignal: () => AbortSignal) => T | Promise<T>,
  ): Promise<T>;
  close(): void;
}

interface Waiter {
  target: Job;
  source?: Job;
  signal: AbortSignal;
  resolve(json: string): void;
  reject(error: unknown): void;
}

/** 每次 bind/run 的唯一句柄身份；用于隔离请求并区分裸句柄与正式上下文。 */
type Owner = object;

interface ScopeContext {
  /** 只有 runtime.run 建立的正式请求上下文才携带 owner。 */
  requestOwner?: Owner;
  chain: readonly Job[];
}

interface Job {
  id: string;
  owner: Owner;
  controller: AbortController;
  /** 只给宿主其他服务继承的共享加载生命周期信号；结束时单独中止，不干扰 loader 可见信号。 */
  serviceController: AbortController;
  waiters: Set<Waiter>;
  /** 本任务 loader 发起、尚未结束的嵌套等待；既是依赖边也是结束时的释放集合。 */
  nested: Set<Waiter>;
  /** loader 实际运行上下文，取消时用于恢复它再派发中止事件。 */
  context?: ScopeContext;
}

interface Caller {
  signal: AbortSignal;
  job?: Job;
}

const MSG = {
  json: "缓存值必须是可无损序列化的 JSON 数据",
  store: "缓存存储操作失败",
  closed: "缓存运行时已关闭",
  corrupt: "缓存数据无法解析",
  reentrant: "缓存加载不允许同键重入",
  detached: "缓存句柄已脱离当前请求上下文",
} as const;

const ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;
/** 无效状态下返回的可传递中止信号；不向调用方同步抛错。 */
const ABORTED_SIGNAL = AbortSignal.abort();

/**
 * 刷新任务活跃等待方的宿主惰性期限探针：沿等待者的 source 边向上回溯到发起方，
 * 覆盖共享合并与嵌套子任务的多分支依赖；用 visited 避免重复遍历与环。
 */
function refreshActiveWaiters(job: Job): void {
  const pending: Job[] = [job];
  const seen = new Set<Job>();
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const waiter of [...current.waiters]) {
      if (!current.waiters.has(waiter)) continue;
      refreshDeadline(waiter.signal);
      if (waiter.source) pending.push(waiter.source);
    }
  }
}

class CacheError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CacheError";
  }
}

/** 宿主校验在事务提交前抛出的中止；用私有类型识别，不信任底层异常名。 */
class HostAbortError extends Error {
  constructor() {
    super("操作已取消");
    this.name = "AbortError";
  }
}

function cacheError(message: string): Error {
  return new CacheError(message);
}

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length === 0) throw cacheError("缓存键必须是非空字符串");
  if (key.includes("\0")) throw cacheError("缓存键不能包含 NUL");
  if (/[\uD800-\uDFFF]/u.test(key)) throw cacheError("缓存键必须是良构 Unicode");
  if (Buffer.byteLength(key, "utf8") > 4096) throw cacheError("缓存键过长");
}

function checkTtl(ttlMs: unknown): asserts ttlMs is number {
  if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw cacheError("缓存 TTL 必须是正安全整数");
  }
}

/** 从实际写入时刻起算过期时间，并确保与 now 相加不溢出。 */
function expiry(ttlMs: number, now: number): number {
  checkTtl(ttlMs);
  const at = now + ttlMs;
  if (!Number.isSafeInteger(at)) throw cacheError("缓存 TTL 与当前时间相加溢出");
  return at;
}

/** 判断原始值是否已由 JSON 原生表示；非有限数直接拒绝，其余容器返回 false。 */
function checkPrimitive(value: unknown): boolean {
  if (value === null) return true;
  const type = typeof value;
  if (type === "string" || type === "boolean") return true;
  if (type !== "number") return false;
  if (!Number.isFinite(value)) throw cacheError(MSG.json);
  return true;
}

function checkPrototype(value: object, array: boolean): void {
  const proto = Object.getPrototypeOf(value);
  if (array) {
    if (proto !== Array.prototype) throw cacheError(MSG.json);
    return;
  }
  if (proto !== Object.prototype && proto !== null) throw cacheError(MSG.json);
}

function ownEntryNames(value: object, array: boolean): string[] {
  if (Object.getOwnPropertySymbols(value).length) throw cacheError(MSG.json);
  const names = Object.getOwnPropertyNames(value);
  if (!array) {
    // 不可枚举自有属性会被 JSON.stringify 静默丢弃。
    if (names.length !== Object.keys(value).length) throw cacheError(MSG.json);
    return names;
  }
  const indices = names.filter((name) => name !== "length");
  // 数量等于 length 且索引规范，保证数组稠密且没有额外属性。
  if (indices.length !== (value as unknown[]).length) throw cacheError(MSG.json);
  return indices;
}

function checkArrayIndex(name: string, length: number): void {
  if (!ARRAY_INDEX_RE.test(name)) throw cacheError(MSG.json);
  if (Number(name) >= length) throw cacheError(MSG.json);
}

function checkEntry(value: object, name: string, array: boolean, stack: Set<object>): void {
  if (array) checkArrayIndex(name, (value as unknown[]).length);
  const descriptor = Object.getOwnPropertyDescriptor(value, name);
  if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
    throw cacheError(MSG.json);
  }
  checkJson(descriptor.value, stack);
}

function canTrack(value: unknown, stack: Set<object>): value is object {
  if (value === null || typeof value !== "object") return false;
  return !types.isProxy(value) && !stack.has(value);
}

/**
 * 严格校验 JSON 值：拒绝环、非 JSON 类型、Proxy 以及会被 JSON.stringify
 * 隐式丢失或替换的数据（非有限数、稀疏数组、访问器、非普通对象等）。
 */
function checkJson(value: unknown, stack = new Set<object>()): void {
  if (checkPrimitive(value)) return;
  if (!canTrack(value, stack)) throw cacheError(MSG.json);
  stack.add(value);
  try {
    const array = Array.isArray(value);
    checkPrototype(value, array);
    const names = ownEntryNames(value, array);
    for (const name of names) checkEntry(value, name, array, stack);
  } finally {
    stack.delete(value);
  }
}

function stringify(value: unknown): string {
  try {
    checkJson(value);
    const json = JSON.stringify(value);
    if (typeof json === "string") return json;
  } catch {
    // 统一脱敏为 CacheError，不回显原始值或底层异常。
  }
  throw cacheError(MSG.json);
}

function parseStored(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw cacheError(MSG.corrupt);
  }
}

export function createCacheRuntime(openStore: () => CacheStore): CacheRuntime {
  let store: CacheStore | undefined;
  let closed = false;
  const jobs = new Map<string, Job>();
  const context = new AsyncLocalStorage<ScopeContext>();

  /** 关闭后不再打开存储；开库异常统一脱敏为存储错误。 */
  function openCurrentStore(): CacheStore {
    if (closed) throw cacheError(MSG.closed);
    try {
      return store ??= openStore();
    } catch {
      throw cacheError(MSG.store);
    }
  }

  /** 所有存储访问统一按需打开并把底层异常脱敏；beforeAccess 的异常不归为存储异常。 */
  function withStore<T>(fn: (current: CacheStore) => T, beforeAccess?: () => void): T {
    const current = openCurrentStore();
    beforeAccess?.();
    try {
      return fn(current);
    } catch (error) {
      // 宿主校验/中止原样传播；底层存储异常一律脱敏，不按异常名透传。
      if (error instanceof HostAbortError || error instanceof CacheError) throw error;
      throw cacheError(MSG.store);
    }
  }

  function isActiveJob(job: Job): boolean {
    return jobs.get(job.id) === job && !job.controller.signal.aborted;
  }

  /** 新建共享加载任务并登记服务信号的惰性期限探针：刷新时带动所有活跃等待者。 */
  function createJob(id: string, owner: Owner): Job {
    const job: Job = {
      id,
      owner,
      controller: new AbortController(),
      serviceController: new AbortController(),
      waiters: new Set(),
      nested: new Set(),
    };
    let refreshing = false;
    registerDeadlineCheck(job.serviceController.signal, () => {
      if (refreshing || !isActiveJob(job)) return;
      refreshing = true;
      try {
        refreshActiveWaiters(job);
      } finally {
        refreshing = false;
      }
    });
    return job;
  }

  /** 取链中最后一个属于该句柄的任务；更内层任务已结束时不能回退借用外层任务。 */
  function lastOwnedJob(chain: readonly Job[], owner: Owner): Job | undefined {
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const job = chain[index]!;
      if (job.owner === owner) return job;
    }
    return undefined;
  }

  function currentLoaderJob(owner: Owner): Job | undefined {
    const ctx = context.getStore();
    return ctx ? lastOwnedJob(ctx.chain, owner) : undefined;
  }

  /**
   * 动态解析当前服务调用应继承的信号，与正式句柄的 lifecycleOf 校验保持一致：
   * 当前 ALS 中属于该 owner 的活跃 loader 使用其服务信号；只有当前请求 owner 可回退
   * 本次请求信号；关闭、脱离上下文、跨 owner 或任务失效均返回已中止信号而非同步抛错。
   */
  function serviceSignalOf(owner: Owner, requestSignal: AbortSignal): AbortSignal {
    if (closed) return ABORTED_SIGNAL;
    const job = currentLoaderJob(owner);
    if (job) {
      refreshActiveWaiters(job);
      if (!isActiveJob(job)) return ABORTED_SIGNAL;
      return job.serviceController.signal;
    }
    if (!requestMatches(owner)) return ABORTED_SIGNAL;
    if (!(requestSignal instanceof AbortSignal)) return ABORTED_SIGNAL;
    refreshDeadline(requestSignal);
    return requestSignal.aborted ? ABORTED_SIGNAL : requestSignal;
  }

  function requestMatches(owner: Owner): boolean {
    const ctx = context.getStore();
    return !!ctx && ctx.requestOwner === owner;
  }

  /** loader 内借用当前任务生命周期；普通请求先校验句柄信号，正式句柄脱离请求上下文即拒绝。 */
  function lifecycleOf(owner: Owner, handleSignal: AbortSignal, formal: boolean): Caller {
    if (closed) throw cacheError(MSG.closed);
    const job = currentLoaderJob(owner);
    if (job) {
      refreshActiveWaiters(job);
      if (!isActiveJob(job)) throw new HostAbortError();
      return { signal: job.controller.signal, job };
    }
    refreshDeadline(handleSignal);
    if (handleSignal.aborted) throw new HostAbortError();
    if (formal && !requestMatches(owner)) throw cacheError(MSG.detached);
    return { signal: handleSignal };
  }

  /** 统一任务清理：仅当该 job 仍是 Map 中的当前任务时移除，并通知所有等待者。 */
  function cleanupJob(job: Job, notify: (waiter: Waiter) => void): boolean {
    if (jobs.get(job.id) !== job) return false;
    jobs.delete(job.id);
    const waiters = [...job.waiters];
    job.waiters.clear();
    for (const waiter of waiters) notify(waiter);
    return true;
  }

  /** 父 loader 结束或失败时释放尚未完成的嵌套等待；无独立等待者的子任务立即作废。 */
  function releaseNested(job: Job): void {
    for (const waiter of [...job.nested]) {
      waiter.reject(abortError());
      const target = waiter.target;
      if (target.waiters.size === 0 && isActiveJob(target)) cancelJob(target);
    }
  }

  function completeJob(job: Job, json: string): void {
    if (!cleanupJob(job, (waiter) => waiter.resolve(json))) return;
    abortServices(job);
    releaseNested(job);
  }

  function failJob(job: Job, error: unknown): void {
    if (!cleanupJob(job, (waiter) => waiter.reject(error))) return;
    abortServices(job);
    releaseNested(job);
  }

  /** 在任务原上下文中派发中止，保证服务/插件监听器看到一致的 ALS 环境。 */
  function abortInJobContext(job: Job, abort: () => void): void {
    if (job.context) context.run(job.context, abort);
    else abort();
  }

  /** 每个 AbortController 最多中止一次，避免重复派发同一信号。 */
  function abortControllerOnce(job: Job, controller: AbortController): void {
    if (controller.signal.aborted) return;
    abortInJobContext(job, () => controller.abort());
  }

  /** 只中止宿主其他服务继承的服务信号；正常/异常结束时也不触发 loader 可见信号。 */
  function abortServices(job: Job): void {
    abortControllerOnce(job, job.serviceController);
  }

  function abortLoaderSignal(job: Job): void {
    abortControllerOnce(job, job.controller);
  }

  function cancelJob(job: Job): void {
    if (!cleanupJob(job, (waiter) => waiter.reject(abortError()))) return;
    abortServices(job);
    releaseNested(job);
    abortLoaderSignal(job);
  }

  function cancelKey(scope: string, key: string): void {
    const job = jobs.get(JSON.stringify([scope, key]));
    if (job) cancelJob(job);
  }

  function detachDependency(waiter: Waiter): void {
    if (waiter.source) waiter.source.nested.delete(waiter);
  }

  function addWaiter(job: Job, signal: AbortSignal, source?: Job): Promise<string> {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let waiter: Waiter;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        job.waiters.delete(waiter);
        detachDependency(waiter);
        fn();
      };
      const onAbort = () => {
        waiter.reject(abortError());
        // 最后一个等待者取消时作废任务；新调用可重新启动 loader。
        if (job.waiters.size === 0) cancelJob(job);
      };
      waiter = {
        target: job,
        source,
        signal,
        resolve: (json) => settle(() => resolve(json)),
        reject: (error) => settle(() => reject(error)),
      };
      if (source) source.nested.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
      job.waiters.add(waiter);
    });
  }

  /** 提交 loader 结果：写前与事务提交前都刷新期限，失效则回滚且不落库。 */
  function writeLoaded(
    job: Job,
    scope: string,
    key: string,
    ttlMs: number,
    json: string,
  ): void {
    const ensureActive = (): void => {
      refreshActiveWaiters(job);
      if (!isActiveJob(job)) throw new HostAbortError();
    };
    withStore((current) => {
      ensureActive();
      const now = Date.now();
      const at = expiry(ttlMs, now);
      current.set(scope, key, json, at, now, ensureActive);
    });
    // completeJob 内统一检查任务是否仍为当前任务后再通知等待者。
    completeJob(job, json);
  }

  async function runLoader(
    job: Job,
    scope: string,
    key: string,
    ttlMs: number,
    loader: CacheLoader,
  ): Promise<void> {
    try {
      const parent = context.getStore();
      const ctx: ScopeContext = {
        requestOwner: parent?.requestOwner,
        chain: parent ? [...parent.chain, job] : [job],
      };
      job.context = ctx;
      // async 包装让同步抛错也走微任务，同轮并发等待者能共享任务；
      // 同时保证 loader 返回的 thenable 也在当前 loader 上下文内执行。
      const value = await context.run(ctx, async () => loader(job.controller.signal));
      refreshActiveWaiters(job);
      if (!isActiveJob(job)) return;

      const json = stringify(value);
      writeLoaded(job, scope, key, ttlMs, json);
    } catch (error) {
      // loader 失败原样传播；JSON/存储错误已在各自入口脱敏为 CacheError。
      refreshActiveWaiters(job);
      failJob(job, error);
    }
  }

  /** 在途依赖环检测：source 已经（传递地）等待 target 时再等待即闭环。 */
  function dependsOn(source: Job, target: Job): boolean {
    const stack = [source];
    const seen = new Set<Job>();
    while (stack.length > 0) {
      const job = stack.pop()!;
      if (job === target) return true;
      if (seen.has(job)) continue;
      seen.add(job);
      for (const waiter of job.nested) stack.push(waiter.target);
    }
    return false;
  }

  function assertJoinable(existing: Job, caller: Caller): void {
    if (caller.job && dependsOn(existing, caller.job)) throw cacheError(MSG.reentrant);
  }

  /** 合并前校验依赖并刷新现有任务的所有等待方；全部过期时不复活旧任务。 */
  function prepareExisting(existing: Job, caller: Caller): void {
    assertJoinable(existing, caller);
    refreshActiveWaiters(existing);
  }

  function createHandle(
    scope: string,
    signal: AbortSignal,
    owner: Owner,
    formal: boolean,
  ): PluginCache {
    const currentCaller = () => lifecycleOf(owner, signal, formal);
    return {
      async get(key: string): Promise<unknown | undefined> {
        currentCaller();
        checkKey(key);
        const raw = withStore(
          (current) => current.get(scope, key, Date.now()),
          currentCaller,
        );
        return raw === undefined ? undefined : parseStored(raw);
      },

      async set(key: string, value: unknown, ttlMs: number): Promise<void> {
        currentCaller();
        checkKey(key);
        // 开库前预检 TTL 合法性及过期求和不溢出，避免非法 TTL 触碰存储。
        expiry(ttlMs, Date.now());
        const json = stringify(value);

        // 序列化后、首次开库后写前及事务提交前分别确认句柄仍有效。
        currentCaller();
        withStore((current) => {
          const now = Date.now();
          const at = expiry(ttlMs, now);
          current.set(scope, key, json, at, now, currentCaller);
        }, currentCaller);
        // 写入成功后同步取消同键等待者，迟到 loader 无法回写。
        cancelKey(scope, key);
      },

      async delete(key: string): Promise<void> {
        currentCaller();
        checkKey(key);
        withStore((current) => current.delete(scope, key, currentCaller), currentCaller);
        cancelKey(scope, key);
      },

      async remember(key: string, ttlMs: number, loader: CacheLoader): Promise<unknown> {
        const caller = currentCaller();
        checkKey(key);
        if (typeof loader !== "function") throw cacheError("缓存 loader 必须是函数");
        const now = Date.now();
        expiry(ttlMs, now);

        const id = JSON.stringify([scope, key]);
        const existing = jobs.get(id);
        if (existing) {
          prepareExisting(existing, caller);
          const live = currentCaller();
          if (isActiveJob(existing)) {
            return parseStored(await addWaiter(existing, live.signal, live.job));
          }
        }

        // 先查在途任务再读库，避免同键并发 miss 的重复 I/O；读库时间取开库之后。
        const raw = withStore(
          (current) => current.get(scope, key, Date.now()),
          currentCaller,
        );
        const liveCaller = currentCaller();
        if (raw !== undefined) return parseStored(raw);

        const job = createJob(id, owner);
        jobs.set(id, job);
        const waiter = addWaiter(job, liveCaller.signal, liveCaller.job);
        void runLoader(job, scope, key, ttlMs, loader);
        return parseStored(await waiter);
      },
    };
  }

  function bind(scope: string, signal: AbortSignal): PluginCache {
    if (closed) throw cacheError(MSG.closed);
    return createHandle(scope, signal, {}, false);
  }

  async function run<T>(
    scope: string,
    signal: AbortSignal,
    fn: (cache: PluginCache, currentSignal: () => AbortSignal) => T | Promise<T>,
  ): Promise<T> {
    if (closed) throw cacheError(MSG.closed);
    if (signal.aborted) throw abortError();
    const owner: Owner = {};
    const handle = createHandle(scope, signal, owner, true);
    const currentSignal = () => serviceSignalOf(owner, signal);
    return await context.run({ requestOwner: owner, chain: [] }, () => fn(handle, currentSignal));
  }

  function close(): void {
    if (closed) return;
    closed = true;
    for (const job of [...jobs.values()]) cancelJob(job);
    jobs.clear();
    context.disable();
    try {
      store?.close();
    } catch {
      throw cacheError("缓存存储关闭失败");
    } finally {
      store = undefined;
    }
  }

  return { bind, run, close };
}
