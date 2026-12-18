#!/usr/bin/env node
/**
 * CI E2E：用本地 HTTPS server 模拟 GitHub Release，只返回 runtime.json 与目标资产。
 * 仅子进程使用临时 CURL_HOME/.curlrc + 临时证书，不关闭 TLS 校验。
 */
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PLATFORMS = new Set(['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64']);
const PROXY_ENV = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'CURL_CA_BUNDLE', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
];
const INSTALL_FLAGS = ['--no-service', '--no-start', '--no-deps', '--no-browser', '--no-python-install'];

function fail(message) {
  throw new Error(message);
}

/** Windows 的 openssl 通常在 Git Bash 的 usr/bin，不在系统 PATH。 */
function findOpenssl() {
  const candidates = ['openssl'];
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (base) candidates.push(path.join(base, 'Git', 'usr', 'bin', 'openssl.exe'));
    }
    const git = spawnSync('where.exe', ['git'], { encoding: 'utf8' }).stdout?.split(/\r?\n/).find(Boolean);
    if (git) candidates.push(path.join(path.dirname(path.dirname(git.trim())), 'usr', 'bin', 'openssl.exe'));
  }
  return candidates.find((file) => spawnSync(file, ['version'], { stdio: 'ignore' }).status === 0)
    ?? fail('未找到 openssl（Windows 需要 Git Bash 的 openssl.exe）');
}

async function makeCert(tmp) {
  const keyFile = path.join(tmp, 'key.pem');
  const certFile = path.join(tmp, 'cert.pem');
  const slash = (file) => file.replaceAll('\\', '/');
  const result = spawnSync(findOpenssl(), [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=github.com',
    '-addext', 'subjectAltName=DNS:github.com',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
    '-keyout', slash(keyFile), '-out', slash(certFile),
  ], { encoding: 'utf8' });
  if (result.status !== 0) fail(`openssl 生成测试证书失败: ${(result.stderr || result.stdout || '').trim()}`);
  return { key: await fs.readFile(keyFile), cert: await fs.readFile(certFile), certFile };
}

/** 只提供两条精确路由；其它路径一律 404 并记为异常请求。 */
function serve(req, res, state) {
  const hit = req.method === 'GET' ? state.routes.get(req.url) : undefined;
  if (!hit) {
    state.counts.other += 1;
    res.writeHead(req.method === 'GET' ? 404 : 405).end();
    return;
  }
  state.counts[hit.kind] += 1;
  res.writeHead(200, { 'content-type': hit.type, 'content-length': hit.body.length });
  res.end(hit.body);
}

async function startServer(tmp, fixtureRepo, assets) {
  const { key, cert } = await makeCert(tmp);
  const base = `/${fixtureRepo}/releases`;
  const routes = new Map([
    [`${base}/latest/download/runtime.json`, { kind: 'runtime', type: 'application/json', body: assets.runtimeBytes }],
    [`${base}/download/v${assets.version}/${assets.assetName}`, { kind: 'asset', type: 'application/octet-stream', body: assets.assetBytes }],
  ]);
  const state = { routes, counts: { runtime: 0, asset: 0, other: 0 } };
  const server = https.createServer({ key, cert }, (req, res) => serve(req, res, state));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, counts: state.counts, port: server.address().port };
}

function checkAssetName(name, platform) {
  if (!name) fail(`runtime.json 缺少 ${platform} 资产`);
  if (path.basename(name) !== name) fail(`runtime.json 资产名非法: ${name}`);
  return name;
}

function selectAsset(runtime, platform) {
  const version = String(runtime.version || '').replace(/^v/, '');
  if (!version) fail('runtime.json 缺少 version');
  const assets = runtime.assets || {};
  const asset = assets[platform] || {};
  return { version, assetName: checkAssetName(asset.name, platform) };
}

async function loadAssets(assetsDir) {
  const platform = `${process.platform}-${process.arch}`;
  if (!PLATFORMS.has(platform)) fail(`不支持的平台: ${platform}`);
  const runtimeBytes = await fs.readFile(path.join(assetsDir, 'runtime.json'));
  const runtime = JSON.parse(runtimeBytes.toString('utf8'));
  const { version, assetName } = selectAsset(runtime, platform);
  const assetBytes = await fs.readFile(path.join(assetsDir, assetName));
  return { version, assetName, runtimeBytes, assetBytes };
}

async function writeCurlrc(tmp, certFile, port) {
  const certPath = certFile.replaceAll('\\', '/');
  const lines = [
    `connect-to = "github.com:443:127.0.0.1:${port}"`,
    'noproxy = "github.com"',
    `cacert = "${certPath}"`,
    '',
  ];
  await fs.writeFile(path.join(tmp, '.curlrc'), lines.join('\n'));
}

function runInstaller(installRoot, fixtureRepo, tmp) {
  const win = process.platform === 'win32';
  const script = path.join(ROOT, 'scripts', win ? 'install.ps1' : 'install.sh');
  const args = win
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Dir', installRoot, '--repo', fixtureRepo, ...INSTALL_FLAGS]
    : [script, '--dir', installRoot, '--repo', fixtureRepo, ...INSTALL_FLAGS];
  const env = { ...process.env, CURL_HOME: tmp };
  for (const key of PROXY_ENV) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(win ? 'pwsh' : 'bash', args, { cwd: ROOT, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

function assertRequests(counts) {
  if (counts.runtime !== 1 || counts.asset !== 1 || counts.other !== 0) {
    fail(`本地 Release 请求校验失败: runtime=${counts.runtime} asset=${counts.asset} other=${counts.other}`);
  }
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

async function main() {
  const [assetsArg, rootArg] = process.argv.slice(2);
  if (!assetsArg || !rootArg) fail('用法: node scripts/install/e2e-install.mjs <assets-dir> <install-root>');
  const assets = await loadAssets(path.resolve(assetsArg));
  const fixtureRepo = `asg-ci-local/fixture-${crypto.randomBytes(8).toString('hex')}`;
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'asg-e2e-'));
  let server;
  try {
    server = await startServer(tmp, fixtureRepo, assets);
    await writeCurlrc(tmp, path.join(tmp, 'cert.pem'), server.port);
    const result = await runInstaller(path.resolve(rootArg), fixtureRepo, tmp);
    if (result.code !== 0) fail(`安装脚本失败: code=${result.code} signal=${result.signal ?? ''}`);
    assertRequests(server.counts);
    console.log('[e2e] 本地模拟 Release 的两次请求均已到达，安装通过');
  } finally {
    if (server) await closeServer(server.server);
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`[e2e] 错误: ${error.message}`);
  process.exit(1);
});
