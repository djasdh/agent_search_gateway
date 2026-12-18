#!/usr/bin/env node
/**
 * 运行可重放的网络故障、候选交付与有状态模型 fuzz 属性测试。
 *
 * 用法：node scripts/fuzz.mjs [--property <id>] [--seed <整数>] [--runs <正整数>] [--path <反例路径>] [--replay-path <模型路径>]
 * 等价环境变量：FUZZ_PROPERTY / FUZZ_SEED / FUZZ_RUNS / FUZZ_PATH / FUZZ_REPLAY_PATH。
 * seed 接受 fast-check 输出的带符号整数及历史非负安全整数，统一规范为带符号 32 位种子。
 * --path 对应 fast-check 的反例路径，重放时必须同时指定 seed（建议同时指定 property）；
 * 模型（fc.commands）反例还需要 --replay-path（错误输出 Counterexample 中的 replayPath）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROPERTY_FILES = {
  'network.searxng': '__tests__/network-fuzz.test.ts',
  'network.direct': '__tests__/network-fuzz.test.ts',
  'network.flaresolverr': '__tests__/network-fuzz.test.ts',
  'fetch.deadline': '__tests__/fetch-deadline-fuzz.test.ts',
  'cache.stateful': '__tests__/plugin-cache-stateful-fuzz.test.ts',
  'index.stateful': '__tests__/plugin-index-stateful-fuzz.test.ts',
  'plugin.http': '__tests__/plugin-http-fuzz.test.ts',
  'search.candidates': '__tests__/search-candidate-fuzz.test.ts',
  'search.stateful': '__tests__/search-stateful-fuzz.test.ts',
  'search.connection': '__tests__/search-connection-fuzz.test.ts',
  'flaresolverr.stateful': '__tests__/flaresolverr-stateful-fuzz.test.ts',
};
const ALL_FILES = [...new Set(Object.values(PROPERTY_FILES))];
const PROPERTY_LIST = Object.keys(PROPERTY_FILES).join(' | ');
const USAGE = `用法: node scripts/fuzz.mjs [选项]

选项:
  --property <id>  只运行指定属性（${PROPERTY_LIST}）
  --seed <n>       fast-check 随机种子（安全整数，可为负）
  --runs <n>       属性测试运行次数（正整数）
  --path <p>       fast-check 反例路径（重放时需同时给出 --seed）
  --replay-path <p> 模型属性（fc.commands）的 replayPath（重放时需配合 --seed/--path）
  -h, --help       显示本帮助

也可通过环境变量 FUZZ_PROPERTY / FUZZ_SEED / FUZZ_RUNS / FUZZ_PATH / FUZZ_REPLAY_PATH 指定。`;

function fail(message) {
  console.error(`[fuzz] ${message}\n\n${USAGE}`);
  process.exit(2);
}

function requireFlagText(flag, text) {
  if (!text) fail(`${flag} 不能为空`);
  return text;
}

function requireIntegerText(flag, text) {
  const value = Number(text);
  if (!text || text.trim() !== text) fail(`${flag} 不能为空或包含空白，收到：${text}`);
  if (!Number.isSafeInteger(value)) fail(`${flag} 必须是安全整数，收到：${text}`);
  return value;
}

function parseSeed(text) {
  return String(requireIntegerText('--seed/FUZZ_SEED', text) | 0);
}

function parseRuns(text) {
  const runs = requireIntegerText('--runs/FUZZ_RUNS', text);
  if (runs <= 0) fail(`--runs/FUZZ_RUNS 必须是正整数，收到：${text}`);
  return String(runs);
}

function randomSeed() {
  return Math.floor(Math.random() * 0x100000000) | 0;
}

function normalizeEnv(env) {
  if (env.FUZZ_SEED !== undefined) env.FUZZ_SEED = parseSeed(env.FUZZ_SEED);
  if (env.FUZZ_RUNS !== undefined) env.FUZZ_RUNS = parseRuns(env.FUZZ_RUNS);
}

const FLAG_ENV = {
  '--property': 'FUZZ_PROPERTY',
  '--seed': 'FUZZ_SEED',
  '--runs': 'FUZZ_RUNS',
  '--path': 'FUZZ_PATH',
  '--replay-path': 'FUZZ_REPLAY_PATH',
};

function parseArgToken(raw) {
  const eq = raw.indexOf('=');
  if (!raw.startsWith('--') || eq === -1) return { flag: raw, inline: undefined };
  return { flag: raw.slice(0, eq), inline: raw.slice(eq + 1) };
}

function takeFlagValue(flag, inline, args, index) {
  if (inline !== undefined) return { text: inline, consumed: 0 };
  const next = args[index + 1];
  if (next === undefined || next.startsWith('--')) fail(`${flag} 需要一个值`);
  return { text: next, consumed: 1 };
}

function applyFlag(raw, token, args, index, env) {
  if (!Object.hasOwn(FLAG_ENV, token.flag)) {
    fail(`未知参数或多余位置参数：${raw}`);
  }
  const value = takeFlagValue(token.flag, token.inline, args, index);
  env[FLAG_ENV[token.flag]] = requireFlagText(token.flag, value.text);
  return value.consumed;
}

function parseArgs(args, env) {
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === '-h' || raw === '--help') {
      console.log(USAGE);
      process.exit(0);
    }
    i += applyFlag(raw, parseArgToken(raw), args, i, env);
  }
}

function validateReplayEnv(env) {
  if (env.FUZZ_PATH && !env.FUZZ_SEED) {
    fail('--path 重放必须同时提供 --seed（或 FUZZ_SEED）');
  }
  if (env.FUZZ_REPLAY_PATH && !env.FUZZ_PATH) {
    fail('--replay-path 重放必须同时提供 --seed 与 --path');
  }
}

function normalizeProperty(env) {
  if (env.FUZZ_PROPERTY === '') delete env.FUZZ_PROPERTY;
  if (env.FUZZ_PROPERTY && !Object.hasOwn(PROPERTY_FILES, env.FUZZ_PROPERTY)) {
    fail(`未知属性：${env.FUZZ_PROPERTY}（可选：${PROPERTY_LIST}）`);
  }
}

function applyEnvDefaults(env) {
  if (env.FUZZ_SEED === undefined) env.FUZZ_SEED = String(randomSeed());
  if (env.FUZZ_RUNS === undefined) env.FUZZ_RUNS = '50';
}

function logFuzzRun(env) {
  console.log(
    `[fuzz]${env.FUZZ_PROPERTY ? ` property=${env.FUZZ_PROPERTY}` : ''} seed=${env.FUZZ_SEED} runs=${env.FUZZ_RUNS}${env.FUZZ_PATH ? ` path=${env.FUZZ_PATH}` : ''}${env.FUZZ_REPLAY_PATH ? ` replayPath=${env.FUZZ_REPLAY_PATH}` : ''}`,
  );
}

const env = { ...process.env };
parseArgs(process.argv.slice(2), env);
normalizeEnv(env);
validateReplayEnv(env);
normalizeProperty(env);
applyEnvDefaults(env);
logFuzzRun(env);

const vitestBin = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
if (!existsSync(vitestBin)) fail('未找到 vitest，请先执行 npm install');

const files = env.FUZZ_PROPERTY ? [PROPERTY_FILES[env.FUZZ_PROPERTY]] : ALL_FILES;
const result = spawnSync(process.execPath, [vitestBin, 'run', ...files], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
