#!/usr/bin/env node
/**
 * 一键安装器编排。
 *
 * 引导脚本（install.sh / install.ps1）负责下载完整包；install.sh 在 cli 成功后
 * 才切换到 data/current。本脚本负责：生成配置、安装 searxng/flaresolverr/浏览器、
 * 注册自启、启动自检。
 *
 * 用法：
 *   node scripts/install/cli.mjs --install-root <dir> [选项]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertNoLegacyConfig, prepareConfig, readGatewayPort } from './config.mjs';
import { readCurrentSwitchState, switchCurrent } from './state.mjs';
import { installBrowser } from './browser.mjs';
import { installFlareSolverr } from './flaresolverr.mjs';
import { writeLaunchJson } from './launch.mjs';
import { installSearxng } from './deps/searxng.mjs';
import { installService } from './service.mjs';
import { startTimeout } from '../lib/timeout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CURRENT_DIR = path.resolve(HERE, '..', '..');

function log(message) {
  console.log(`[install] ${message}`);
}

function warn(message) {
  console.error(`[install] 警告: ${message}`);
}

const USAGE = `用法: node scripts/install/cli.mjs --install-root <目录> [选项]

选项:
  --install-root <dir>     安装根目录（默认当前目录）
  --port <n>              网关端口（默认 3000）
  --searxng-port <n>      searxng 端口（默认 8888）
  --flaresolverr-port <n> FlareSolverr 端口（默认 8192）
  --searxng-mode <mode>   auto | native | external（默认 auto = native；0.3.4 起不支持 Docker）
  --searxng-url <url>     连接已有 searxng（隐含 external）
  --flaresolverr-url <url> 连接已有 FlareSolverr
  --no-deps               不安装 searxng / FlareSolverr
  --no-browser            不安装 Playwright chromium
  --no-service            不注册自启
  --no-start              安装后不启动
  --no-python-install     Windows 缺少 Python 时不自动安装
  --deps-only             只更新依赖与 launch.json（自更新联动用）
  --launch-only           只刷新 launch.json（自更新切换版本用）
  --switch-current        配置/deps/launch 成功后切换 data/current（install.sh 使用）
  --force                 重新生成配置
  --check                 只检查，不安装
  -h, --help              显示帮助
`;

const FLAG_OPTIONS = new Map([
  ['-h', 'help'],
  ['--help', 'help'],
  ['--no-deps', 'noDeps'],
  ['--no-browser', 'noBrowser'],
  ['--no-service', 'noService'],
  ['--no-start', 'noStart'],
  ['--no-python-install', 'noPythonInstall'],
  ['--deps-only', 'depsOnly'],
  ['--launch-only', 'launchOnly'],
  ['--switch-current', 'switchCurrent'],
  ['--force', 'force'],
  ['--check', 'check'],
]);

const VALUE_OPTIONS = new Map([
  ['--install-root', { key: 'installRoot', parse: (value) => path.resolve(value) }],
  ['--port', { key: 'port', parse: (value) => Number.parseInt(value, 10) }],
  ['--searxng-port', { key: 'searxngPort', parse: (value) => Number.parseInt(value, 10) }],
  [
    '--flaresolverr-port',
    { key: 'flaresolverrPort', parse: (value) => Number.parseInt(value, 10) },
  ],
  ['--searxng-mode', { key: 'searxngMode', parse: (value) => value }],
  ['--searxng-url', { key: 'searxngUrl', parse: (value) => value }],
  ['--flaresolverr-url', { key: 'flaresolverrUrl', parse: (value) => value }],
]);

const PORT_OPTIONS = [
  ['--port', 'port'],
  ['--searxng-port', 'searxngPort'],
  ['--flaresolverr-port', 'flaresolverrPort'],
];

function defaultOptions() {
  return {
    installRoot: process.cwd(),
    port: 3000,
    searxngPort: 8888,
    flaresolverrPort: 8192,
    searxngMode: 'auto',
    searxngUrl: '',
    flaresolverrUrl: '',
    noDeps: false,
    noBrowser: false,
    noService: false,
    noStart: false,
    noPythonInstall: false,
    depsOnly: false,
    launchOnly: false,
    switchCurrent: false,
    force: false,
    check: false,
    help: false,
  };
}

function takeOptionValue(argv, index, name) {
  const value = argv[index];
  if (!value || value.startsWith('-')) throw new Error(`${name} 需要一个值`);
  return value;
}

function validatePorts(opts) {
  for (const [key, field] of PORT_OPTIONS) {
    const value = opts[field];
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`${key} 不是合法端口: ${value}`);
    }
  }
}

function validateSearxngMode(opts) {
  if (!['auto', 'native', 'external'].includes(opts.searxngMode)) {
    throw new Error(
      `--searxng-mode 只支持 auto | native | external（0.3.4 起不再支持 Docker）: ${opts.searxngMode}`,
    );
  }
}

export function parseArgs(argv) {
  const opts = defaultOptions();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const flagKey = FLAG_OPTIONS.get(arg);
    if (flagKey) {
      opts[flagKey] = true;
      continue;
    }
    const spec = VALUE_OPTIONS.get(arg);
    if (spec) {
      opts[spec.key] = spec.parse(takeOptionValue(argv, ++i, arg));
      continue;
    }
    throw new Error(`未知参数: ${arg}\n\n${USAGE}`);
  }
  validatePorts(opts);
  validateSearxngMode(opts);
  return opts;
}

export function platformTag(platform = process.platform, arch = process.arch) {
  const map = {
    linux: { x64: 'linux-x64', arm64: 'linux-arm64' },
    darwin: { x64: 'darwin-x64', arm64: 'darwin-arm64' },
    win32: { x64: 'win32-x64' },
  };
  const tag = map[platform]?.[arch];
  if (!tag) throw new Error(`不支持的平台: ${platform}/${arch}`);
  return tag;
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function readPins() {
  for (const file of [path.join(CURRENT_DIR, 'runtime', 'pins.json'), path.join(CURRENT_DIR, 'runtime.json')]) {
    if (await exists(file)) return readJson(file);
  }
  throw new Error(`未找到 runtime/pins.json（版本目录: ${CURRENT_DIR}）`);
}

async function readVersion() {
  for (const file of [path.join(CURRENT_DIR, 'version.json'), path.join(CURRENT_DIR, 'package.json')]) {
    if (await exists(file)) {
      const data = await readJson(file);
      return data.version || 'unknown';
    }
  }
  return 'unknown';
}

async function nodePath(installRoot) {
  if (process.platform === 'win32') {
    const local = path.join(installRoot, 'data', 'toolchain', 'node', 'node.exe');
    if (await exists(local)) return local;
  } else {
    const local = path.join(installRoot, 'data', 'toolchain', 'node', 'bin', 'node');
    if (await exists(local)) return local;
  }
  return process.execPath;
}

async function ensureLauncher({ installRoot, currentDir }) {
  const targetDir = path.join(installRoot, 'bin');
  await fs.mkdir(targetDir, { recursive: true });
  const source = path.join(currentDir, 'bin', 'asg.mjs');
  if (!(await exists(source))) return;
  const target = path.join(targetDir, 'asg.mjs');
  await fs.copyFile(source, target);
  await fs.chmod(target, 0o755).catch(() => {});
}

async function writeDepsState({ installRoot, pins }) {
  const file = path.join(installRoot, 'data', 'runtime', 'deps.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    `${JSON.stringify(
      {
        searxng: pins.searxng || null,
        flaresolverr: pins.flaresolverr || null,
        playwright: pins.playwright || null,
        updated_at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
}

async function readPreviousInstalled(file, version) {
  try {
    const existing = JSON.parse(await fs.readFile(file, 'utf8'));
    const old = existing?.current;
    if (old && typeof old.version === 'string' && old.version !== version) {
      return {
        version: old.version,
        dir: old.dir,
        installedAt: old.installedAt || null,
      };
    }
  } catch {
    // 首次安装或旧文件损坏：不阻塞安装。
  }
  return null;
}

/**
 * data/installed.json：自更新引擎唯一认的安装状态。
 *
 * 安装器只写 data/current.json 会让 `asg update check` 误判“未安装”，
 * 因此这里在同一事务里补齐；结构与 scripts/self-update/cli.mjs 的 writeInstalled 一致。
 */
async function writeInstalledState({ installRoot, version, platform, currentDir }) {
  const file = path.join(installRoot, 'data', 'installed.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const previous = await readPreviousInstalled(file, version);

  const repo = (process.env.ASG_REPO || '').trim() || 'djasdh/agent_search_gateway';
  const payload = {
    schemaVersion: 1,
    repo,
    platform,
    current: {
      version,
      dir: currentDir,
      installedAt: new Date().toISOString(),
    },
    previous,
    updatedAt: new Date().toISOString(),
  };

  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
  return payload;
}

function pickOldSwitchState(state) {
  if (state.installedCurrent) return state.installedCurrent;
  if (state.current?.version) {
    return { version: state.current.version, dir: state.current.dir };
  }
  return null;
}

function optionalField(value, key) {
  return value ? value[key] : undefined;
}

function firstDefined(values, fallback) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return fallback;
}

function sameVersionPrevious(state) {
  const installed = state.installedPrevious;
  const current = state.current;
  return {
    previousDir: firstDefined(
      [optionalField(installed, 'dir'), optionalField(current, 'previousDir')],
      null,
    ),
    previousVersion: firstDefined(
      [optionalField(installed, 'version'), optionalField(current, 'previousVersion')],
      null,
    ),
  };
}

/** 计算切换 current 时的 previous：优先沿用 installed.json，缺失时回退 current.json。 */
async function previousForSwitch(installRoot, version) {
  const state = await readCurrentSwitchState(installRoot);
  const old = pickOldSwitchState(state);

  if (old?.version && old.version !== version) {
    return { previousDir: old.dir ?? null, previousVersion: old.version };
  }
  if (old?.version === version) {
    return sameVersionPrevious(state);
  }
  return { previousDir: null, previousVersion: null };
}

async function resolveSearxng({ installRoot, platform, pins, opts, logger }) {
  let result = {
    mode: 'external',
    url: opts.searxngUrl || `http://127.0.0.1:${opts.searxngPort}`,
    version: 'external',
    launch: null,
  };
  if (opts.noDeps || opts.searxngUrl) return result;
  logger(`安装 searxng（模式: ${opts.searxngMode}）...`);
  result = await installSearxng({
    root: installRoot,
    platform,
    pins,
    logger,
    options: {
      mode: opts.searxngMode,
      port: opts.searxngPort,
      pythonPath: '',
      noPythonInstall: opts.noPythonInstall,
    },
  });
  return result;
}

async function resolveFlareSolverr({ installRoot, platform, pins, opts, logger }) {
  let result = { enabled: true, launch: null, version: 'external' };
  let url = opts.flaresolverrUrl || `http://127.0.0.1:${opts.flaresolverrPort}`;
  if (!opts.noDeps && !opts.flaresolverrUrl) {
    logger('安装 FlareSolverr ...');
    result = await installFlareSolverr({
      root: installRoot,
      platform,
      pins,
      logger,
      port: opts.flaresolverrPort,
    });
    url = `http://127.0.0.1:${opts.flaresolverrPort}`;
  }
  if (!result.enabled) {
    warn(result.reason || 'FlareSolverr 未启用');
  }
  return { result, url };
}

async function installDeps({ installRoot, platform, pins, opts, logger }) {
  const searxngResult = await resolveSearxng({ installRoot, platform, pins, opts, logger });
  const searxngUrl = searxngResult.url || `http://127.0.0.1:${opts.searxngPort}`;
  const { result: flaresolverrResult, url: flaresolverrUrl } = await resolveFlareSolverr({
    installRoot,
    platform,
    pins,
    opts,
    logger,
  });
  return { searxngResult, searxngUrl, flaresolverrResult, flaresolverrUrl };
}

async function waitHealth(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const timeout = startTimeout(3000);
    try {
      const res = await fetch(url, { signal: timeout.signal });
      const ok = res.ok;
      await res.body?.cancel().catch(() => {});
      if (ok) return true;
    } catch {
      /* 继续等 */
    } finally {
      timeout.dispose();
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

/** 自更新切换版本时只替换 gateway，保留现有 searxng / FlareSolverr 条目。 */
export async function refreshLaunchWithGateway({ installRoot, gatewayLaunch }) {
  const launchPath = path.join(installRoot, 'data', 'runtime', 'launch.json');
  let existing = { services: [] };
  try {
    existing = JSON.parse(await fs.readFile(launchPath, 'utf8'));
  } catch {
    existing = { services: [] };
  }
  const services = (existing.services || []).filter((item) => item && item.name !== 'gateway');
  services.push(gatewayLaunch);
  return writeLaunchJson({ installRoot, services });
}

function logCheckSummary(opts) {
  log(`searxng: ${opts.searxngUrl || `http://127.0.0.1:${opts.searxngPort}`}（${opts.searxngMode}）`);
  log(`flaresolverr: ${opts.flaresolverrUrl || `http://127.0.0.1:${opts.flaresolverrPort}`}`);
  log('检查完成（未做任何修改）');
}

function buildGatewayLaunch({ installRoot, node, port }) {
  return {
    name: 'gateway',
    command: [node, path.join(CURRENT_DIR, 'dist', 'index.js')],
    cwd: installRoot,
    env: {
      GATEWAY_CONFIG_FILE: path.join(installRoot, 'gateway.yaml'),
      GATEWAY_SECRETS_FILE: path.join(installRoot, 'secrets.yaml'),
    },
    health: `http://127.0.0.1:${port}/health`,
  };
}

function buildLaunchServices(deps, gatewayLaunch) {
  return [
    deps.searxngResult.launch ? { ...deps.searxngResult.launch, name: 'searxng' } : null,
    deps.flaresolverrResult.launch
      ? { ...deps.flaresolverrResult.launch, name: 'flaresolverr' }
      : null,
    gatewayLaunch,
  ];
}

async function guardLegacyConfig(opts, installRoot) {
  // ---- 旧配置守卫 ----
  // 0.4.x 移除了旧平台段与旧搜索路由字段；在安装依赖、重写配置与切换 current 前 fail fast。
  // --launch-only / --deps-only 不重写配置，行为不变。
  if (opts.launchOnly || opts.depsOnly) return;
  await assertNoLegacyConfig(installRoot);
}

async function refreshLaunchOnly({ installRoot, gatewayLaunch }) {
  const launchFile = await refreshLaunchWithGateway({ installRoot, gatewayLaunch });
  log(`已刷新启动清单: ${launchFile}`);
  return 0;
}

async function updateDepsOnly({ installRoot, pins, deps, gatewayLaunch }) {
  const launchFile = await writeLaunchJson({
    installRoot,
    services: buildLaunchServices(deps, gatewayLaunch),
  });
  await writeDepsState({ installRoot, pins });
  log(`依赖更新完成，启动清单: ${launchFile}`);
  return 0;
}

async function switchToCurrent({ installRoot, version }) {
  const previous = await previousForSwitch(installRoot, version);
  await switchCurrent({
    root: installRoot,
    dir: CURRENT_DIR,
    version,
    ...previous,
  });
  log(`已切换 data/current: ${version}`);
}

async function prepareAndWriteConfig({
  installRoot,
  opts,
  deps,
  gatewayLaunch,
  pins,
  version,
}) {
  // ---- 配置 ----
  const config = await prepareConfig({
    installRoot,
    currentDir: CURRENT_DIR,
    port: opts.port,
    searxngUrl: deps.searxngUrl,
    flaresolverrUrl: deps.flaresolverrUrl,
    flaresolverrEnabled: Boolean(deps.flaresolverrResult.enabled),
    logger: log,
  });

  // prepareConfig 对已有配置保留原端口；后续启动/健康检查以实际配置为准。
  const gatewayPort = await readGatewayPort(installRoot, opts.port);
  gatewayLaunch.health = `http://127.0.0.1:${gatewayPort}/health`;

  // ---- 浏览器 ----
  if (!opts.noBrowser) {
    await installBrowser({ currentDir: CURRENT_DIR, logger: log });
  }

  // ---- launch.json ----
  const launchFile = await writeLaunchJson({
    installRoot,
    services: buildLaunchServices(deps, gatewayLaunch),
  });
  await writeDepsState({ installRoot, pins });
  log(`启动清单: ${launchFile}`);

  // ---- 切换 current ----
  // 配置/deps/launch 都成功后才切换；随后的服务启动会使用新版本。
  if (opts.switchCurrent) {
    await switchToCurrent({ installRoot, version });
  }

  return { config, gatewayPort };
}

async function registerService({ installRoot, platform, node, opts }) {
  // ---- 自启 ----
  let service = null;
  if (!opts.noService) {
    log('注册用户级自启 ...');
    try {
      service = await installService({ root: installRoot, platform, nodePath: node, logger: log });
    } catch (error) {
      warn(`注册自启失败（不影响网关本体）: ${error.message}`);
    }
  }
  return service;
}

function initialServiceStarted(service) {
  if (!service) return false;
  return Boolean(service.active || service.loaded);
}

function hasRegisteredTask(service) {
  if (!service) return false;
  return Boolean(service.registered && service.taskName);
}

function taskFailureDetail(result) {
  return (result.stderr || result.stdout || '').trim();
}

function startWindowsTask(service) {
  // Windows 计划任务是 onlogon，需要显式 run 才会立即启动。
  const serviceStarted = initialServiceStarted(service);
  if (!hasRegisteredTask(service)) return serviceStarted;
  const result = spawnSync('schtasks', ['/run', '/tn', service.taskName], { encoding: 'utf8' });
  if (result.status === 0) {
    log('登录计划任务已启动');
    return true;
  }
  warn(`计划任务启动失败: ${taskFailureDetail(result)}`);
  return serviceStarted;
}

async function ensureGatewayRunning({ opts, serviceStarted, installRoot, gatewayPort }) {
  // ---- 启动与健康检查 ----
  if (opts.noStart) return;
  if (serviceStarted) {
    log('等待网关健康检查 ...');
    const ok = await waitHealth(`http://127.0.0.1:${gatewayPort}/health`, 90_000);
    if (!ok) throw new Error('网关启动后健康检查超时');
    log('网关已就绪');
    return;
  }
  log(`未注册自启或未自动启动；手动启动：node ${path.join(installRoot, 'bin', 'asg.mjs')} start`);
}

function logCompletion({ gatewayPort, deps, config }) {
  log('');
  log('安装完成');
  log(`  网关: http://127.0.0.1:${gatewayPort}/mcp`);
  log(`  MCP 工具 python 已默认启用，调用示例: {"code":"print(1 + 1)"}`);
  log(`  searxng: ${deps.searxngUrl}`);
  log(`  FlareSolverr: ${deps.flaresolverrUrl}${deps.flaresolverrResult.enabled ? '' : '（已关闭）'}`);
  log(`  配置: ${config.configPath}`);
  log(`  密钥: ${config.secretsPath}`);
  if (config.token) log('  gateway.token 已写入 secrets.yaml');
}

async function finishInstall({
  installRoot,
  platform,
  node,
  opts,
  version,
  gatewayPort,
  deps,
  config,
}) {
  const service = await registerService({ installRoot, platform, node, opts });
  const serviceStarted = startWindowsTask(service);
  await ensureGatewayRunning({ opts, serviceStarted, installRoot, gatewayPort });

  // ---- 记录安装状态（自更新引擎读取 data/installed.json）----
  // install.sh 在 cli 成功后才切换 data/current；这里必须写本次安装目录，
  // 不能从 data/current 读到旧版本目录。
  await writeInstalledState({
    installRoot,
    version,
    platform,
    currentDir: CURRENT_DIR,
  });
  logCompletion({ gatewayPort, deps, config });
}

async function runInstall({ opts, installRoot, platform, pins, version, node }) {
  await guardLegacyConfig(opts, installRoot);

  await fs.mkdir(path.join(installRoot, 'data'), { recursive: true });
  await ensureLauncher({ installRoot, currentDir: CURRENT_DIR });

  // --launch-only / --deps-only 不会重写配置，端口应沿用已有 gateway.yaml。
  const configuredPort = await readGatewayPort(installRoot, opts.port);
  const gatewayLaunch = buildGatewayLaunch({ installRoot, node, port: configuredPort });

  if (opts.launchOnly) {
    return refreshLaunchOnly({ installRoot, gatewayLaunch });
  }

  const deps = await installDeps({ installRoot, platform, pins, opts, logger: log });
  log(`searxng: ${deps.searxngUrl}（${deps.searxngResult.mode}）`);

  if (opts.depsOnly) {
    return updateDepsOnly({ installRoot, pins, deps, gatewayLaunch });
  }

  const { config, gatewayPort } = await prepareAndWriteConfig({
    installRoot,
    opts,
    deps,
    gatewayLaunch,
    pins,
    version,
  });

  await finishInstall({
    installRoot,
    platform,
    node,
    opts,
    version,
    gatewayPort,
    deps,
    config,
  });
  return 0;
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const installRoot = path.resolve(opts.installRoot);
  const platform = platformTag();
  const pins = await readPins();
  const version = await readVersion();
  const node = await nodePath(installRoot);

  log(`安装根: ${installRoot}`);
  log(`版本: ${version}（${platform}）`);

  if (opts.check) {
    logCheckSummary(opts);
    return 0;
  }

  return runInstall({ opts, installRoot, platform, pins, version, node });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(`[install] 错误: ${error.message}`);
      process.exit(1);
    },
  );
}
