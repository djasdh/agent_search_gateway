#!/usr/bin/env node
/** 打包随包 Python：下载校验 python-build-standalone，解压 python/ 到目标目录。 */
import { spawn } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { download as downloadFile, verifySha256 } from './http.mjs';

const PIN_FILE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'runtime',
  'pins.json',
);
const LICENSE_FILE = 'python-licenses.rst';
const USAGE = '用法: node scripts/install/bundle-python.mjs <platform> <destination>';
const RETRY_DELAYS_MS = [1000, 2000, 4000];
const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorSummary(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').trim() || '未知错误';
}

async function removePartial(file) {
  await fs.rm(file, { force: true }).catch(() => {});
}

async function downloadWithRetry({ url, file, download, label, sleep }) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await download(url, file);
      return;
    } catch (error) {
      await removePartial(file);
      const delay = RETRY_DELAYS_MS[attempt - 1];
      const next = delay === undefined ? '不再重试' : `${delay}ms 后重试`;
      console.error(
        `[bundle-python] ${label} 第 ${attempt}/${MAX_ATTEMPTS} 次下载失败，${next}: ${errorSummary(error)}`,
      );
      if (delay === undefined) {
        throw new Error(
          `${label} 下载失败（共尝试 ${attempt} 次）: ${errorSummary(error)}`,
          { cause: error },
        );
      }
      await sleep(delay);
    }
  }
}

async function withTempDir(task) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'asg-python-'));
  try {
    return await task(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function fetchVerified(url, sha256, file, download, label, sleep) {
  if (!url || !/^[0-9a-f]{64}$/i.test(sha256 || '')) {
    throw new Error(`缺少有效的 ${label} 地址或 SHA256`);
  }
  await downloadWithRetry({ url, file, download, label, sleep });
  await verifySha256(file, sha256, label);
}

function extractArchive(archivePath, destination) {
  return new Promise((resolve, reject) => {
    const tar = spawn(
      'tar',
      // 由 Node 切换目录，避免 Git Bash 的 tar 将 Windows 盘符路径当作 POSIX 路径。
      ['-xzf', '-', '--strip-components=1', '-k'],
      { cwd: destination, stdio: ['pipe', 'ignore', 'pipe'] },
    );
    let stderr = '';
    tar.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    tar.once('error', reject);
    tar.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`解压 Python 归档失败: ${stderr.trim() || `tar 退出码 ${code}`}`));
    });
    tar.stdin.on('error', () => {});
    const input = createReadStream(archivePath);
    input.on('error', reject);
    input.pipe(tar.stdin);
  });
}

async function ensureEmptyDestination(destination) {
  let stat;
  try {
    stat = await fs.lstat(destination);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isDirectory()) throw new Error(`目标路径不是目录: ${destination}`);
  if ((await fs.readdir(destination)).length > 0) {
    throw new Error(`拒绝覆盖已有文件: ${destination}`);
  }
}

export async function bundlePython({
  platform,
  destination,
  pins,
  download = downloadFile,
  sleep = defaultSleep,
}) {
  const asset = pins?.assets?.[platform];
  if (!asset) throw new Error(`pins 中没有平台 ${platform} 的 Python 资产`);
  await withTempDir(async (tmp) => {
    const archive = path.join(tmp, 'python.tar.gz');
    await fetchVerified(asset.url, asset.sha256, archive, download, 'Python 归档', sleep);
    await ensureEmptyDestination(destination);
    await fs.mkdir(destination, { recursive: true });
    await extractArchive(archive, destination);
  });
}

export async function bundleLicenses(
  pins,
  destination,
  download = downloadFile,
  sleep = defaultSleep,
) {
  const license = pins?.licenses;
  const target = path.join(path.dirname(path.resolve(destination)), LICENSE_FILE);
  await withTempDir(async (tmp) => {
    const file = path.join(tmp, LICENSE_FILE);
    await fetchVerified(license?.url, license?.sha256, file, download, LICENSE_FILE, sleep);
    await fs.copyFile(file, target, constants.COPYFILE_EXCL).catch((error) => {
      if (error.code === 'EEXIST') throw new Error(`拒绝覆盖已有文件: ${target}`);
      throw error;
    });
  });
}

async function main(argv = process.argv.slice(2)) {
  if (argv.length !== 2 || !argv[0] || !argv[1]) {
    console.error(USAGE);
    return 2;
  }
  const [platform, destinationArg] = argv;
  const destination = path.resolve(destinationArg);
  const pins = JSON.parse(await fs.readFile(PIN_FILE, 'utf8')).python;
  await bundlePython({ platform, destination, pins });
  await bundleLicenses(pins, destination);
  return 0;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`[bundle-python] 错误: ${error.message}`);
      process.exitCode = 1;
    },
  );
}
