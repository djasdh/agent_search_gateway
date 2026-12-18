/** 插件向量索引有状态 fuzz：随机写入/覆盖/删除/重启/账户切换/失败取消与模型重建。 */
import fc, { type AsyncCommand } from "fast-check";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LineRange, SearchCandidate } from "../src/engines/provider.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
import type { EmbedKind, EmbedResult } from "../src/search/embedding/types.js";
import { indexStoreAvailable } from "../src/search/embedding/store.js";
import {
  createIndexRuntime,
  type IndexRuntime,
  type PluginIndex,
} from "../src/extensions/vector-index.js";
import type { Settings } from "../src/settings/index.js";
import { FakeEmbeddingProvider } from "./helpers/fakes.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";
import { makeSettings } from "./helpers/settings.js";

const PROPERTY_ID = "index.stateful";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);
const FUZZ = loadFuzzConfig(PROPERTY_ID, ACTIVE);

const DIM = 4;
const BASE_TIME_MS = 1_000_000;
const OBJECT_PLUGINS: ReadonlyMap<string, unknown> = new Map([["example", {}]]);
const SCOPES = ["acct-a:plugin-a", "acct-b:plugin-a", "acct-a:plugin-b"] as const;
type Scope = (typeof SCOPES)[number];
const VERSIONS = ["v1", "v2"] as const;
const QUERIES = ["alpha", "red line", "second-top", "x", "gamma", "z"] as const;
const EMBEDDING: Settings["embedding"] = makeSettings({
  embedding: { base_url: "http://embed.test/v1", max_input_chars: 500 },
}).embedding;

interface Identity { ref: string; key?: string; identity: string }
const IDENTITIES: readonly Identity[] = [
  { ref: "example@item/a", key: "obj:a", identity: "obj:a" },
  { ref: "example@item/b", identity: "example@item/b" },
  { ref: "example@item/c", key: "obj:c", identity: "obj:c" },
];

/** [起始行, 结束行, 预期原文]。 */
type Unit = readonly [start: number, end: number, text: string];
interface Pattern {
  text: string;
  range?: LineRange;
  ranges?: readonly LineRange[];
  units: readonly Unit[];
}

/** 固定文本直接声明预期分段，不复制运行时的行切分实现。 */
const PATTERNS: readonly Pattern[] = [
  {
    text: "alpha line\nbeta line\ngamma line",
    units: [[0, 0, "alpha line"], [1, 1, "beta line"], [2, 2, "gamma line"]],
  },
  {
    text: "red line\r\n\r\ngreen line\r\nblue line",
    units: [[0, 0, "red line"], [2, 2, "green line"], [3, 3, "blue line"]],
  },
  {
    text: "first\r\nsecond-top\r\nsecond-bottom\r\nthird",
    ranges: [[0, 0], [1, 2], [3, 3]],
    units: [[0, 0, "first"], [1, 2, "second-top\r\nsecond-bottom"], [3, 3, "third"]],
  },
  {
    text: "x\n\ny\nz",
    ranges: [[0, 0], [1, 3]],
    units: [[0, 0, "x"], [1, 3, "\ny\nz"]],
  },
  {
    text: "head\r\nmid-a\r\nmid-b\r\ntail",
    range: [1, 2],
    units: [[1, 2, "head\r\nmid-a\r\nmid-b\r\ntail"]],
  },
];

interface Stored { candidate: SearchCandidate; units: readonly Unit[]; writtenSerial: number }
interface Model { scopes: Map<Scope, Map<string, Stored>> }
interface Hit { ref: string; key?: string; version?: string; text: string; range: LineRange; similarity: number }
interface EmbedCall { kind: EmbedKind; texts: string[] }
interface HangGate { started: Promise<void>; done: Promise<boolean>; markStarted: () => void; release: (ok: boolean) => void }
type Mode = "normal" | "fail" | "hang";

class IndexWorld {
  runtime!: IndexRuntime;
  actors!: Array<{ controller: AbortController; index: PluginIndex }>;
  fake!: FakeEmbeddingProvider;
  modelSerial = 0;
  embedLog: EmbedCall[] = [];
  mode: Mode = "normal";
  gate?: HangGate;
  counter = 0;
  readonly path: string;

  constructor(readonly root: string) {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME_MS);
    this.path = join(root, "plugin-index.sqlite");
    this.start();
  }

  private start(): void {
    const fake = new FakeEmbeddingProvider(DIM);
    const modelName = `fake-model-${this.modelSerial}`;
    const provider: EmbeddingProvider = {
      name: "fake", model: modelName, dim: async () => DIM, probe: async () => fake.probe(),
      embed: (texts, kind) => this.embed(fake, texts, kind),
    };
    this.fake = fake;
    this.runtime = createIndexRuntime({ path: this.path, provider, dim: DIM, embedding: EMBEDDING });
    this.actors = SCOPES.map((scope) => {
      const controller = new AbortController();
      return { controller, index: this.runtime.bind(scope, controller.signal, OBJECT_PLUGINS) };
    });
  }

  private embed(fake: FakeEmbeddingProvider, texts: string[], kind: EmbedKind): Promise<EmbedResult> {
    this.embedLog.push({ kind, texts: [...texts] });
    if (this.mode === "fail") {
      return Promise.resolve({ ok: false, error: { kind: "network", message: "fuzz-fail" } });
    }
    if (this.mode !== "hang") return fake.embed(texts, kind);
    const gate = this.gate;
    if (!gate) return Promise.reject(new Error("缺少挂起门"));
    gate.markStarted();
    return gate.done.then((ok) => ok
      ? { ok: true, vectors: texts.map((text) => fake.vecFor(text)), dim: DIM }
      : { ok: false, error: { kind: "network", message: "gate-fail" } });
  }

  armGate(): HangGate {
    let markStarted!: () => void;
    let release!: (ok: boolean) => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const done = new Promise<boolean>((resolve) => { release = resolve; });
    const gate = { started, done, markStarted, release };
    this.mode = "hang";
    this.gate = gate;
    return gate;
  }

  disarmGate(): void {
    this.mode = "normal";
    this.gate = undefined;
  }

  stop(): void {
    for (const actor of this.actors) actor.controller.abort();
    this.runtime.close();
  }

  restart(serial = this.modelSerial): void {
    this.stop();
    this.modelSerial = serial;
    this.start();
  }
  nextModel(): void { this.restart(this.modelSerial + 1); }

  close(): void {
    try {
      this.stop();
    } finally {
      vi.clearAllTimers();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      rmSync(this.root, { recursive: true, force: true });
    }
  }
}

function makeModel(): Model {
  return { scopes: new Map(SCOPES.map((scope) => [scope, new Map<string, Stored>()])) };
}
function records(model: Model, scope: Scope): Map<string, Stored> { return model.scopes.get(scope)!; }

function uniqueTexts(model: Model, scope: Scope): string[] {
  const texts = new Set<string>();
  for (const record of records(model, scope).values()) {
    for (const [, , text] of record.units) texts.add(text);
  }
  return [...texts].sort();
}

function allCurrent(model: Model, scope: Scope, serial: number): boolean {
  for (const record of records(model, scope).values()) {
    if (record.writtenSerial !== serial) return false;
  }
  return true;
}
function markCurrent(model: Model, scope: Scope, serial: number): void {
  for (const record of records(model, scope).values()) record.writtenSerial = serial;
}

function buildCandidate(identity: Identity, pattern: Pattern, version: string): SearchCandidate {
  const base = {
    ref: identity.ref, ...(identity.key === undefined ? {} : { key: identity.key }),
    version, text: pattern.text,
  };
  if (pattern.range !== undefined) return { ...base, range: [pattern.range[0], pattern.range[1]] };
  if (pattern.ranges !== undefined) {
    return { ...base, ranges: pattern.ranges.map(([start, end]) => [start, end] as LineRange) };
  }
  return base;
}

function lateCandidate(world: IndexWorld, identityIdx: number): SearchCandidate {
  const identity = IDENTITIES[identityIdx]!;
  const text = `late-${++world.counter}`;
  return {
    ref: identity.ref, ...(identity.key === undefined ? {} : { key: identity.key }),
    version: text, text, range: [0, 0],
  };
}

function signature(candidate: SearchCandidate): string {
  const { ref, key, version, text, range, ranges } = candidate;
  return JSON.stringify([ref, key ?? null, version ?? null, text, range ?? null, ranges ?? null]);
}

function dot(left: Float32Array, right: Float32Array): number {
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) sum += left[index]! * right[index]!;
  return sum;
}

function expectedHits(model: Model, scope: Scope, query: string, vecFor: (text: string) => Float32Array): Hit[] {
  const queryVector = vecFor(query);
  const all: Hit[] = [];
  for (const { candidate, units } of records(model, scope).values()) {
    for (const [start, end, text] of units) {
      all.push({
        ref: candidate.ref,
        ...(candidate.key === undefined ? {} : { key: candidate.key }),
        ...(candidate.version === undefined ? {} : { version: candidate.version }),
        text, range: [start, end], similarity: dot(queryVector, vecFor(text)),
      });
    }
  }
  return all.sort((left, right) => right.similarity - left.similarity);
}

function hitFields(hit: Hit): Omit<Hit, "similarity"> {
  return {
    ref: hit.ref, ...(hit.key === undefined ? {} : { key: hit.key }),
    ...(hit.version === undefined ? {} : { version: hit.version }),
    text: hit.text, range: [hit.range[0], hit.range[1]],
  };
}
function hitKey(hit: Hit): string { return JSON.stringify(hitFields(hit)); }

function assertSearchHits(
  hits: readonly Hit[], model: Model, scope: Scope, query: string, limit: number, world: IndexWorld,
): void {
  const tag = `${scope}/${query}/${limit}`;
  const all = expectedHits(model, scope, query, (text) => world.fake.vecFor(text));
  expect(hits.length, tag).toBe(Math.min(limit, all.length));
  const expectedByKey = new Map(all.map((hit) => [hitKey(hit), hit]));
  const seen = new Set<string>();
  for (const hit of hits) {
    const key = hitKey(hit);
    expect(seen.has(key), `${tag} 不应重复命中`).toBe(false);
    seen.add(key);
    const expected = expectedByKey.get(key);
    expect(expected, `${tag} 命中应对应模型分段`).toBeDefined();
    expect(hitFields(hit), tag).toEqual(hitFields(expected!));
    expect(hit.similarity, tag).toBeCloseTo(expected!.similarity, 3);
  }
  for (let index = 1; index < hits.length; index += 1) {
    expect(hits[index - 1]!.similarity + 1e-6, tag).toBeGreaterThanOrEqual(hits[index]!.similarity);
  }
  if (hits.length === 0) return;
  const minIncluded = Math.min(...hits.map((hit) => hit.similarity));
  for (const candidate of all) {
    if (!seen.has(hitKey(candidate))) expect(candidate.similarity, tag).toBeLessThanOrEqual(minIncluded + 1e-4);
  }
}

async function verifyScopeSearch(
  world: IndexWorld, model: Model, scopeIdx: number, query: string, limit: number,
): Promise<void> {
  const scope = SCOPES[scopeIdx]!;
  const hits = await world.actors[scopeIdx]!.index.search(query, limit);
  assertSearchHits(hits, model, scope, query, limit, world);
  markCurrent(model, scope, world.modelSerial);
}

function trackOutcome(promise: Promise<unknown>): Promise<{ ok: boolean; error?: unknown }> {
  return promise.then(() => ({ ok: true }), (error: unknown) => ({ ok: false, error }));
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}
function textsOf(log: readonly EmbedCall[], kind: EmbedKind): string[] {
  return log.filter((entry) => entry.kind === kind).flatMap((entry) => entry.texts).sort();
}

async function failOnce(world: IndexWorld, run: () => Promise<unknown>): Promise<void> {
  world.mode = "fail";
  try {
    await expect(run()).rejects.toMatchObject({ name: "IndexError" });
  } finally {
    world.mode = "normal";
  }
}

async function putStep(
  world: IndexWorld, model: Model, scopeIdx: number,
  identityIdx: number, patternIdx: number, versionIdx: number,
): Promise<void> {
  const scope = SCOPES[scopeIdx]!;
  const identity = IDENTITIES[identityIdx]!;
  const pattern = PATTERNS[patternIdx]!;
  const candidate = buildCandidate(identity, pattern, VERSIONS[versionIdx]!);
  const stored = records(model, scope);
  const existing = stored.get(identity.identity);
  const duplicate =
    existing !== undefined &&
    signature(existing.candidate) === signature(candidate) &&
    existing.writtenSerial === world.modelSerial;
  const before = world.embedLog.length;
  await world.actors[scopeIdx]!.index.put(candidate);
  if (duplicate) {
    expect(world.embedLog.length, "同版本同内容重复提交不得重复生成向量").toBe(before);
  }
  stored.set(identity.identity, { candidate, units: pattern.units, writtenSerial: world.modelSerial });
}

async function duplicateStep(world: IndexWorld, model: Model, scopeIdx: number, identityIdx: number): Promise<void> {
  const record = records(model, SCOPES[scopeIdx]!).get(IDENTITIES[identityIdx]!.identity)!;
  const before = world.embedLog.length;
  await world.actors[scopeIdx]!.index.put(record.candidate);
  if (record.writtenSerial === world.modelSerial) {
    expect(world.embedLog.length, "重复提交不应重新生成向量").toBe(before);
  }
  record.writtenSerial = world.modelSerial;
}

async function deleteStep(world: IndexWorld, model: Model, scopeIdx: number, identityIdx: number): Promise<void> {
  const scope = SCOPES[scopeIdx]!;
  const identity = IDENTITIES[identityIdx]!.identity;
  await world.actors[scopeIdx]!.index.delete(identity);
  records(model, scope).delete(identity);
}

async function restartStep(world: IndexWorld, model: Model, scopeIdx: number): Promise<void> {
  const scope = SCOPES[scopeIdx]!;
  const current = allCurrent(model, scope, world.modelSerial);
  world.restart();
  world.embedLog.length = 0;
  await verifyScopeSearch(world, model, scopeIdx, QUERIES[0]!, 1000);
  if (current) expect(textsOf(world.embedLog, "passage"), "同模型重启不应重新嵌入").toEqual([]);
}

async function switchModelStep(
  world: IndexWorld, model: Model, scopeIdx: number, queryIdx: number, limit: number,
): Promise<void> {
  const expected = uniqueTexts(model, SCOPES[scopeIdx]!);
  const query = QUERIES[queryIdx]!;
  world.nextModel();
  for (const passages of [expected, [] as string[]]) {
    world.embedLog.length = 0;
    await verifyScopeSearch(world, model, scopeIdx, query, limit);
    expect(textsOf(world.embedLog, "passage")).toEqual(passages);
    expect(textsOf(world.embedLog, "query")).toContain(query);
  }
}

async function failPutStep(world: IndexWorld, model: Model, scopeIdx: number, identityIdx: number): Promise<void> {
  await failOnce(world, () => world.actors[scopeIdx]!.index.put(lateCandidate(world, identityIdx)));
  await verifyScopeSearch(world, model, scopeIdx, QUERIES[0]!, 1000);
}

async function failSearchStep(world: IndexWorld, model: Model, scopeIdx: number, queryIdx: number): Promise<void> {
  const query = QUERIES[queryIdx]!;
  await failOnce(world, () => world.actors[scopeIdx]!.index.search(query, 5));
  await verifyScopeSearch(world, model, scopeIdx, query, 1000);
}

async function cancelPutStep(world: IndexWorld, model: Model, scopeIdx: number, identityIdx: number): Promise<void> {
  const actor = world.actors[scopeIdx]!;
  const gate = world.armGate();
  try {
    const outcome = trackOutcome(actor.index.put(lateCandidate(world, identityIdx)));
    await gate.started;
    actor.controller.abort();
    const result = await outcome;
    expect(result.ok, "取消后提交应失败").toBe(false);
    expect((result.error as Error).name).toBe("AbortError");
    gate.release(true);
    await flush();
    await expect(actor.index.search(QUERIES[0]!, 1)).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    world.disarmGate();
  }
  const controller = new AbortController();
  world.actors[scopeIdx] = {
    controller,
    index: world.runtime.bind(SCOPES[scopeIdx]!, controller.signal, OBJECT_PLUGINS),
  };
  await verifyScopeSearch(world, model, scopeIdx, QUERIES[0]!, 1000);
}

async function deleteRaceStep(world: IndexWorld, model: Model, scopeIdx: number, identityIdx: number): Promise<void> {
  const scope = SCOPES[scopeIdx]!;
  const identity = IDENTITIES[identityIdx]!.identity;
  const gate = world.armGate();
  try {
    const outcome = trackOutcome(world.actors[scopeIdx]!.index.put(lateCandidate(world, identityIdx)));
    await gate.started;
    await world.actors[scopeIdx]!.index.delete(identity);
    records(model, scope).delete(identity);
    gate.release(true);
    const result = await outcome;
    expect(result.ok, "删除后迟到的旧提交不得成功").toBe(false);
    await flush();
  } finally {
    world.disarmGate();
  }
  await verifyScopeSearch(world, model, scopeIdx, QUERIES[0]!, 1000);
}

async function verifyAll(world: IndexWorld, model: Model, noPassage = false): Promise<void> {
  for (let scopeIdx = 0; scopeIdx < SCOPES.length; scopeIdx += 1) {
    world.embedLog.length = 0;
    await verifyScopeSearch(world, model, scopeIdx, QUERIES[0]!, 1000);
    if (noPassage) expect(textsOf(world.embedLog, "passage"), "重启后应复用向量").toEqual([]);
  }
}

async function shutdownAndAssert(world: IndexWorld, model: Model): Promise<void> {
  await verifyAll(world, model);
  const stale = world.actors[0]!.index;
  world.stop();
  expect(vi.getTimerCount(), "关闭后不得遗留计时器").toBe(0);
  const closed = { name: "IndexError" };
  await expect(stale.search(QUERIES[0]!, 1)).rejects.toMatchObject(closed);
  const rebound = world.runtime.bind(SCOPES[0], new AbortController().signal, OBJECT_PLUGINS);
  await expect(rebound.search(QUERIES[0]!, 1)).rejects.toMatchObject(closed);
  world.restart();
  await verifyAll(world, model, true);
  world.stop();
}

function makeCommand(
  label: string, step: (model: Model, world: IndexWorld) => Promise<void>,
  canRun: (model: Model) => boolean = () => true,
): AsyncCommand<Model, IndexWorld> {
  return {
    check: (model) => canRun(model),
    run: async (model, world) => {
      await step(model, world);
      await flush();
      expect(vi.getTimerCount(), "索引运行期不应遗留计时器").toBe(0);
      expect(world.mode, "命令结束后应恢复正常 embedding 模式").toBe("normal");
      expect(world.gate, "命令结束后不应遗留挂起门").toBeUndefined();
    },
    toString: () => label,
  };
}

function commandFor<T>(
  arb: fc.Arbitrary<T>, label: (value: T) => string,
  step: (model: Model, world: IndexWorld, value: T) => Promise<void>,
  canRun?: (model: Model, value: T) => boolean,
): fc.Arbitrary<AsyncCommand<Model, IndexWorld>> {
  return arb.map((value) => makeCommand(
    label(value), (model, world) => step(model, world, value),
    canRun ? (model) => canRun(model, value) : undefined,
  ));
}

const scopeArb = fc.constantFrom(0, 1, 2);
const identityArb = fc.constantFrom(0, 1, 2);
const queryArb = fc.constantFrom(0, 1, 2, 3, 4, 5);
const limitArb = fc.constantFrom(1, 2, 3, 5, 20);
const patternArb = fc.constantFrom(0, 1, 2, 3, 4);
const versionArb = fc.constantFrom(0, 1);
const nameOf = (index: number): string => IDENTITIES[index]!.identity;

const putArb = commandFor(
  fc.tuple(scopeArb, identityArb, patternArb, versionArb),
  ([s, i, p, v]) => `put(${s},${nameOf(i)},${p},${VERSIONS[v]})`,
  (m, w, [s, i, p, v]) => putStep(w, m, s, i, p, v),
);
const duplicateArb = commandFor(
  fc.tuple(scopeArb, identityArb),
  ([s, i]) => `duplicate(${s},${nameOf(i)})`,
  (m, w, [s, i]) => duplicateStep(w, m, s, i),
  (m, [s, i]) => records(m, SCOPES[s]!).has(nameOf(i)),
);
const deleteArb = commandFor(
  fc.tuple(scopeArb, identityArb),
  ([s, i]) => `delete(${s},${nameOf(i)})`,
  (m, w, [s, i]) => deleteStep(w, m, s, i),
);
const searchArb = commandFor(
  fc.tuple(scopeArb, queryArb, limitArb),
  ([s, q, l]) => `search(${s},${QUERIES[q]},${l})`,
  (m, w, [s, q, l]) => verifyScopeSearch(w, m, s, QUERIES[q]!, l),
);
const restartArb = commandFor(
  scopeArb,
  (s) => `restart(${s})`,
  (m, w, s) => restartStep(w, m, s),
);
const switchModelArb = commandFor(
  fc.tuple(scopeArb, queryArb, limitArb),
  ([s, q, l]) => `switchModel(${s},${QUERIES[q]},${l})`,
  (m, w, [s, q, l]) => switchModelStep(w, m, s, q, l),
);
const failPutArb = commandFor(
  fc.tuple(scopeArb, identityArb),
  ([s, i]) => `failPut(${s},${nameOf(i)})`,
  (m, w, [s, i]) => failPutStep(w, m, s, i),
);
const failSearchArb = commandFor(
  fc.tuple(scopeArb, queryArb),
  ([s, q]) => `failSearch(${s},${QUERIES[q]})`,
  (m, w, [s, q]) => failSearchStep(w, m, s, q),
);
const cancelPutArb = commandFor(
  fc.tuple(scopeArb, identityArb),
  ([s, i]) => `cancelPut(${s},${nameOf(i)})`,
  (m, w, [s, i]) => cancelPutStep(w, m, s, i),
);
const deleteRaceArb = commandFor(
  fc.tuple(scopeArb, identityArb),
  ([s, i]) => `deleteRace(${s},${nameOf(i)})`,
  (m, w, [s, i]) => deleteRaceStep(w, m, s, i),
);

const commandsArb = fc.commands(
  [
    putArb, putArb, duplicateArb, duplicateArb, deleteArb, searchArb, searchArb,
    restartArb, switchModelArb, failPutArb, failSearchArb, cancelPutArb, deleteRaceArb,
  ],
  { maxCommands: 9, size: "max", ...(FUZZ.replayPath ? { replayPath: FUZZ.replayPath } : {}) },
);

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe.skipIf(!indexStoreAvailable())(
  "插件向量索引有状态 fuzz：写入覆盖删除、重启隔离、失败取消与模型重建",
  () => {
    it.skipIf(!ACTIVE)("index.stateful", { timeout: 30_000 }, async () => {
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          const root = mkdtempSync(join(tmpdir(), "asg-index-fuzz-"));
          const world = new IndexWorld(root);
          let modelRef: Model | undefined;
          try {
            await fc.asyncModelRun(() => {
              const model = makeModel();
              modelRef = model;
              return { model, real: world };
            }, commands);
            await shutdownAndAssert(world, modelRef!);
          } finally {
            world.close();
          }
        }),
        FUZZ.options,
      );
    });
  },
);
