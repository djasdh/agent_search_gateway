/** 扩展向量索引的请求级运行时：校验、去重、单飞提交、重建与脱敏错误。 */

import type { SearchCandidate } from "../engines/provider.js";
import {
  createIndexStore,
  type IndexHit,
  type IndexSegment,
  type IndexStore,
} from "../search/embedding/store.js";
import type { EmbeddingProvider } from "../search/embedding/provider.js";
import type { EmbedKind } from "../search/embedding/types.js";
import type { Settings } from "../settings/index.js";
import {
  abortError,
  isAbortLikeError,
  raceWithAbort,
  refreshDeadline,
  registerDeadlineCheck,
} from "../utils/timeout.js";
import { currentSignal, type ServiceSignal } from "./service-signal.js";
import {
  IndexError,
  buildIndexNamespace,
  indexError,
  parseIndexCandidate,
  readEmbeddingVectors,
  requireIndexString,
  sha256Text,
  validStoredVector,
  validateIndexIdentity,
  validateIndexLimit,
  validateIndexQuery,
  validateIndexRuntimeOptions,
} from "./vector-index-rules.js";

export { IndexError };

/** 插件可见的向量索引接口。 */
export interface PluginIndex {
  put(candidate: SearchCandidate): Promise<void>;
  search(query: string, limit: number): Promise<IndexHit[]>;
  delete(identity: string): Promise<void>;
}

/** 进程级向量索引运行时：按请求绑定作用域与取消信号源，统一关闭。 */
export interface IndexRuntime {
  bind(
    scope: string,
    signal: ServiceSignal,
    objectPlugins: ReadonlyMap<string, unknown>,
  ): PluginIndex;
  close(): void;
}

export interface IndexRuntimeOptions {
  path: string;
  provider: EmbeddingProvider;
  dim: number;
  embedding: Settings["embedding"];
}

interface LifecycleContext {
  ensureActive(): void;
  isAborted(): boolean;
}

interface JobWaiter {
  signal: AbortSignal;
  resolve(): void;
  reject(error: unknown): void;
}

interface PutJob {
  key: string;
  identity: string;
  submission: string;
  generation: number;
  controller: AbortController;
  waiters: Set<JobWaiter>;
}

type StaleEntry = ReturnType<IndexStore["stale"]>[number];

const MSG = {
  closed: "向量索引运行期已关闭",
  store: "向量索引存储操作失败",
  open: "向量索引存储打开失败",
  close: "向量索引存储关闭失败",
  embed: "向量生成失败",
  stale: "向量索引提交已失效",
} as const;

function sanitizeError(error: unknown): Error {
  if (error instanceof IndexError) return error;
  if (isAbortLikeError(error)) return abortError();
  return indexError("向量索引操作失败");
}

function collectSegmentContent(segments: readonly IndexSegment[]): {
  hashes: string[];
  texts: Map<string, string>;
} {
  const texts = new Map<string, string>();
  for (const segment of segments) {
    if (!texts.has(segment.hash)) texts.set(segment.hash, segment.text);
  }
  return { hashes: [...texts.keys()], texts };
}

function alignVectors(
  segments: readonly IndexSegment[],
  vectors: ReadonlyMap<string, Float32Array>,
): Float32Array[] {
  const aligned = new Array<Float32Array>(segments.length);
  for (let index = 0; index < segments.length; index += 1) {
    const vector = vectors.get(segments[index]!.hash);
    if (!vector) throw indexError("索引向量缺失");
    aligned[index] = vector;
  }
  return aligned;
}

function identityTaskKey(scope: string, identity: string): string {
  return JSON.stringify([scope, identity]);
}

function submissionDigest(segments: readonly IndexSegment[]): string {
  const metadata = segments.map((segment) => [
    segment.ref,
    segment.key ?? null,
    segment.version ?? null,
    segment.range[0],
    segment.range[1],
    segment.hash,
  ]);
  return sha256Text(JSON.stringify(metadata));
}

function createJob(
  key: string,
  identity: string,
  submission: string,
  generation: number,
): PutJob {
  return {
    key,
    identity,
    submission,
    generation,
    controller: new AbortController(),
    waiters: new Set(),
  };
}

/** 创建进程级索引运行期；构造阶段不打开数据库。 */
export function createIndexRuntime(options: IndexRuntimeOptions): IndexRuntime {
  validateIndexRuntimeOptions(options);
  const { path, dim, embedding, provider } = options;
  const scopeNamespace = buildIndexNamespace(provider, dim, embedding);
  const closeController = new AbortController();
  const jobs = new Map<string, PutJob>();
  let store: IndexStore | undefined;
  let closed = false;

  function openCurrentStore(): IndexStore {
    if (closed) throw abortError();
    if (store) return store;
    try {
      store = createIndexStore({ path, namespace: scopeNamespace, dim });
      return store;
    } catch (error) {
      store = undefined;
      if (isAbortLikeError(error)) throw abortError();
      throw indexError(MSG.open);
    }
  }

  function storeCall<T>(fn: (current: IndexStore) => T, ctx: LifecycleContext): T {
    ctx.ensureActive();
    const current = openCurrentStore();
    try {
      return fn(current);
    } catch (error) {
      if (error instanceof IndexError) throw error;
      if (isAbortLikeError(error) || ctx.isAborted() || closed) throw abortError();
      throw indexError(MSG.store);
    }
  }

  function ensureSignalActive(signal: AbortSignal): void {
    if (closed) throw abortError();
    refreshDeadline(signal);
    if (closed || signal.aborted) throw abortError();
  }

  function assertCallable(signal: AbortSignal): void {
    if (closed) throw indexError(MSG.closed);
    ensureSignalActive(signal);
  }

  function directContext(signal: AbortSignal): LifecycleContext {
    return {
      ensureActive: () => ensureSignalActive(signal),
      isAborted: () => closed || signal.aborted,
    };
  }

  function isJobActive(job: PutJob): boolean {
    return jobs.get(job.key) === job && !job.controller.signal.aborted && job.waiters.size > 0;
  }

  function refreshJobWaiters(job: PutJob): void {
    for (const waiter of [...job.waiters]) {
      if (job.waiters.has(waiter)) refreshDeadline(waiter.signal);
    }
  }

  function ensureJobActive(job: PutJob): void {
    refreshJobWaiters(job);
    if (closed || !isJobActive(job)) throw abortError();
  }

  function jobContext(job: PutJob): LifecycleContext {
    return {
      ensureActive: () => ensureJobActive(job),
      isAborted: () => closed || !isJobActive(job),
    };
  }

  function registerJobDeadline(job: PutJob): void {
    let refreshing = false;
    registerDeadlineCheck(job.controller.signal, () => {
      if (refreshing || !isJobActive(job)) return;
      refreshing = true;
      try {
        refreshJobWaiters(job);
      } finally {
        refreshing = false;
      }
    });
  }

  function hostSignalFor(signal: AbortSignal): AbortSignal {
    const hostSignal = AbortSignal.any([signal, closeController.signal]);
    registerDeadlineCheck(hostSignal, () => refreshDeadline(signal));
    return hostSignal;
  }

  function cancelJob(job: PutJob, reason: Error = abortError()): void {
    if (jobs.get(job.key) === job) jobs.delete(job.key);
    const waiters = [...job.waiters];
    job.waiters.clear();
    job.controller.abort();
    for (const waiter of waiters) waiter.reject(reason);
  }

  function finishJob(job: PutJob, error?: unknown): void {
    if (jobs.get(job.key) === job) jobs.delete(job.key);
    const waiters = [...job.waiters];
    job.waiters.clear();
    for (const waiter of waiters) {
      if (error === undefined) waiter.resolve();
      else waiter.reject(error);
    }
  }

  function invalidateIdentityJob(scope: string, identity: string): void {
    const job = jobs.get(identityTaskKey(scope, identity));
    if (job) cancelJob(job, indexError(MSG.stale));
  }

  function findJoinableJob(
    scope: string,
    identity: string,
    taskKey: string,
    submission: string,
    signal: AbortSignal,
  ): PutJob | undefined {
    const existing = jobs.get(taskKey);
    if (!existing || existing.submission !== submission) return undefined;
    refreshJobWaiters(existing);
    if (!isJobActive(existing)) return undefined;
    const current = storeCall(
      (storeInstance) => storeInstance.currentGeneration(scope, identity),
      directContext(signal),
    );
    return current === existing.generation ? existing : undefined;
  }

  function addJobWaiter(job: PutJob, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      function onAbort(): void {
        if (!job.waiters.delete(waiter)) return;
        waiter.reject(abortError());
        if (job.waiters.size === 0) cancelJob(job);
      }
      const waiter: JobWaiter = {
        signal,
        resolve: () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      job.waiters.add(waiter);
    });
  }

  async function embedTexts(
    texts: string[],
    kind: EmbedKind,
    signal: AbortSignal,
    ctx: LifecycleContext,
  ): Promise<Float32Array[]> {
    ctx.ensureActive();
    let result: unknown;
    try {
      const pending = Promise.resolve().then(() => {
        ctx.ensureActive();
        if (signal.aborted || closed) throw abortError();
        return provider.embed(texts, kind, signal);
      });
      result = await raceWithAbort(pending, signal);
    } catch {
      if (ctx.isAborted() || signal.aborted) throw abortError();
      throw indexError(MSG.embed);
    }
    ctx.ensureActive();
    return readEmbeddingVectors(result, texts.length, dim);
  }

  async function resolveVectors(
    scope: string,
    segments: readonly IndexSegment[],
    ctx: LifecycleContext,
    signal: AbortSignal,
  ): Promise<Map<string, Float32Array>> {
    const { hashes, texts } = collectSegmentContent(segments);
    const resolved = storeCall((current) => current.vectors(scope, hashes), ctx);
    for (const [hash, stored] of resolved) {
      if (!validStoredVector(stored, dim)) resolved.delete(hash);
    }
    const missing = hashes.filter((hash) => !resolved.has(hash));
    if (missing.length === 0) return resolved;
    const missingTexts = missing.map((hash) => texts.get(hash)!);
    const embedded = await embedTexts(missingTexts, "passage", signal, ctx);
    for (let index = 0; index < missing.length; index += 1) {
      resolved.set(missing[index]!, embedded[index]!);
    }
    return resolved;
  }

  async function runPutJob(job: PutJob, scope: string, segments: readonly IndexSegment[]): Promise<void> {
    const ctx = jobContext(job);
    try {
      const vectors = await resolveVectors(scope, segments, ctx, job.controller.signal);
      ctx.ensureActive();
      const aligned = alignVectors(segments, vectors);
      const committed = storeCall(
        (current) =>
          current.replace(scope, job.identity, job.generation, segments, aligned, ctx.ensureActive),
        ctx,
      );
      if (!committed) throw indexError(MSG.stale);
      finishJob(job);
    } catch (error) {
      finishJob(job, sanitizeError(error));
    }
  }

  async function putCandidate(
    scope: string,
    source: ServiceSignal,
    objectPlugins: ReadonlyMap<string, unknown>,
    candidate: SearchCandidate,
  ): Promise<void> {
    const signal = currentSignal(source);
    assertCallable(signal);
    const parsed = parseIndexCandidate(candidate, objectPlugins);
    assertCallable(signal);
    const taskKey = identityTaskKey(scope, parsed.identity);
    const submission = submissionDigest(parsed.segments);
    const joinable = findJoinableJob(scope, parsed.identity, taskKey, submission, signal);
    if (joinable) {
      await addJobWaiter(joinable, signal);
      return;
    }
    const existing = jobs.get(taskKey);
    const generation = storeCall(
      (current) => current.reserve(scope, parsed.identity, () => ensureSignalActive(signal)),
      directContext(signal),
    );
    if (existing) cancelJob(existing, indexError(MSG.stale));
    const job = createJob(taskKey, parsed.identity, submission, generation);
    registerJobDeadline(job);
    jobs.set(taskKey, job);
    const waiter = addJobWaiter(job, signal);
    void runPutJob(job, scope, parsed.segments);
    await waiter;
  }

  async function rebuildStaleObjects(
    scope: string,
    ctx: LifecycleContext,
    hostSignal: AbortSignal,
  ): Promise<void> {
    const stale = storeCall((current) => current.stale(scope), ctx);
    if (stale.length === 0) return;
    const segments = stale.flatMap((entry) => entry.segments);
    if (segments.length === 0) return;
    const vectors = await resolveVectors(scope, segments, ctx, hostSignal);
    for (const entry of stale) rebuildStaleEntry(scope, entry, vectors, ctx);
  }

  function rebuildStaleEntry(
    scope: string,
    entry: StaleEntry,
    vectors: ReadonlyMap<string, Float32Array>,
    ctx: LifecycleContext,
  ): void {
    const aligned = alignVectors(entry.segments, vectors);
    storeCall(
      (current) =>
        current.rebuild(scope, entry.identity, entry.generation, entry.segments, aligned, ctx.ensureActive),
      ctx,
    );
  }

  async function searchIndex(
    scope: string,
    source: ServiceSignal,
    query: string,
    limit: number,
  ): Promise<IndexHit[]> {
    const signal = currentSignal(source);
    assertCallable(signal);
    const checkedQuery = validateIndexQuery(query);
    const checkedLimit = validateIndexLimit(limit);
    const ctx = directContext(signal);
    const hostSignal = hostSignalFor(signal);
    await rebuildStaleObjects(scope, ctx, hostSignal);
    ctx.ensureActive();
    const queryVectors = await embedTexts([checkedQuery], "query", hostSignal, ctx);
    const hits = storeCall(
      (current) => current.knn(scope, queryVectors[0]!, checkedLimit),
      ctx,
    );
    ctx.ensureActive();
    return hits;
  }

  async function deleteIndex(scope: string, source: ServiceSignal, identity: string): Promise<void> {
    const signal = currentSignal(source);
    assertCallable(signal);
    const checkedIdentity = validateIndexIdentity(identity);
    const ctx = directContext(signal);
    storeCall(
      (current) => current.delete(scope, checkedIdentity, ctx.ensureActive),
      ctx,
    );
    invalidateIdentityJob(scope, checkedIdentity);
  }

  function bind(
    rawScope: string,
    source: ServiceSignal,
    objectPlugins: ReadonlyMap<string, unknown>,
  ): PluginIndex {
    const scope = closed ? rawScope : requireIndexString(rawScope, "索引作用域", false);
    const plugins = objectPlugins ?? new Map<string, unknown>();
    return {
      put: (candidate) => putCandidate(scope, source, plugins, candidate),
      search: (query, limit) => searchIndex(scope, source, query, limit),
      delete: (identity) => deleteIndex(scope, source, identity),
    };
  }

  function close(): void {
    if (closed) return;
    closed = true;
    closeController.abort();
    for (const job of [...jobs.values()]) cancelJob(job);
    jobs.clear();
    const current = store;
    store = undefined;
    if (!current) return;
    try {
      current.close();
    } catch {
      throw indexError(MSG.close);
    }
  }

  return { bind, close };
}
