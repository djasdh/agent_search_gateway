/** fuzz 属性选择与公共配置读取。 */

/** 未指定 FUZZ_PROPERTY 时全部属性运行；指定时只启用同名属性。 */
export function isFuzzPropertyEnabled(propertyId: string): boolean {
  const selected = process.env.FUZZ_PROPERTY;
  return selected === undefined || selected === "" || selected === propertyId;
}

export interface FuzzRunConfig {
  propertyId: string;
  seed: number;
  numRuns: number;
  path?: string;
  replayPath?: string;
  /** 可直接传给 fast-check 的通用选项。 */
  options: {
    seed: number;
    numRuns: number;
    path?: string;
  };
}

function parseEnvInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} 必须是非负整数，收到：${raw}`);
  }
  return value;
}

/**
 * 复用 scripts/fuzz.mjs 的环境变量契约：FUZZ_SEED / FUZZ_RUNS / FUZZ_PATH / FUZZ_REPLAY_PATH。
 * 返回可重放配置，并在属性启用时打印实际 seed（仅设置未启用属性时保持安静）。
 */
export function loadFuzzConfig(propertyId: string, active = true): FuzzRunConfig {
  const seed = parseEnvInt("FUZZ_SEED", Math.floor(Math.random() * 0xffffffff));
  const numRuns = parseEnvInt("FUZZ_RUNS", 50);
  const path = process.env.FUZZ_PATH;
  const replayPath = process.env.FUZZ_REPLAY_PATH;

  if (active && path && !process.env.FUZZ_SEED) {
    throw new Error("设置 FUZZ_PATH 重放时必须同时设置 FUZZ_SEED");
  }
  if (active && replayPath && !path) {
    throw new Error("设置 FUZZ_REPLAY_PATH 重放时必须同时设置 FUZZ_PATH 与 FUZZ_SEED");
  }
  if (active && numRuns <= 0) {
    throw new Error("FUZZ_RUNS 必须大于 0");
  }

  const options = {
    seed,
    numRuns,
    ...(path ? { path } : {}),
  };

  if (active) {
    console.log(
      `[fuzz] property=${propertyId} seed=${seed} numRuns=${numRuns}${path ? ` path=${path}` : ""}${replayPath ? ` replayPath=${replayPath}` : ""}`,
    );
  }

  return {
    propertyId,
    seed,
    numRuns,
    ...(path ? { path } : {}),
    ...(replayPath ? { replayPath } : {}),
    options,
  };
}
