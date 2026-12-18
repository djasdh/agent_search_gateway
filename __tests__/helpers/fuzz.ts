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
    endOnFailure?: true;
  };
}

function parseEnvInt(name: string, raw: string, min?: number): number {
  if (!raw || raw.trim() !== raw) {
    throw new Error(`${name} 不能为空或包含空白，收到：${raw}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} 必须是安全整数，收到：${raw}`);
  }
  if (min !== undefined && value < min) {
    throw new Error(`${name} 必须不小于 ${min}，收到：${raw}`);
  }
  return value;
}

function randomSeed(): number {
  return Math.floor(Math.random() * 0x100000000) | 0;
}

function readSeed(raw: string | undefined): number {
  return raw === undefined ? randomSeed() : (parseEnvInt("FUZZ_SEED", raw) | 0);
}

function readRuns(raw: string | undefined): number {
  return raw === undefined ? 50 : parseEnvInt("FUZZ_RUNS", raw, 1);
}

function buildOptions(seed: number, numRuns: number, path?: string): FuzzRunConfig["options"] {
  if (!path) return { seed, numRuns };
  return { seed, numRuns, path, endOnFailure: true };
}

function logConfig(propertyId: string, config: FuzzRunConfig): void {
  const pathPart = config.path ? ` path=${config.path}` : "";
  const replayPart = config.replayPath ? ` replayPath=${config.replayPath}` : "";
  console.log(
    `[fuzz] property=${propertyId} seed=${config.seed} numRuns=${config.numRuns}${pathPart}${replayPart}`,
  );
}

function validateFuzzConfig(rawSeed?: string, path?: string, replayPath?: string): void {
  if (path && rawSeed === undefined) {
    throw new Error("设置 FUZZ_PATH 重放时必须同时设置 FUZZ_SEED");
  }
  if (replayPath && !path) {
    throw new Error("设置 FUZZ_REPLAY_PATH 重放时必须同时设置 FUZZ_PATH 与 FUZZ_SEED");
  }
}

/**
 * 复用 scripts/fuzz.mjs 的环境变量契约：FUZZ_SEED / FUZZ_RUNS / FUZZ_PATH / FUZZ_REPLAY_PATH。
 * 返回可重放配置；--path 时附带 endOnFailure: true，从指定反例开始，若仍失败则直接报告，不再收缩。
 * 在属性启用时打印实际 seed（仅设置未启用属性时保持安静）。
 */
export function loadFuzzConfig(propertyId: string, active = true): FuzzRunConfig {
  const rawSeed = process.env.FUZZ_SEED;
  const rawRuns = process.env.FUZZ_RUNS;
  const path = process.env.FUZZ_PATH;
  const replayPath = process.env.FUZZ_REPLAY_PATH;
  const seed = readSeed(rawSeed);
  const numRuns = readRuns(rawRuns);
  const options = buildOptions(seed, numRuns, path);
  const config: FuzzRunConfig = {
    propertyId,
    seed,
    numRuns,
    ...(path ? { path } : {}),
    ...(replayPath ? { replayPath } : {}),
    options,
  };

  if (active) {
    validateFuzzConfig(rawSeed, path, replayPath);
    logConfig(propertyId, config);
  }
  return config;
}
