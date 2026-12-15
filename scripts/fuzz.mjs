#!/usr/bin/env node
/**
 * 运行可重放的网络故障属性测试。
 *
 * 用法：node scripts/fuzz.mjs [--seed <非负整数>] [--runs <正整数>] [--path <反例路径>]
 * 等价环境变量：FUZZ_SEED / FUZZ_RUNS / FUZZ_PATH。
 * --path 对应 fast-check 的反例路径，重放时必须同时指定 seed。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `用法: node scripts/fuzz.mjs [选项]

选项:
  --seed <n>   fast-check 随机种子（非负整数）
  --runs <n>   属性测试运行次数（正整数）
  --path <p>   fast-check 反例路径（重放时需同时给出 --seed）
  -h, --help   显示本帮助

也可通过环境变量 FUZZ_SEED / FUZZ_RUNS / FUZZ_PATH 指定。`;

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
    default:
      fail(`未知参数或多余位置参数：${raw}`);
  }
}

if (env.FUZZ_PATH && !env.FUZZ_SEED) {
  fail('--path 重放必须同时提供 --seed（或 FUZZ_SEED）');
}
if (!env.FUZZ_SEED) env.FUZZ_SEED = String(Math.floor(Math.random() * 0xffffffff));
if (!env.FUZZ_RUNS) env.FUZZ_RUNS = '50';
console.log(
  `[fuzz] seed=${env.FUZZ_SEED} runs=${env.FUZZ_RUNS}${env.FUZZ_PATH ? ` path=${env.FUZZ_PATH}` : ''}`,
);

const vitestBin = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
if (!existsSync(vitestBin)) fail('未找到 vitest，请先执行 npm install');

const result = spawnSync(process.execPath, [vitestBin, 'run', '__tests__/network-fuzz.test.ts'], {
  cwd: ROOT,
  env,
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
