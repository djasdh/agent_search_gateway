import fc, { type AsyncCommand } from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCacheRuntime, type CacheRuntime, type PluginCache } from "../src/extensions/cache.js";
import { cacheStoreAvailable, createCacheStore } from "../src/extensions/cache-store.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";

const PROPERTY_ID = "cache.stateful";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);
const FUZZ = loadFuzzConfig(PROPERTY_ID, ACTIVE);

const SCOPES = ["acct-a:plugin-a", "acct-b:plugin-a"] as const;
type Scope = (typeof SCOPES)[number];
type Key = "k1" | "k2";
const ACTOR_SCOPE = [0, 0, 0, 1, 1] as const;
const SCOPE_ACTOR = [0, 3] as const;
const KEYS: readonly Key[] = ["k1", "k2"];
const TTLS = [5, 10, 20, 40] as const;
const SET_VALUES: readonly unknown[] = ["set-a", 0, false, null, "", { set: 1 }, ["set", 1]];
const BASE_TIME_MS = 1_000_000;
const loadValue = (id: number): unknown => ({ loader: id });
const failMessage = (id: number): string => `loader-fail-${id}`;

interface Entry { value: unknown; expiresAt: number }
interface Waiter {
  id: number; signal: AbortSignal; state: "pending" | "fulfilled" | "rejected";
  value?: unknown; errorName?: string; errorMessage?: string;
}
interface Job {
  id: number; scope: Scope; key: Key; ttlMs: number; value: unknown;
  waiters: Waiter[]; aborted: boolean; done: boolean;
}
interface Model {
  now: number; nextWaiterId: number; nextJobId: number; expectedWrites: number;
  cache: Map<string, Entry>; inflight: Map<string, Job>; jobs: Job[]; waiters: Waiter[];
}
interface Actor { controller: AbortController; cache: PluginCache }
interface Gate {
  signal: AbortSignal;
  outcome?: { ok: true; value: unknown } | { ok: false; error: Error };
  resolve(value: unknown): void; reject(error: Error): void;
}
interface ActualWaiter { settled: boolean; value?: unknown; error?: unknown }
interface World {
  runtime: CacheRuntime; actors: Actor[]; storeClosed: boolean; writes: number;
  loaderCalls: number; extraLoaderCalls: number; invocations: Map<number, number>;
  gates: Map<number, Gate>; waiters: Map<number, ActualWaiter>;
}
type Plan = { kind: "join" | "hit"; waiter: Waiter } | { kind: "start"; waiter: Waiter; jobId: number };

const slot = (scope: Scope, key: Key): string => `${scope}\0${key}`;
const scopeOf = (actor: number): Scope => SCOPES[ACTOR_SCOPE[actor]!];

function liveEntry(model: Model, scope: Scope, key: Key): Entry | undefined {
  const entry = model.cache.get(slot(scope, key));
  return entry && entry.expiresAt > model.now ? entry : undefined;
}
function createWaiter(model: Model, signal: AbortSignal): Waiter {
  const waiter: Waiter = { id: model.nextWaiterId++, signal, state: "pending" };
  model.waiters.push(waiter);
  return waiter;
}
function fulfill(waiter: Waiter, value: unknown): void {
  waiter.state = "fulfilled"; waiter.value = value;
}
function reject(waiter: Waiter, name: string, message?: string): void {
  waiter.state = "rejected"; waiter.errorName = name; waiter.errorMessage = message;
}
function createJob(model: Model, scope: Scope, key: Key, ttlMs: number): Job {
  const id = model.nextJobId++;
  const job: Job = {
    id, scope, key, ttlMs, value: loadValue(id), waiters: [], aborted: false, done: false,
  };
  model.jobs.push(job);
  model.inflight.set(slot(scope, key), job);
  return job;
}
function planRemember(model: Model, scope: Scope, key: Key, ttlMs: number, signal: AbortSignal): Plan {
  const waiter = createWaiter(model, signal);
  const existing = model.inflight.get(slot(scope, key));
  if (existing) {
    existing.waiters.push(waiter);
    return { kind: "join", waiter };
  }
  const entry = liveEntry(model, scope, key);
  if (entry) {
    fulfill(waiter, entry.value);
    return { kind: "hit", waiter };
  }
  const job = createJob(model, scope, key, ttlMs);
  job.waiters.push(waiter);
  return { kind: "start", waiter, jobId: job.id };
}
function invalidateJob(model: Model, job: Job): void {
  const id = slot(job.scope, job.key);
  if (model.inflight.get(id) !== job) return;
  model.inflight.delete(id);
  job.aborted = true;
  for (const waiter of job.waiters) {
    if (waiter.state === "pending") reject(waiter, "AbortError");
  }
  job.waiters = [];
}
function cancelActor(model: Model, signal: AbortSignal): void {
  for (const job of [...model.inflight.values()]) {
    for (const waiter of job.waiters) {
      if (waiter.signal === signal) reject(waiter, "AbortError");
    }
    job.waiters = job.waiters.filter((waiter) => waiter.signal !== signal);
    if (job.waiters.length === 0) invalidateJob(model, job);
  }
}
function settleWaiters(job: Job, settle: (waiter: Waiter) => void): void {
  for (const waiter of job.waiters) {
    if (waiter.state === "pending") settle(waiter);
  }
  job.waiters = [];
}
function settleLoader(model: Model, job: Job, ok: boolean): void {
  const id = slot(job.scope, job.key);
  if (model.inflight.get(id) !== job) return;
  model.inflight.delete(id);
  if (ok) {
    model.expectedWrites += 1;
    model.cache.set(id, { value: job.value, expiresAt: model.now + job.ttlMs });
    settleWaiters(job, (waiter) => fulfill(waiter, job.value));
    return;
  }
  settleWaiters(job, (waiter) => reject(waiter, "Error", failMessage(job.id)));
}
function loaderCallback(world: World, jobId: number): (signal: AbortSignal) => Promise<unknown> {
  return (signal: AbortSignal) =>
    new Promise<unknown>((resolveGate, rejectGate) => {
      world.loaderCalls += 1;
      world.invocations.set(jobId, (world.invocations.get(jobId) ?? 0) + 1);
      const gate: Gate = {
        signal,
        resolve: (value) => { gate.outcome = { ok: true, value }; resolveGate(value); },
        reject: (error) => { gate.outcome = { ok: false, error }; rejectGate(error); },
      };
      world.gates.set(jobId, gate);
    });
}
function forbiddenLoader(world: World): () => unknown {
  return () => { world.extraLoaderCalls += 1; return "unexpected"; };
}
function trackWaiter(world: World, waiter: Waiter, promise: Promise<unknown>): void {
  const actual: ActualWaiter = { settled: false };
  world.waiters.set(waiter.id, actual);
  promise.then(
    (value) => { actual.settled = true; actual.value = value; },
    (error: unknown) => { actual.settled = true; actual.error = error; },
  );
}

function createWorld(): World {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME_MS);
  let world: World;
  const runtime = createCacheRuntime(() => {
    const store = createCacheStore({ path: ":memory:", maxBytes: 1_000_000, maxEntries: 100 });
    const close = store.close.bind(store);
    store.close = () => { world.storeClosed = true; close(); };
    const set = store.set.bind(store);
    store.set = (...args) => {
      set(...args);
      world.writes += 1;
    };
    return store;
  });
  const actors = ACTOR_SCOPE.map((index) => {
    const controller = new AbortController();
    return { controller, cache: runtime.bind(SCOPES[index], controller.signal) };
  });
  world = {
    runtime, actors, storeClosed: false, writes: 0, loaderCalls: 0, extraLoaderCalls: 0,
    invocations: new Map(), gates: new Map(), waiters: new Map(),
  };
  return world;
}
function assertLoaders(model: Model, world: World): void {
  expect(world.loaderCalls, "实际 loader 调用数").toBe(model.jobs.length);
  expect(world.extraLoaderCalls, "命中或共享等待者时不应调用 loader").toBe(0);
  expect(world.invocations.size, "每个 loader 应仅启动一次").toBe(model.jobs.length);
  expect(world.writes, "已结算 loader 与显式写入应与模型一致").toBe(model.expectedWrites);
  const signals = new Set<AbortSignal>();
  for (const job of model.jobs) {
    const gate = world.gates.get(job.id);
    expect(gate, `loader #${job.id} 应已启动`).toBeDefined();
    expect(world.invocations.get(job.id), `loader #${job.id} 调用次数`).toBe(1);
    if (!job.done) {
      const label = job.aborted ? "取消后应中止" : "等待中不应中止";
      expect(gate!.signal.aborted, `loader #${job.id} ${label}`).toBe(job.aborted);
    } else if (gate!.outcome?.ok) {
      expect(gate!.outcome.value, `loader #${job.id} 已完成值`).toEqual(job.value);
    } else {
      expect(gate!.outcome?.error.message, `loader #${job.id} 失败值`).toBe(failMessage(job.id));
    }
    expect(signals.has(gate!.signal), `loader #${job.id} 信号应独立`).toBe(false);
    signals.add(gate!.signal);
  }
}
function assertOutcome(waiter: Waiter, actual: ActualWaiter): void {
  if (waiter.state === "pending") {
    expect(actual.settled, `等待者 #${waiter.id} 应仍在等待`).toBe(false);
    return;
  }
  expect(actual.settled, `等待者 #${waiter.id} 应已结算`).toBe(true);
  if (waiter.state === "fulfilled") {
    expect(actual.error, `等待者 #${waiter.id} 不应失败`).toBeUndefined();
    expect(actual.value, `等待者 #${waiter.id} 值`).toEqual(waiter.value);
    return;
  }
  expect(actual.value, `等待者 #${waiter.id} 失败时不应有值`).toBeUndefined();
  expect(actual.error, `等待者 #${waiter.id} 应为错误`).toBeInstanceOf(Error);
  const error = actual.error as Error;
  expect(error.name, `等待者 #${waiter.id} 错误类型`).toBe(waiter.errorName);
  if (waiter.errorMessage !== undefined) {
    expect(error.message, `等待者 #${waiter.id} 错误消息`).toBe(waiter.errorMessage);
  }
}
function assertWaiters(model: Model, world: World): void {
  expect(world.waiters.size, "真实等待者数应与模型一致").toBe(model.waiters.length);
  for (const waiter of model.waiters) {
    const actual = world.waiters.get(waiter.id);
    expect(actual, `缺少等待者 #${waiter.id}`).toBeDefined();
    assertOutcome(waiter, actual!);
  }
}
function cachedValue(model: Model, entry: Entry | undefined): unknown {
  return entry !== undefined && entry.expiresAt > model.now ? entry.value : undefined;
}

async function assertCache(model: Model, world: World, includeExpired: boolean): Promise<void> {
  for (let i = 0; i < SCOPES.length; i += 1) {
    const scope = SCOPES[i]!;
    const cache = world.actors[SCOPE_ACTOR[i]!]!.cache;
    for (const key of KEYS) {
      const entry = model.cache.get(slot(scope, key));
      const expired = entry !== undefined && entry.expiresAt <= model.now;
      if (!includeExpired && expired) continue;
      expect(await cache.get(key), `缓存 ${scope}/${key}`).toEqual(cachedValue(model, entry));
    }
  }
}
async function assertWorld(model: Model, world: World): Promise<void> {
  expect(Date.now(), "虚拟时钟同步").toBe(model.now);
  expect(vi.getTimerCount(), "不应遗留计时器").toBe(0);
  assertLoaders(model, world);
  assertWaiters(model, world);
  await assertCache(model, world, false);
}
async function flushAndAssert(model: Model, world: World): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await assertWorld(model, world);
}
async function settleLateLoaders(model: Model, world: World): Promise<void> {
  for (const job of model.jobs) {
    if (job.done) continue;
    job.done = true;
    const gate = world.gates.get(job.id)!;
    if (job.id % 2 === 0) gate.resolve(job.value);
    else gate.reject(new Error(failMessage(job.id)));
  }
  await vi.advanceTimersByTimeAsync(0);
}
async function shutdownAndAssert(model: Model, world: World): Promise<void> {
  await assertCache(model, world, true);
  for (const job of [...model.inflight.values()]) invalidateJob(model, job);
  world.runtime.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(world.storeClosed, "关闭运行时应释放 SQLite 句柄").toBe(true);
  assertLoaders(model, world);
  assertWaiters(model, world);
  expect(vi.getTimerCount(), "关闭后不得遗留计时器").toBe(0);
  const writesBefore = world.writes;
  const callsBefore = world.loaderCalls;
  await settleLateLoaders(model, world);
  expect(world.writes, "关闭后迟到完成不得写回").toBe(writesBefore);
  expect(world.loaderCalls, "关闭后迟到完成不得重新触发 loader").toBe(callsBefore);
  assertLoaders(model, world);
  assertWaiters(model, world);
  await expect(world.actors[0]!.cache.get(KEYS[0]!)).rejects.toMatchObject({ name: "CacheError" });
}
type Step = (model: Model, world: World) => Promise<void>;
function makeCommand(label: string, step: Step, canRun: (model: Model) => boolean = () => true): AsyncCommand<Model, World> {
  return {
    check: (model) => canRun(model),
    run: async (model, world) => {
      await step(model, world);
      await flushAndAssert(model, world);
    },
    toString: () => label,
  };
}
async function rememberStep(actorIdx: number, keyIdx: number, ttlMs: number, model: Model, world: World): Promise<void> {
  const key = KEYS[keyIdx]!;
  const actor = world.actors[actorIdx]!;
  const plan = planRemember(model, scopeOf(actorIdx), key, ttlMs, actor.controller.signal);
  const loader = plan.kind === "start" ? loaderCallback(world, plan.jobId) : forbiddenLoader(world);
  trackWaiter(world, plan.waiter, actor.cache.remember(key, ttlMs, loader));
}
async function cancelStep(actorIdx: number, model: Model, world: World): Promise<void> {
  const actor = world.actors[actorIdx]!;
  const oldSignal = actor.controller.signal;
  actor.controller.abort();
  cancelActor(model, oldSignal);
  actor.controller = new AbortController();
  actor.cache = world.runtime.bind(scopeOf(actorIdx), actor.controller.signal);
}
async function setStep(actorIdx: number, keyIdx: number, valueIdx: number, ttlMs: number, model: Model, world: World): Promise<void> {
  const scope = scopeOf(actorIdx);
  const key = KEYS[keyIdx]!;
  const id = slot(scope, key);
  const value = SET_VALUES[valueIdx];
  model.expectedWrites += 1;
  model.cache.set(id, { value, expiresAt: model.now + ttlMs });
  const job = model.inflight.get(id);
  if (job) invalidateJob(model, job);
  await world.actors[actorIdx]!.cache.set(key, value, ttlMs);
}
async function deleteStep(actorIdx: number, keyIdx: number, model: Model, world: World): Promise<void> {
  const scope = scopeOf(actorIdx);
  const key = KEYS[keyIdx]!;
  const id = slot(scope, key);
  model.cache.delete(id);
  const job = model.inflight.get(id);
  if (job) invalidateJob(model, job);
  await world.actors[actorIdx]!.cache.delete(key);
}
async function getStep(actorIdx: number, keyIdx: number, model: Model, world: World): Promise<void> {
  const scope = scopeOf(actorIdx);
  const key = KEYS[keyIdx]!;
  const actual = await world.actors[actorIdx]!.cache.get(key);
  expect(actual, `显式读取 ${scope}/${key}`).toEqual(liveEntry(model, scope, key)?.value);
}
async function completeStep(ok: boolean, newest: boolean, model: Model, world: World): Promise<void> {
  const pending = model.jobs.filter((job) => !job.done);
  const job = newest ? pending[pending.length - 1] : pending[0];
  expect(job, "completeLoader 需要待完成的 loader").toBeDefined();
  job!.done = true;
  const gate = world.gates.get(job!.id);
  expect(gate, `loader #${job!.id} 应已启动`).toBeDefined();
  if (ok) gate!.resolve(job!.value);
  else gate!.reject(new Error(failMessage(job!.id)));
  settleLoader(model, job!, ok);
}
async function advanceStep(ms: number, model: Model): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  model.now += ms;
}

const actorArb = fc.constantFrom(0, 1, 2, 3, 4);
const keyArb = fc.constantFrom(0, 1);
const ttlArb = fc.constantFrom(...TTLS);
const rememberArb = fc.tuple(actorArb, keyArb, ttlArb).map(([actor, key, ttl]) =>
  makeCommand(`remember(a${actor},${KEYS[key]},ttl=${ttl})`, (m, w) => rememberStep(actor, key, ttl, m, w)));
const cancelArb = actorArb.map((actor) =>
  makeCommand(`cancel(a${actor})`, (m, w) => cancelStep(actor, m, w)));
const setArb = fc.tuple(actorArb, keyArb, fc.constantFrom(0, 1, 2, 3, 4, 5, 6), ttlArb).map(([actor, key, value, ttl]) =>
  makeCommand(`set(a${actor},${KEYS[key]},${value},ttl=${ttl})`, (m, w) => setStep(actor, key, value, ttl, m, w)));
const deleteArb = fc.tuple(actorArb, keyArb).map(([actor, key]) =>
  makeCommand(`delete(a${actor},${KEYS[key]})`, (m, w) => deleteStep(actor, key, m, w)));
const getArb = fc.tuple(actorArb, keyArb).map(([actor, key]) =>
  makeCommand(`get(a${actor},${KEYS[key]})`, (m, w) => getStep(actor, key, m, w)));
const completeArb = fc.tuple(fc.boolean(), fc.boolean()).map(([ok, newest]) =>
  makeCommand(`completeLoader(${ok ? "ok" : "fail"},${newest ? "newest" : "oldest"})`,
    (m, w) => completeStep(ok, newest, m, w),
    (m) => m.jobs.some((job) => !job.done)));
const advanceArb = fc
  .oneof(fc.constantFrom(0, 1, 4, 5, 6, 9, 10, 11, 19, 20, 21, 39, 40, 41), fc.integer({ min: 0, max: 45 }))
  .map((ms) => makeCommand(`advance(${ms}ms)`, (m) => advanceStep(ms, m)));

const commandsArb = fc.commands(
  [rememberArb, rememberArb, rememberArb, rememberArb, completeArb, completeArb, cancelArb, cancelArb, setArb, deleteArb, getArb, advanceArb, advanceArb],
  { maxCommands: 15, size: "max", ...(FUZZ.replayPath ? { replayPath: FUZZ.replayPath } : {}) },
);

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe.skipIf(!cacheStoreAvailable())("插件持久缓存有状态 fuzz：冷并发合并、取消、TTL、隔离、重试与迟到隔离", () => {
  it.skipIf(!ACTIVE)("cache.stateful", { timeout: 30_000 }, async () => {
    await fc.assert(
      fc.asyncProperty(commandsArb, async (commands) => {
        const world = createWorld();
        let modelRef: Model | undefined;
        try {
          await fc.asyncModelRun(() => {
            const model: Model = {
              now: Date.now(), nextWaiterId: 1, nextJobId: 1, expectedWrites: 0,
              cache: new Map(), inflight: new Map(), jobs: [], waiters: [],
            };
            modelRef = model;
            return { model, real: world };
          }, commands);
          await shutdownAndAssert(modelRef!, world);
        } finally {
          world.runtime.close();
          vi.clearAllTimers();
          vi.unstubAllGlobals();
          vi.useRealTimers();
        }
      }),
      FUZZ.options,
    );
  });
});
