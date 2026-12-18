/**
 * 安装器公共 HTTP 工具。
 *
 * Node 内置 fetch 不读取 HTTPS_PROXY；这里在检测到代理时优先用 curl/wget，
 * 否则先 fetch，失败再回退。所有下载只允许 https，先写临时文件再原子 rename。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { startTimeout } from '../lib/timeout.mjs';

const PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];

export function proxyEnvName() {
  for (const key of PROXY_KEYS) {
    if ((process.env[key] || '').trim()) return key;
  }
  return null;
}

export function assertHttps(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') {
    throw new Error(`安全限制：只允许 https，收到 ${url}`);
  }
  return parsed;
}

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'], ...options });
    } catch (error) {
      resolve({ code: null, stderr: error.message });
      return;
    }
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.once('error', (error) => resolve({ code: null, stderr: error.message }));
    child.once('close', (code) => resolve({ code, stderr }));
  });
}

function stripNonApiAuthorization(headers, isApi) {
  if (isApi) return;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'authorization') delete headers[key];
  }
}

function hasAuthorizationHeader(headers) {
  return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
}

/** 合并默认 UA、调用方自定义头与 GitHub token；Authorization 只发给 GitHub API。 */
export function buildHeaders(url, token, extra = {}) {
  const headers = { 'User-Agent': 'agent-search-gateway-installer', ...extra };
  const isApi = new URL(url).hostname === 'api.github.com';
  // Release 资产通常是 github.com / objects.githubusercontent.com 的地址，
  // 不能把 API token 跟着浏览器下载地址发过去。
  stripNonApiAuthorization(headers, isApi);
  if (!token) return headers;
  if (!isApi) return headers;
  if (hasAuthorizationHeader(headers)) return headers;
  headers.Authorization = `Bearer ${token}`;
  return headers;
}

function curlHeaderArgs(headers) {
  return Object.entries(headers).flatMap(([key, value]) => ['-H', `${key}: ${value}`]);
}

async function downloadWithCurl(url, dest, headers, logger) {
  const result = await run('curl', [
    '-fsSL',
    '--retry', '2',
    '--connect-timeout', '20',
    '--max-time', '600',
    '--proto', '=https',
    ...curlHeaderArgs(headers),
    '-o', dest,
    url,
  ]);
  if (result.code === 0) {
    logger?.(`已通过 curl 下载: ${path.basename(dest)}`);
    return null;
  }
  return `curl: ${result.stderr.trim() || `退出码 ${result.code}`}`;
}

async function downloadWithWget(url, dest, headers, logger) {
  const headerArgs = Object.entries(headers).map(([key, value]) => `--header=${key}: ${value}`);
  const result = await run('wget', [
    '-nv',
    '--https-only',
    '--max-redirect=5',
    ...headerArgs,
    '-O', dest,
    url,
  ]);
  if (result.code === 0) {
    logger?.(`已通过 wget 下载: ${path.basename(dest)}`);
    return null;
  }
  return `wget: ${result.stderr.trim() || `退出码 ${result.code}`}`;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function downloadFetchBody(res, url, dest, logger) {
  if (!res.body) return '响应没有内容';
  assertHttps(res.url || url);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
  logger?.(`已通过 fetch 下载: ${path.basename(dest)}`);
  return null;
}

async function downloadWithFetch(url, dest, headers, logger) {
  const timeout = startTimeout(600_000);
  try {
    const res = await fetch(url, { headers, redirect: 'follow', signal: timeout.signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return `HTTP ${res.status}`;
    }
    return await downloadFetchBody(res, url, dest, logger);
  } catch (error) {
    return `fetch: ${errorMessage(error)}`;
  } finally {
    timeout.dispose();
  }
}

/** 没有安装对应命令（spawn ENOENT / not found）不算“真实下载失败”。 */
function isMissingCommand(message) {
  return /ENOENT|not found|不是内部或外部命令/i.test(message);
}

/**
 * 把多次尝试的失败原因汇总成用户可读的错误文本。
 *
 * 旧实现只保留最后一次失败原因，macOS（没有 wget）会把真实的 403 限流
 * 掩盖成 `wget: spawn wget ENOENT`。这里保留全部原因，并在出现 403/429
 * 时优先提示配置 GITHUB_TOKEN。
 */
export function formatDownloadFailure(url, reasons, { proxy = null } = {}) {
  const lines = [`下载失败: ${url}`];
  const real = reasons.filter((item) => item && !isMissingCommand(item));
  if (real.length > 0) {
    for (const reason of real) lines.push(`- ${reason}`);
  } else {
    lines.push('- 没有可用的下载方式（fetch / curl / wget 均不可用或未安装）');
  }
  if (real.some((reason) => /HTTP\s*(403|429)|rate limit/i.test(reason))) {
    lines.push(
      '原因疑似 GitHub API 限流（403/429）：先 export GITHUB_TOKEN=$(gh auth token)（或 GH_TOKEN）再重试；CI 里请配置 GITHUB_TOKEN。',
    );
  } else if (proxy) {
    lines.push(`已检测到代理变量 ${proxy}，请检查代理是否可用。`);
  } else {
    lines.push(
      '若在代理环境，请设置 HTTPS_PROXY（或 https_proxy）后重试，例如 HTTPS_PROXY=http://127.0.0.1:7897。',
    );
  }
  return lines.join('\n');
}

async function tryDownloadAttempt(attempt, url, tmp, dest, requestHeaders, logger) {
  try {
    const failure = await attempt(url, tmp, requestHeaders, logger);
    if (failure) return failure;
    const stat = await fs.stat(tmp);
    if (stat.size === 0) throw new Error('下载内容为空');
    await fs.rename(tmp, dest);
    return null;
  } catch (error) {
    return errorMessage(error);
  }
}

/** 下载文件到 dest；失败抛错并清理临时文件。headers 用于 GitHub API 等需要自定义请求头的场景。 */
export async function download(url, dest, { token = '', logger, headers = {} } = {}) {
  assertHttps(url);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part-${process.pid}-${Date.now()}`;
  const requestHeaders = buildHeaders(url, token, headers);
  const proxy = proxyEnvName();
  const attempts = proxy
    ? [downloadWithCurl, downloadWithWget, downloadWithFetch]
    : [downloadWithFetch, downloadWithCurl, downloadWithWget];

  const reasons = [];
  try {
    for (const attempt of attempts) {
      const failure = await tryDownloadAttempt(attempt, url, tmp, dest, requestHeaders, logger);
      if (!failure) return dest;
      reasons.push(failure);
    }
    throw new Error(formatDownloadFailure(url, reasons, { proxy }));
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

export async function fetchText(url, { token = '', logger, headers = {} } = {}) {
  const tmp = path.join(process.cwd(), `.asg-fetch-${process.pid}-${Date.now()}`);
  try {
    await download(url, tmp, { token, logger, headers });
    return await fs.readFile(tmp, 'utf8');
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

export async function fetchJson(url, options = {}) {
  return JSON.parse(await fetchText(url, options));
}

export async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifySha256(file, expected, label = path.basename(file)) {
  if (!expected) return;
  const actual = await sha256File(file);
  if (actual !== expected.toLowerCase()) {
    await fs.rm(file, { force: true }).catch(() => {});
    throw new Error(`${label} SHA256 校验失败\n  期望: ${expected}\n  实际: ${actual}`);
  }
}
