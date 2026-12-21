import { writeFileSync } from "node:fs";
import { createSourceState } from "../src/sources/state.js";

function out(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function readLine(): Promise<void> {
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin });
  await new Promise<void>((resolve) => {
    rl.once("line", () => resolve());
  });
  rl.close();
}

const [mode, ...args] = process.argv.slice(2);

if (mode === "hold") {
  const [dbPath, account, nowText] = args;
  if (!dbPath || !account || !nowText) throw new Error("参数：dbPath account now");
  const now = Number(nowText);
  const state = createSourceState({ path: dbPath, now: () => now });
  const settle = state.reserve({
    account,
    limit: 10,
    period: "once",
    retryMs: 60_000,
    units: 1,
    unit: "request",
  });
  out({ reserved: Boolean(settle) });
  state.close();
} else if (mode === "reserve-spam") {
  const [dbPath, account, limitText, attemptsText, nowText] = args;
  if (!dbPath || !account || !limitText || !attemptsText || !nowText) {
    throw new Error("参数：dbPath account limit attempts now");
  }
  const now = Number(nowText);
  const state = createSourceState({ path: dbPath, now: () => now });
  const policy = {
    account,
    limit: Number(limitText),
    period: "once" as const,
    retryMs: 60_000,
    units: 1,
    unit: "request",
  };
  let successes = 0;
  for (let i = 0; i < Number(attemptsText); i += 1) {
    const settle = state.reserve(policy);
    if (!settle) continue;
    successes += 1;
    // 不提供 used：保留预扣量，便于核对跨进程预扣总量。
    settle({});
  }
  out({ successes });
  state.close();
} else if (mode === "orders") {
  const [dbPath, scope, callsText] = args;
  if (!dbPath || !scope || !callsText) throw new Error("参数：dbPath scope calls");
  const state = createSourceState({ path: dbPath });
  const items = ["a", "b", "c", "d"];
  const starts: string[] = [];
  for (let i = 0; i < Number(callsText); i += 1) {
    starts.push(state.order(scope, items, 1)[0]!);
  }
  out({ starts });
  state.close();
} else if (mode === "race") {
  const [dbPath, account, role, nowText] = args;
  if (!dbPath || !account || !role || !nowText) throw new Error("参数：dbPath account role now");
  const now = Number(nowText);
  const state = createSourceState({ path: dbPath, now: () => now });
  const policy = {
    account,
    limit: 100,
    period: "once" as const,
    retryMs: 60_000,
    units: 1,
    unit: "request",
  };
  const settle = state.reserve(policy);
  if (!settle) throw new Error("竞态进程未能预扣");
  out({ ready: true });
  await readLine();
  if (role === "exhaust") {
    settle({ used: 1, exhausted: true, retryAfterMs: 60_000 });
  } else if (role === "success") {
    settle({ used: 2 });
  } else {
    throw new Error(`未知角色：${role}`);
  }
  out({ done: true });
  state.close();
} else if (mode === "lock") {
  const [dbPath, markerPath, holdText] = args;
  if (!dbPath || !markerPath || !holdText) {
    throw new Error("参数：dbPath markerPath holdMs");
  }
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite")!;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    out({ ready: true });
    await new Promise((resolve) => setTimeout(resolve, Number(holdText)));
    writeFileSync(markerPath, "1");
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  out({ released: true });
} else if (mode === "exhaust") {
  const [dbPath, account, nowText, retryText] = args;
  if (!dbPath || !account || !nowText || !retryText) {
    throw new Error("参数：dbPath account now retryMs");
  }
  const now = Number(nowText);
  const retryMs = Number(retryText);
  const state = createSourceState({ path: dbPath, now: () => now });
  const settle = state.reserve({
    account,
    limit: 10,
    period: "once",
    retryMs,
    units: 1,
    unit: "request",
  });
  if (!settle) throw new Error("耗尽进程未能预扣");
  settle({ used: 1, exhausted: true, retryAfterMs: retryMs });
  out({ exhausted: true });
  state.close();
} else {
  throw new Error(`未知模式：${String(mode)}`);
}
