import fc, { type AsyncCommand } from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFlareSolverrClient,
  type FlareSolverrClient,
  type FlareSolverrResult,
} from "../src/fetch/flaresolverr.js";
import { Semaphore } from "../src/utils/semaphore.js";
import { isFuzzPropertyEnabled } from "./helpers/fuzz.js";
import { delayWithSignal, hangUntilAbort, makeFetchStub, responseWithStream } from "./helpers/network.js";
import { flareSolverrDeps, makeSettings } from "./helpers/settings.js";

const PROPERTY_ID = "flaresolverr.stateful";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);

function parseEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} 必须是非负整数，收到：${raw}`);
  }
  return value;
}

const FUZZ_SEED = parseEnvInt("FUZZ_SEED", Math.floor(Math.random() * 0xffffffff));
const FUZZ_RUNS = parseEnvInt("FUZZ_RUNS", 50);
const FUZZ_PATH = process.env.FUZZ_PATH;
const FUZZ_REPLAY_PATH = process.env.FUZZ_REPLAY_PATH;
if (ACTIVE && FUZZ_PATH && !process.env.FUZZ_SEED) {
  throw new Error("设置 FUZZ_PATH 重放时必须同时设置 FUZZ_SEED");
}
if (ACTIVE && FUZZ_REPLAY_PATH && !FUZZ_PATH) {
  throw new Error("设置 FUZZ_REPLAY_PATH 重放时必须同时设置 FUZZ_PATH 与 FUZZ_SEED");
}
if (ACTIVE && FUZZ_RUNS <= 0) {
  throw new Error("FUZZ_RUNS 必须大于 0");
}

const fuzzOptions = {
  seed: FUZZ_SEED,
  numRuns: FUZZ_RUNS,
  ...(FUZZ_PATH ? { path: FUZZ_PATH } : {}),
};

if (ACTIVE) {
  console.log(
    `[fuzz] property=${PROPERTY_ID} seed=${FUZZ_SEED} numRuns=${FUZZ_RUNS}${FUZZ_PATH ? ` path=${FUZZ_PATH}` : ""}${FUZZ_REPLAY_PATH ? ` replayPath=${FUZZ_REPLAY_PATH}` : ""}`,
  );
}

const FLARE_URL = "http://flare.test";
const FLARE_TIMEOUT_MS = 20;
const MAX_CONCURRENT = 2;
const BASE_TIME_MS = 2_000_000;
const JSON_HEADERS = { "Content-Type": "application/json" };
const OK_FLARE_BODY = JSON.stringify({
  status: "ok",
  solution: {
    url: "https://target.example/",
    status: 200,
    response: "<html><body>rendered-ok</body></html>",
  },
});

type FlareMode = "ok" | "http500" | "not_ok" | "invalid_json" | "timeout" | "body_hang" | "network";

const MODES: readonly FlareMode[] = [
  "ok",
  "http500",
  "not_ok",
  "invalid_json",
  "timeout",
  "body_hang",
  "network",
];

const MODE_DELAY: Record<FlareMode, number> = {
  ok: 8,
  http500: 4,
  not_ok: 3,
  invalid_json: 5,
  timeout: FLARE_TIMEOUT_MS,
  body_hang: FLARE_TIMEOUT_MS,
  network: 6,
};

const MODE_KIND: Record<FlareMode, string> = {
  ok: "ok",
  http500: "http",
  not_ok: "not_ok",
  invalid_json: "invalid_json",
  timeout: "timeout",
  body_hang: "timeout",
  network: "network",
};

interface ModelRequest {
  id: number;
  clientIdx: number;
  target: string;
  status: "queued" | "active" | "done";
  startTime?: number;
  modeAtStart?: FlareMode;
  expectedKind?: string;
  expectedDoneAt?: number;
}

interface FlareModel {
  now: number;
  mode: FlareMode;
  nextId: number;
  requests: ModelRequest[];
}

interface RealRequestRecord {
  id: number;
  clientIdx: number;
  target: string;
  started: boolean;
  settled: boolean;
  startedAt?: number;
  modeAtStart?: FlareMode;
  result?: FlareSolverrResult;
  error?: unknown;
  promise?: Promise<void>;
}

interface FlareWorld {
  state: { mode: FlareMode };
  clients: FlareSolverrClient[];
  records: Map<number, RealRequestRecord>;
  calls: number;
}

function activeRequests(model: FlareModel): ModelRequest[] {
  return model.requests.filter((r) => r.status === "active");
}

function queuedRequests(model: FlareModel): ModelRequest[] {
  return model.requests.filter((r) => r.status === "queued");
}

function startQueued(model: FlareModel, time: number): void {
  for (;;) {
    if (activeRequests(model).length >= MAX_CONCURRENT) return;
    const next = model.requests.find((r) => r.status === "queued");
    if (!next) return;
    next.status = "active";
    next.startTime = time;
    next.modeAtStart = model.mode;
    next.expectedKind = MODE_KIND[model.mode];
    next.expectedDoneAt = time + MODE_DELAY[model.mode];
  }
}

function simulateUntil(model: FlareModel, targetTime: number): void {
  for (;;) {
    const due = activeRequests(model)
      .filter((r) => (r.expectedDoneAt ?? Infinity) <= targetTime)
      .sort((a, b) => (a.expectedDoneAt ?? 0) - (b.expectedDoneAt ?? 0) || a.id - b.id)[0];
    if (!due) break;
    const at = due.expectedDoneAt!;
    due.status = "done";
    startQueued(model, at);
  }
  model.now = targetTime;
}

function assertWorldMatchesModel(model: FlareModel, world: FlareWorld): void {
  const now = Date.now();
  expect(now, "虚拟时钟同步").toBe(model.now);
  const active = activeRequests(model);
  const queued = queuedRequests(model);
  expect(active.length, "模型活跃请求数不得超过并发上限").toBeLessThanOrEqual(MAX_CONCURRENT);
  expect(queued.length === 0 || active.length === MAX_CONCURRENT, "有空槽时不应有排队请求").toBe(true);
  expect(world.records.size, "真实请求数应与模型一致").toBe(model.requests.length);
  expect(world.calls, "网络调用数应等于已启动的请求数").toBe(
    model.requests.filter((r) => r.status !== "queued").length,
  );

  for (const mreq of model.requests) {
    const rec = world.records.get(mreq.id);
    expect(rec, `缺少请求记录 #${mreq.id}`).toBeDefined();
    expect(rec!.clientIdx).toBe(mreq.clientIdx);
    expect(rec!.target).toBe(mreq.target);
    expect(rec!.started, `请求 #${mreq.id} 启动状态`).toBe(mreq.status !== "queued");
    expect(rec!.settled, `请求 #${mreq.id} 结束状态`).toBe(mreq.status === "done");
    if (mreq.status !== "queued") {
      expect(rec!.modeAtStart, `请求 #${mreq.id} 启动时模式`).toBe(mreq.modeAtStart);
      expect(rec!.startedAt, `请求 #${mreq.id} 启动时刻`).toBe(mreq.startTime);
    }
    if (mreq.status === "done") {
      expect(rec!.error, `请求 #${mreq.id} 不应抛出裸异常`).toBeUndefined();
      expect(rec!.result, `请求 #${mreq.id} 应有结果`).toBeDefined();
      const expectedOk = mreq.expectedKind === "ok";
      expect(rec!.result!.ok, `请求 #${mreq.id} 结果 ok`).toBe(expectedOk);
      if (expectedOk) {
        expect(rec!.result!.errorKind).toBeUndefined();
        expect(rec!.result!.renderedHtml).toContain("rendered-ok");
      } else {
        expect(rec!.result!.errorKind, `请求 #${mreq.id} 错误分类`).toBe(mreq.expectedKind);
      }
    }
  }

  if (active.length === 0) {
    expect(vi.getTimerCount(), "空闲时不得遗留计时器").toBe(0);
  } else {
    expect(vi.getTimerCount(), "活跃请求应持有虚拟超时/延迟计时器").toBeGreaterThan(0);
  }
}

async function issueRequest(model: FlareModel, world: FlareWorld, clientIdx: number): Promise<void> {
  const id = model.nextId++;
  const target = `https://target.example/r${id}`;
  const mreq: ModelRequest = { id, clientIdx, target, status: "queued" };
  model.requests.push(mreq);
  startQueued(model, model.now);

  const rec: RealRequestRecord = { id, clientIdx, target, started: false, settled: false };
  world.records.set(id, rec);
  const promise = world.clients[clientIdx]!.requestGet(target).then(
    (result) => {
      rec.settled = true;
      rec.result = result;
    },
    (error: unknown) => {
      rec.settled = true;
      rec.error = error;
    },
  );
  rec.promise = promise;

  await vi.advanceTimersByTimeAsync(0);
  assertWorldMatchesModel(model, world);
}

async function advanceWorld(model: FlareModel, world: FlareWorld, ms: number): Promise<void> {
  const targetTime = model.now + ms;
  simulateUntil(model, targetTime);
  await vi.advanceTimersByTimeAsync(ms);
  assertWorldMatchesModel(model, world);
}

function modeResponse(mode: FlareMode, signal: AbortSignal | null): Response | Promise<Response> {
  switch (mode) {
    case "ok":
      return delayWithSignal(8, () => new Response(OK_FLARE_BODY, { status: 200, headers: JSON_HEADERS }), signal);
    case "http500":
      return delayWithSignal(4, () => new Response("flare failure", { status: 500, headers: JSON_HEADERS }), signal);
    case "not_ok":
      return delayWithSignal(
        3,
        () => new Response(JSON.stringify({ status: "error", message: "challenge failed" }), { status: 200, headers: JSON_HEADERS }),
        signal,
      );
    case "invalid_json":
      return delayWithSignal(5, () => new Response("<not-json>", { status: 200, headers: JSON_HEADERS }), signal);
    case "network":
      return delayWithSignal(
        6,
        () => {
          throw new Error("flare network down");
        },
        signal,
      );
    case "timeout":
      return hangUntilAbort(signal);
    case "body_hang":
      return Promise.resolve(
        responseWithStream(signal, {
          headers: JSON_HEADERS,
          chunks: [{ text: '{"status":"ok"' }],
          hang: true,
        }),
      );
  }
}

function createWorld(): FlareWorld {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME_MS);
  const world: FlareWorld = {
    state: { mode: "ok" },
    clients: [],
    records: new Map(),
    calls: 0,
  };

  const stub = makeFetchStub((url, init) => {
    if (url !== `${FLARE_URL}/v1`) {
      throw new Error(`意外网络请求：${url}`);
    }
    world.calls += 1;
    const payload = JSON.parse(String(init.body ?? "{}")) as {
      cmd?: string;
      url?: string;
      returnOnlyCookies?: boolean;
    };
    if (payload.cmd !== "request.get" || payload.returnOnlyCookies !== false) {
      throw new Error(`意外的 FlareSolverr 请求体：${String(init.body)}`);
    }
    const match = /\/r(\d+)$/.exec(payload.url ?? "");
    if (!match) throw new Error(`无法识别目标 URL：${String(payload.url)}`);
    const id = Number(match[1]);
    const rec = world.records.get(id);
    if (!rec || rec.target !== payload.url) {
      throw new Error(`未知或错配的目标请求：${String(payload.url)}`);
    }
    if (rec.started) throw new Error(`请求 #${id} 被重复发起`);
    rec.started = true;
    rec.startedAt = Date.now();
    rec.modeAtStart = world.state.mode;
    return modeResponse(rec.modeAtStart, init.signal ?? null);
  });
  vi.stubGlobal("fetch", stub.fetch);

  const settings = makeSettings({
    fetch: { block_private_ips: false },
    flaresolverr: { url: FLARE_URL, timeout_ms: FLARE_TIMEOUT_MS, max_concurrent: MAX_CONCURRENT },
  });
  const deps = flareSolverrDeps(settings);
  const sharedSem = new Semaphore(MAX_CONCURRENT);
  world.clients = [
    createFlareSolverrClient(deps, sharedSem),
    createFlareSolverrClient(deps, sharedSem),
  ];
  return world;
}

class SetModeCommand implements AsyncCommand<FlareModel, FlareWorld> {
  constructor(private readonly mode: FlareMode) {}
  check(): boolean {
    return true;
  }
  async run(model: FlareModel, world: FlareWorld): Promise<void> {
    model.mode = this.mode;
    world.state.mode = this.mode;
    assertWorldMatchesModel(model, world);
  }
  toString(): string {
    return `setMode(${this.mode})`;
  }
}

class IssueCommand implements AsyncCommand<FlareModel, FlareWorld> {
  constructor(private readonly clientIdx: number) {}
  check(): boolean {
    return true;
  }
  async run(model: FlareModel, world: FlareWorld): Promise<void> {
    await issueRequest(model, world, this.clientIdx);
  }
  toString(): string {
    return `issue(client${this.clientIdx})`;
  }
}

class AdvanceCommand implements AsyncCommand<FlareModel, FlareWorld> {
  constructor(private readonly ms: number) {}
  check(): boolean {
    return true;
  }
  async run(model: FlareModel, world: FlareWorld): Promise<void> {
    await advanceWorld(model, world, this.ms);
  }
  toString(): string {
    return `advance(${this.ms}ms)`;
  }
}

const setModeArb = fc.constantFrom<FlareMode>(...MODES).map((mode) => new SetModeCommand(mode));
const issueArb = fc.constantFrom(0, 1).map((clientIdx) => new IssueCommand(clientIdx));
const advanceArb = fc
  .oneof(
    fc.constantFrom(0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15, 19, 20, 21, 25, 30),
    fc.integer({ min: 0, max: 40 }),
  )
  .map((ms) => new AdvanceCommand(ms));

const commandsArb = fc.commands(
  [issueArb, issueArb, issueArb, issueArb, advanceArb, advanceArb, advanceArb, setModeArb],
  {
    maxCommands: 18,
    size: "max",
    ...(FUZZ_REPLAY_PATH ? { replayPath: FUZZ_REPLAY_PATH } : {}),
  },
);

afterEach(() => {
  vi.clearAllTimers();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("FlareSolverr 有状态 fuzz：共享并发槽排队、失败释放与恢复", () => {
  it.skipIf(!ACTIVE)(
    "flaresolverr.stateful",
    { timeout: 30_000 },
    async () => {
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          const world = createWorld();
          let modelRef: FlareModel | undefined;
          try {
            await fc.asyncModelRun(
              () => {
                const model: FlareModel = {
                  now: Date.now(),
                  mode: "ok",
                  nextId: 1,
                  requests: [],
                };
                modelRef = model;
                return { model, real: world };
              },
              commands,
            );

            const model = modelRef!;
            // 随机序列可能停在排队/进行中的状态：先把遗留请求在虚拟时钟内排空。
            if (model.requests.some((r) => r.status !== "done")) {
              await advanceWorld(model, world, 1000);
            }
            assertWorldMatchesModel(model, world);
            expect(model.requests.every((r) => r.status === "done"), "结束时不应遗留请求").toBe(true);

            // 恢复探测：所有失败/超时/排队序列结束后，共享槽位应全部再次可用。
            model.mode = "ok";
            world.state.mode = "ok";
            for (let i = 0; i < MAX_CONCURRENT; i += 1) {
              await issueRequest(model, world, i % world.clients.length);
            }
            const probes = model.requests.slice(-MAX_CONCURRENT);
            expect(probes.every((r) => r.status === "active"), "恢复探测应占满全部共享槽位").toBe(true);
            await advanceWorld(model, world, MODE_DELAY.ok + 1);
            expect(probes.every((r) => r.status === "done" && r.expectedKind === "ok")).toBe(true);
            assertWorldMatchesModel(model, world);
            expect(vi.getTimerCount(), "序列结束时不得遗留计时器").toBe(0);
            expect(world.records.size, "序列结束时不得有额外请求").toBe(model.requests.length);
            await Promise.all([...world.records.values()].map((r) => r.promise));
          } finally {
            vi.clearAllTimers();
            vi.unstubAllGlobals();
            vi.useRealTimers();
          }
        }),
        fuzzOptions,
      );
    },
  );
});
