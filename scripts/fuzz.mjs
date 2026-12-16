#!/usr/bin/env node
/**
 * 运行可重放的网络故障与有状态模型 fuzz 属性测试。
 *
 * 用法：node scripts/fuzz.mjs [--property <id>] [--seed <非负整数>] [--runs <正整数>] [--path <反例路径>] [--replay-path <模型路径>]
 * 等价环境变量：FUZZ_PROPERTY / FUZZ_SEED / FUZZ_RUNS / FUZZ_PATH / FUZZ_REPLAY_PATH。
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
  'search.stateful': '__tests__/search-stateful-fuzz.test.ts',
  'search.connection': '__tests__/search-connection-fuzz.test.ts',
  'flaresolverr.stateful': '__tests__/flaresolverr-stateful-fuzz.test.ts',
};
const ALL_FILES = [...new Set(Object.values(PROPERTY_FILES))];
const PROPERTY_LIST = Object.keys(PROPERTY_FILES).join(' | ');
const USAGE = `用法: node scripts/fuzz.mjs [选项]

选项:
  --property <id>  只运行指定属性（${PROPERTY_LIST}）
  --seed <n>       fast-check 随机种子（非负整数）
  --runs <n>       属性测试运行次数（正整数）
  --path <p>       fast-check 反例路径（重放时需同时给出 --seed）
  --replay-path <p> 模型属性（fc.commands）的 replayPath（重放时需配合 --seed/--path）
  -h, --help       显示本帮助

也可通过环境变量 FUZZ_PROPERTY / FUZZ_SEED / FUZZ_RUNS / FUZZ_PATH / FUZZ_REPLAY_PATH 指定。`;

function fail(message) {
  console.error(`[fuzz] ${message}\n\n${USAGE}`);
  process.exit(2);
}

const env = { ...process.env };
const args = process.argv.slice(2);

for (let i = 0; i < args.length; i += 1) {
  const raw = args[i];
  if (raw === '-h' || raw === '--help') {
    console.log(USAGE);
    process.exit(0);
  }
  let flag = raw;
  let value;
  const eq = raw.indexOf('=');
  if (raw.startsWith('--') && eq !== -1) {
    flag = raw.slice(0, eq);
    value = raw.slice(eq + 1);
  }
  const takeValue = () => {
    if (value !== undefined) return value;
    const next = args[++i];
    if (next === undefined || next.startsWith('--')) fail(`${flag} 需要一个值`);
    return next;
  };
  switch (flag) {
    case '--property': {
      const text = takeValue();
      if (!text) fail('--property 不能为空');
      env.FUZZ_PROPERTY = text;
      break;
    }
    case '--seed': {
      const text = takeValue();
      const seed = Number(text);
      if (!Number.isInteger(seed) || seed < 0) fail(`--seed 必须是非负整数，收到：${text}`);
      env.FUZZ_SEED = String(seed);
      break;
    }
    case '--runs': {
      const text = takeValue();
      const runs = Number(text);
      if (!Number.isInteger(runs) || runs <= 0) fail(`--runs 必须是正整数，收到：${text}`);
      env.FUZZ_RUNS = String(runs);
      break;
    }
    case '--path': {
      const text = takeValue();
      if (!text) fail('--path 不能为空');
      env.FUZZ_PATH = text;
      break;
    }
    case '--replay-path': {
      const text = takeValue();
      if (!text) fail('--replay-path 不能为空');
      env.FUZZ_REPLAY_PATH = text;
      break;
    }
    default:
      fail(`未知参数或多余位置参数：${raw}`);
  }
}

if (env.FUZZ_PATH && !env.FUZZ_SEED) {
  fail('--path 重放必须同时提供 --seed（或 FUZZ_SEED）');
}
if (env.FUZZ_REPLAY_PATH && !env.FUZZ_PATH) {
  fail('--replay-path 重放必须同时提供 --seed 与 --path');
}
if (env.FUZZ_PROPERTY === '') delete env.FUZZ_PROPERTY;
if (env.FUZZ_PROPERTY && !(env.FUZZ_PROPERTY in PROPERTY_FILES)) {
  fail(`未知属性：${env.FUZZ_PROPERTY}（可选：${PROPERTY_LIST}）`);
}
if (!env.FUZZ_SEED) env.FUZZ_SEED = String(Math.floor(Math.random() * 0xffffffff));
if (!env.FUZZ_RUNS) env.FUZZ_RUNS = '50';
console.log(
  `[fuzz]${env.FUZZ_PROPERTY ? ` property=${env.FUZZ_PROPERTY}` : ''} seed=${env.FUZZ_SEED} runs=${env.FUZZ_RUNS}${env.FUZZ_PATH ? ` path=${env.FUZZ_PATH}` : ''}${env.FUZZ_REPLAY_PATH ? ` replayPath=${env.FUZZ_REPLAY_PATH}` : ''}`,
);

const vitestBin = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
if (!existsSync(vitestBin)) fail('未找到 vitest，请先执行 npm install');

const files = env.FUZZ_PROPERTY ? [PROPERTY_FILES[env.FUZZ_PROPERTY]] : ALL_FILES;
const result = spawnSync(process.execPath, [vitestBin, 'run', ...files], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
