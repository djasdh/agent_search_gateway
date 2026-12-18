/**
 * searxng 安装模块（一键安装器依赖）。
 *
 * 模式：
 *   - auto    ：等同 native（0.3.4 起不再支持 Docker 部署）
 *   - native  ：pins.archive 源码 + venv + granian（唯一的本地安装方式）
 *   - external：连接已有 searxng，不安装
 *
 * 目录：<root>/data/deps/searxng/
 *   ├─ settings.yml      生成的配置（含免费扩展引擎）
 *   ├─ src/              原生源码（pins.searxng.commit）+ searxng-ext 免费引擎
 *   ├─ venv/             原生 Python 虚拟环境
 *   ├─ cache/            下载缓存（源码 ZIP、Windows Python 安装包）
 *   └─ install.json      安装记录（模式/版本/端口）
 *
 * 所有下载交给 ../http.mjs（代理优先、仅 https、临时文件 + rename）。
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { download, sha256File, verifySha256 } from '../http.mjs';
import { patchValkeyDbFile, unpackZip } from './windows-patch.mjs';
import { startTimeout } from '../../lib/timeout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 完整包 / 仓库根（scripts/install/deps 的上三级） */
const PACKAGE_ROOT = path.resolve(HERE, '..', '..', '..');
const DEPS_REL = path.join('data', 'deps', 'searxng');
const MIN_PYTHON = [3, 11];
const WINDOWS_PYTHON_VERSION = '3.12.10';
const WINDOWS_PYTHON_URL =
  `https://www.python.org/ftp/python/${WINDOWS_PYTHON_VERSION}/` +
  `python-${WINDOWS_PYTHON_VERSION}-amd64.exe`;
const HEALTH_PATH = '/healthz';

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function makeLogger(logger) {
  if (typeof logger === 'function') return logger;
  return (message) => console.log(`[searxng] ${message}`);
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function writeAtomic(file, text, mode) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, file);
  if (mode) await fs.chmod(file, mode).catch(() => {});
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function writeJson(file, data) {
  await writeAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
}

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** 依次在 root、root/data/current、完整包根目录查找项目内文件 */
async function resolveProjectPath(root, relative, { required = false, kind = 'file' } = {}) {
  const bases = [
    path.resolve(root),
    path.join(path.resolve(root), 'data', 'current'),
    PACKAGE_ROOT,
  ];
  for (const base of bases) {
    const candidate = path.join(base, relative);
    if (existsSync(candidate)) return candidate;
  }
  if (required) {
    throw new Error(`未找到 ${relative}（已查找: ${bases.join(', ')}）`);
  }
  return null;
}

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env || process.env,
        stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', error });
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout = (stdout + chunk.toString('utf8')).slice(-8000);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8000);
    });

    let timer = null;
    if (options.timeout) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
      }, options.timeout);
    }

    child.once('error', (error) => {
      if (timer) clearTimeout(timer);
      resolve({ code: null, stdout, stderr, error });
    });
    child.once('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function runOrThrow(command, args, options = {}) {
  const result = await run(command, args, options);
  if (result.error) {
    throw new Error(`无法执行 ${command}：${result.error.message}`);
  }
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(
      `命令执行失败（退出码 ${result.code}）：${command} ${args.join(' ')}` +
        (detail ? `\n${detail}` : ''),
    );
  }
  return result;
}

function isMergeObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, override) {
  if (!isMergeObject(override)) return override;
  const target = isMergeObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(override)) {
    if (isMergeObject(value)) {
      target[key] = deepMerge(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

function venvPythonPath(venvDir, platform) {
  return platform === 'win32' || platform.startsWith('win32')
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
}

// ---------------------------------------------------------------------------
// 项目资产：settings 模板 / searxng-ext
// ---------------------------------------------------------------------------

const RETIRED_COMMERCIAL_ENGINE_NAMES = new Set([
  'exaapi',
  'tavily',
  'firecrawl',
  'zhihu',
  'zhihu web',
  'youcom',
]);
const RETIRED_COMMERCIAL_ENGINE_FILES = ['firecrawl.py', 'tavily.py', 'youcom.py', 'zhihu.py'];
const RETIRED_COMMERCIAL_PLUGIN_FILES = ['quota.py'];

async function loadTemplate(root) {
  const file = await resolveProjectPath(root, path.join('searxng-ext', 'settings.template.yml'), {
    required: true,
  });
  return { file, text: await fs.readFile(file, 'utf8') };
}

async function resolveExtDir(root) {
  const dir = await resolveProjectPath(root, 'searxng-ext', { kind: 'dir' });
  if (!dir) {
    throw new Error('找不到 searxng-ext 目录（无法安装免费扩展引擎）');
  }
  return dir;
}

function isRetiredCommercialEngine(engine) {
  if (!engine || typeof engine !== 'object') return false;
  const name = String(engine.name ?? '').trim().toLowerCase();
  const impl = String(engine.engine ?? '').trim().toLowerCase();
  return RETIRED_COMMERCIAL_ENGINE_NAMES.has(name) || RETIRED_COMMERCIAL_ENGINE_NAMES.has(impl);
}

function isRetiredQuotaPlugin(key) {
  return /(?:^|[./_-])quota(?:[./_-]|$)|QuotaPlugin/i.test(String(key));
}

function copyObjectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function appendExaapiRemoval(removeValue) {
  const remove = Array.isArray(removeValue) ? [...removeValue] : [];
  if (!remove.some((name) => String(name).trim().toLowerCase() === 'exaapi')) {
    remove.push('exaapi');
  }
  return remove;
}

function forceExaapiRemoval(useDefaultSettings) {
  if (useDefaultSettings === false) return false;
  const settings = copyObjectOrEmpty(useDefaultSettings);
  const engines = copyObjectOrEmpty(settings.engines);
  engines.remove = appendExaapiRemoval(engines.remove);
  settings.engines = engines;
  return settings;
}

function sanitizePlugins(plugins) {
  if (Array.isArray(plugins)) {
    return plugins.filter((item) => {
      if (typeof item === 'string') return !isRetiredQuotaPlugin(item);
      if (item && typeof item === 'object') {
        return !Object.keys(item).some(isRetiredQuotaPlugin);
      }
      return true;
    });
  }
  if (plugins && typeof plugins === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(plugins)) {
      if (!isRetiredQuotaPlugin(key)) out[key] = value;
    }
    return out;
  }
  return plugins;
}

/** 清除模板中的 `${VAR}` 占位符（searxng 不支持环境变量插值，也不再注入商业密钥） */
function clearEnvPlaceholders(value) {
  if (typeof value === 'string') {
    return value.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '');
  }
  if (Array.isArray(value)) {
    return value.map((item) => clearEnvPlaceholders(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = clearEnvPlaceholders(item);
    }
    return out;
  }
  return value;
}

/**
 * 移除旧版安装器复制进 searxng 源码树的商业扩展文件。
 * 只处理明确的旧版托管文件名，保留用户自行添加的其它定制文件。
 */
export async function removeLegacyCommercialFiles(sourceDir, logger = makeLogger()) {
  const removed = [];
  const targets = [
    ...RETIRED_COMMERCIAL_ENGINE_FILES.map((name) => path.join(sourceDir, 'searx', 'engines', name)),
    ...RETIRED_COMMERCIAL_PLUGIN_FILES.map((name) => path.join(sourceDir, 'searx', 'plugins', name)),
  ];
  for (const file of targets) {
    if (!(await exists(file))) continue;
    await fs.rm(file, { force: true });
    removed.push(file);
  }
  if (removed.length > 0) {
    logger(`已移除旧版托管的商业扩展文件: ${removed.map((file) => path.basename(file)).join(', ')}`);
  }
  return removed;
}

function validExistingSecret(secret) {
  if (typeof secret !== 'string' || !secret.trim() || secret.includes('${')) return null;
  return secret.trim();
}

async function readExistingSecret(settingsPath) {
  if (!(await exists(settingsPath))) return null;
  try {
    const doc = parseYaml(await fs.readFile(settingsPath, 'utf8'));
    return validExistingSecret(doc?.server?.secret_key);
  } catch {
    /* 损坏的旧配置忽略，重新生成 */
  }
  return null;
}

function parseSettingsTemplate(templateText) {
  let template;
  try {
    template = parseYaml(templateText) || {};
  } catch (error) {
    throw new Error(`settings 模板不是合法 YAML：${error.message}`);
  }
  if (typeof template !== 'object' || Array.isArray(template)) {
    throw new Error('settings 模板内容格式异常');
  }
  return template;
}

function settingsObjectSpread(value) {
  return value && typeof value === 'object' ? { ...value } : {};
}

function applyServerSettings(doc, { port, bindAddress, secretKey }) {
  doc.server = {
    ...settingsObjectSpread(doc.server),
    port,
    bind_address: bindAddress,
    secret_key: secretKey,
    limiter: false,
    public_instance: false,
    image_proxy: false,
    method: 'POST',
  };
}

function applySearchSettings(doc) {
  doc.search = {
    ...settingsObjectSpread(doc.search),
    formats: ['html', 'json'],
  };
}

function sanitizeSettingsDocument(doc) {
  if (Array.isArray(doc.engines)) {
    doc.engines = doc.engines.filter((engine) => !isRetiredCommercialEngine(engine));
  }
  if ('plugins' in doc) {
    doc.plugins = sanitizePlugins(doc.plugins);
  }
}

/**
 * 生成 settings.yml：
 *   - 基础项（use_default_settings / server / limiter / formats / valkey）由安装器控制；
 *   - engines / plugins / outgoing / ui 等从项目模板合并；
 *   - 始终移除上游 exaapi 与历史商业引擎/配额插件，且不从环境变量注入密钥。
 */
export async function buildSettings({ root, templateText, port, bindAddress, secretKey, logger }) {
  const template = parseSettingsTemplate(templateText);
  const doc = deepMerge(
    {
      use_default_settings: true,
      general: { debug: false, instance_name: 'agent-search-gateway' },
      search: { safe_search: 1, autocomplete: '', default_lang: 'zh-HK' },
      outgoing: { request_timeout: 5.0 },
      ui: { default_theme: 'simple' },
    },
    template,
  );

  applyServerSettings(doc, { port, bindAddress, secretKey });
  applySearchSettings(doc);
  doc.valkey = { url: false };
  doc.use_default_settings = forceExaapiRemoval(doc.use_default_settings);
  sanitizeSettingsDocument(doc);

  return stringifyYaml(clearEnvPlaceholders(doc), { lineWidth: 0 });
}

async function writeSettings({
  root,
  settingsPath,
  templateText,
  port,
  bindAddress,
  options,
  logger,
  mode = 0o600,
}) {
  const existing = await readExistingSecret(settingsPath);
  const secretKey =
    (options.secretKey && String(options.secretKey).trim()) ||
    existing ||
    randomBytes(32).toString('hex');

  const text = await buildSettings({
    root,
    templateText,
    port,
    bindAddress,
    secretKey,
    logger,
  });
  await writeAtomic(settingsPath, text, mode);
  logger(`已生成配置: ${settingsPath}`);
  return text;
}

// ---------------------------------------------------------------------------
// Python 检测 / Windows 安装
// ---------------------------------------------------------------------------

function pythonVersionOk(version) {
  const [major, minor] = String(version)
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  return major > MIN_PYTHON[0] || (major === MIN_PYTHON[0] && minor >= MIN_PYTHON[1]);
}

function windowsPythonCandidates() {
  const candidates = [];
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  for (const version of ['313', '312', '311']) {
    candidates.push(
      path.join(localAppData, 'Programs', 'Python', `Python${version}`, 'python.exe'),
      path.join(programFiles, `Python${version}`, 'python.exe'),
    );
  }
  return candidates;
}

async function probePython(command, args, version) {
  const versionArgs = ['-c', 'import sys; print("%d.%d.%d" % sys.version_info[:3])'];
  const result = await run(command, [...args, ...versionArgs], { timeout: 20000 });
  if (result.error || result.code !== 0) return null;
  const detected = (result.stdout || '').trim().split(/\s+/).pop() || '';
  const parsed = detected.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!parsed) return null;
  const normalized = `${parsed[1]}.${parsed[2]}.${parsed[3]}`;
  if (!pythonVersionOk(normalized)) {
    return { command, args, version: normalized, ok: false };
  }
  void version;
  return { command, args, version: normalized, ok: true };
}

function unixPythonCandidates() {
  return ['python3.13', 'python3.12', 'python3.11', 'python3', 'python'].map((name) => ({
    command: name,
    args: [],
  }));
}

function windowsPythonCommands() {
  const candidates = ['3.12', '3.11', '3'].map((version) => ({
    command: 'py',
    args: [`-${version}`],
  }));
  candidates.push({ command: 'python', args: [] });
  candidates.push({ command: 'python3', args: [] });
  for (const candidate of windowsPythonCandidates()) {
    if (existsSync(candidate)) candidates.push({ command: candidate, args: [] });
  }
  return candidates;
}

function buildPythonCandidates({ explicit, isWin }) {
  if (explicit) return [{ command: explicit, args: [] }];
  const candidates = [];
  if (process.env.PYTHON) candidates.push({ command: process.env.PYTHON, args: [] });
  candidates.push(...(isWin ? windowsPythonCommands() : unixPythonCandidates()));
  return candidates;
}

function formatPythonProbe(probed) {
  const suffix = probed.args.length ? ` ${probed.args.join(' ')}` : '';
  return `使用 Python ${probed.version}（${probed.command}${suffix}）`;
}

async function selectPythonCandidate(candidates, logger) {
  let tooOld = null;
  for (const candidate of candidates) {
    const probed = await probePython(candidate.command, candidate.args, null);
    if (!probed) continue;
    if (probed.ok) {
      logger(formatPythonProbe(probed));
      return { selected: probed, tooOld };
    }
    if (!tooOld) tooOld = probed;
  }
  return { selected: null, tooOld };
}

function throwMissingPythonError(isWin, tooOld) {
  const link = 'https://www.python.org/downloads/';
  if (isWin) {
    throw new Error(
      `未找到 Python ${MIN_PYTHON.join('.')}+。请安装 Python ${WINDOWS_PYTHON_VERSION}（勾选 "Add python.exe to PATH"）：${link}\n` +
        '或在安装器中允许自动安装（去掉 --no-python-install）。',
    );
  }
  throw new Error(
    `未找到 Python ${MIN_PYTHON.join('.')}+${tooOld ? `（检测到 ${tooOld.version}）` : ''}。` +
      `请先安装 Python ${MIN_PYTHON.join('.')}+：${link}`,
  );
}

async function handleMissingPython({
  platform,
  isWin,
  options,
  logger,
  allowWindowsInstall,
  tooOld,
}) {
  if (isWin && allowWindowsInstall) {
    await installWindowsPython({ root: options.root, logger });
    return detectPython({
      platform,
      options: { ...options, pythonPath: '' },
      logger,
      allowWindowsInstall: false,
    });
  }
  throwMissingPythonError(isWin, tooOld);
}

async function detectPython({ platform, options, logger, allowWindowsInstall }) {
  const isWin = platform.startsWith('win32');
  const explicit = options.pythonPath && String(options.pythonPath).trim();
  const candidates = buildPythonCandidates({ explicit, isWin });

  const { selected, tooOld } = await selectPythonCandidate(candidates, logger);
  if (selected) return selected;
  if (explicit) {
    throw new Error(
      `指定的 Python 不可用或版本过低：${explicit}（需要 Python ${MIN_PYTHON.join('.')}+）`,
    );
  }
  return handleMissingPython({ platform, isWin, options, logger, allowWindowsInstall, tooOld });
}

async function installWindowsPython({ root, logger }) {
  const url = process.env.SEARXNG_PYTHON_INSTALLER_URL || WINDOWS_PYTHON_URL;
  if (!url.startsWith('https://')) {
    throw new Error(`Python 安装包地址必须是 https：${url}`);
  }
  const depsDir = path.join(root, DEPS_REL);
  const cacheDir = path.join(depsDir, 'cache');
  const installer = path.join(cacheDir, path.basename(new URL(url).pathname));

  if (!(await exists(installer))) {
    logger(`未找到 Python，正在下载官方安装包：${url}`);
    await download(url, installer, { logger });
  }

  logger(`正在静默安装 Python ${WINDOWS_PYTHON_VERSION}（当前用户）...`);
  const args = [
    '/quiet',
    'InstallAllUsers=0',
    'PrependPath=1',
    'Include_pip=1',
    'Include_test=0',
    'Include_launcher=1',
    'InstallLauncherAllUsers=0',
  ];
  const result = await run(installer, args, { stdio: 'inherit', timeout: 900000 });
  if (result.error || result.code !== 0) {
    throw new Error(
      `Python 自动安装失败（退出码 ${result.code ?? '未知'}）。请手动安装 Python ${WINDOWS_PYTHON_VERSION}：` +
        'https://www.python.org/downloads/windows/',
    );
  }
  logger('Python 安装完成，重新检测 ...');
}

// ---------------------------------------------------------------------------
// native 模式
// ---------------------------------------------------------------------------

async function ensureArchive({ root, pins, depsDir, logger }) {
  const { archive, sha256, commit } = pins.searxng;
  if (!archive || !sha256 || !commit) {
    throw new Error('runtime/pins.json 缺少 searxng.archive / sha256 / commit');
  }
  const cacheDir = path.join(depsDir, 'cache');
  await fs.mkdir(cacheDir, { recursive: true });
  const fileName = path.basename(new URL(archive).pathname) || `searxng-${commit}.zip`;
  const archivePath = path.join(cacheDir, fileName);

  if (await exists(archivePath)) {
    const cached = await sha256File(archivePath);
    if (cached.toLowerCase() === String(sha256).toLowerCase()) {
      logger(`使用已缓存的 searxng 源码包（${fileName}）`);
      return archivePath;
    }
    logger('缓存源码包校验失败，重新下载 ...');
    await fs.rm(archivePath, { force: true });
  }

  logger(`下载 searxng ${String(commit).slice(0, 12)} 源码 ...`);
  await download(archive, archivePath, { logger });
  await verifySha256(archivePath, sha256, fileName);
  return archivePath;
}

async function ensureSource({ root, platform, pins, depsDir, archivePath, logger }) {
  const srcDir = path.join(depsDir, 'src');
  const markerFile = path.join(depsDir, 'source.json');
  const commit = pins.searxng.commit;

  if (await exists(markerFile)) {
    try {
      const marker = await readJson(markerFile);
      if (marker.commit === commit && (await exists(path.join(srcDir, 'searx', 'webapp.py')))) {
        logger(`searxng 源码已是 pinned 版本（${String(commit).slice(0, 12)}），跳过解压`);
        return srcDir;
      }
    } catch {
      /* 继续重新解压 */
    }
  }

  logger('解压 searxng 源码 ...');
  const tempDir = path.join(depsDir, `src.tmp-${process.pid}-${Date.now()}`);
  await fs.rm(tempDir, { recursive: true, force: true });
  try {
    const result = await unpackZip(archivePath, tempDir, {
      stripComponents: 1,
      skipInvalid: platform.startsWith('win32'),
      logger,
    });
    if (!(await exists(path.join(tempDir, 'searx', 'webapp.py')))) {
      throw new Error('解压后未找到 searx/webapp.py，源码包结构异常');
    }
    await fs.rm(srcDir, { recursive: true, force: true });
    await fs.rename(tempDir, srcDir);
    await writeJson(markerFile, {
      commit,
      sha256: pins.searxng.sha256,
      extracted_at: new Date().toISOString(),
      extracted: result.extracted,
      skipped: result.skipped.length,
    });
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`解压 searxng 源码失败：${error.message}`);
  }
  return srcDir;
}

async function probeExistingVenv(venvPython) {
  const probe = await run(venvPython, ['-c', 'import sys; print(sys.version)'], { timeout: 20000 });
  return probe.code === 0;
}

async function hasUsableVenv(venvPython, logger) {
  if (!(await exists(venvPython))) return false;
  if (await probeExistingVenv(venvPython)) return true;
  logger('现有 venv 不可用，重新创建 ...');
  return false;
}

function assertVenvCreated(python, result, detail) {
  if (!result.error && result.code === 0) return;
  throw new Error(
    `创建 venv 失败（Python ${python.version}）：${detail || result.error?.message || `退出码 ${result.code}`}\n` +
      'Linux 请安装 python3-venv（Debian/Ubuntu: sudo apt install python3-venv）。',
  );
}

async function ensureVenv({ platform, python, venvDir, logger }) {
  const venvPython = venvPythonPath(venvDir, platform);
  if (await hasUsableVenv(venvPython, logger)) return venvPython;

  await fs.rm(venvDir, { recursive: true, force: true });
  logger(`创建 Python 虚拟环境：${venvDir}`);
  const result = await run(python.command, [...python.args, '-m', 'venv', venvDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 300000,
  });
  const detail = `${result.stdout || ''}${result.stderr || ''}`.trim();
  assertVenvCreated(python, result, detail);
  if (!(await exists(venvPython))) {
    throw new Error(`venv 创建后未找到 ${venvPython}`);
  }
  return venvPython;
}

async function ensureRequirementFiles(files) {
  for (const file of files) {
    if (!(await exists(file))) {
      throw new Error(`searxng 源码缺少依赖清单：${file}`);
    }
  }
}

async function hasCurrentRequirementsStamp(stampFile, stamp) {
  if (!(await exists(stampFile))) return false;
  return (await fs.readFile(stampFile, 'utf8')) === stamp;
}

async function ensureRequirements({ venvPython, srcDir, venvDir, commit, logger }) {
  const requirements = path.join(srcDir, 'requirements.txt');
  const serverRequirements = path.join(srcDir, 'requirements-server.txt');
  await ensureRequirementFiles([requirements, serverRequirements]);

  const stamp =
    sha256Text(
      [
        commit,
        await sha256File(requirements),
        await sha256File(serverRequirements),
      ].join('\n'),
    ) + '\n';
  const stampFile = path.join(venvDir, '.searxng-requirements');
  if (await hasCurrentRequirementsStamp(stampFile, stamp)) {
    logger('Python 依赖已安装（与 pinned 版本一致），跳过 pip install');
    return;
  }

  logger('安装 Python 依赖（首次约需数分钟）...');
  const result = await run(
    venvPython,
    [
      '-m',
      'pip',
      'install',
      '--disable-pip-version-check',
      '-r',
      requirements,
      '-r',
      serverRequirements,
    ],
    { cwd: srcDir, stdio: 'inherit', timeout: 1800000 },
  );
  if (result.error || result.code !== 0) {
    throw new Error(
      `Python 依赖安装失败（退出码 ${result.code ?? '未知'}）。\n` +
        '若在代理环境，请设置 HTTPS_PROXY；也可设置 PIP_INDEX_URL 使用国内镜像后重试。',
    );
  }
  await writeAtomic(stampFile, stamp);
}

function isCopyableEngineFile(name) {
  if (!name.endsWith('.py') || name.startsWith('__')) return false;
  return !RETIRED_COMMERCIAL_ENGINE_FILES.includes(name);
}

async function copyFreeExtensionEngines(extDir, sourceDir, logger) {
  // 免费扩展引擎（仅复制 searxng-ext 中的免费引擎，跳过旧版商业适配器）
  const engineDest = path.join(sourceDir, 'searx', 'engines');
  const enginesSrc = path.join(extDir, 'searx', 'engines');
  const copiedEngines = [];
  for (const name of await fs.readdir(enginesSrc)) {
    if (!isCopyableEngineFile(name)) continue;
    await fs.copyFile(path.join(enginesSrc, name), path.join(engineDest, name));
    copiedEngines.push(name);
  }
  await removeLegacyCommercialFiles(sourceDir, logger);
  logger(`已复制免费扩展引擎: ${copiedEngines.join(', ') || '无'}`);
  return copiedEngines;
}

async function applyPlatformSourcePatches(platform, sourceDir, logger) {
  // Windows：pwd 补丁
  if (platform.startsWith('win32')) {
    await patchValkeyDbFile(path.join(sourceDir, 'searx', 'valkeydb.py'), logger);
  }
}

function buildNativeLaunch({ venvPython, sourceDir, port, settingsPath }) {
  const url = `http://127.0.0.1:${port}`;
  const launch = {
    command: [venvPython, '-m', 'granian', 'searx.webapp:app'],
    cwd: sourceDir,
    env: {
      GRANIAN_INTERFACE: 'wsgi',
      GRANIAN_HOST: '127.0.0.1',
      GRANIAN_PORT: String(port),
      GRANIAN_WEBSOCKETS: 'false',
      GRANIAN_PROCESS_NAME: 'searxng',
      GRANIAN_BLOCKING_THREADS: '4',
      SEARXNG_SETTINGS_PATH: settingsPath,
      PYTHONUNBUFFERED: '1',
    },
    health: `${url}${HEALTH_PATH}`,
  };
  return { url, launch };
}

async function installNative({ root, platform, pins, options, depsDir, logger }) {
  const port = options.port || 8888;
  const venvDir = path.join(depsDir, 'venv');
  const settingsPath = path.join(depsDir, 'settings.yml');

  const python = await detectPython({
    platform,
    options: { ...options, root },
    logger,
    allowWindowsInstall: platform.startsWith('win32') && !options.noPythonInstall,
  });

  const template = await loadTemplate(root);
  const extDir = await resolveExtDir(root);
  const archivePath = await ensureArchive({ root, pins, depsDir, logger });
  const sourceDir = await ensureSource({ root, platform, pins, depsDir, archivePath, logger });

  await copyFreeExtensionEngines(extDir, sourceDir, logger);
  await applyPlatformSourcePatches(platform, sourceDir, logger);

  // 配置
  await writeSettings({
    root,
    settingsPath,
    templateText: template.text,
    port,
    bindAddress: '127.0.0.1',
    options,
    logger,
  });

  // venv + 依赖
  const venvPython = await ensureVenv({ platform, python, venvDir, logger });
  await ensureRequirements({
    venvPython,
    srcDir: sourceDir,
    venvDir,
    commit: pins.searxng.commit,
    logger,
  });

  // 不写入/删除 ~/.config/agent-search 下的用户历史台账与自定义配置。
  const { url, launch } = buildNativeLaunch({ venvPython, sourceDir, port, settingsPath });

  const version = pins.searxng.commit;
  await writeJson(path.join(depsDir, 'install.json'), {
    mode: 'native',
    version,
    commit: version,
    port,
    url,
    python: python.version,
    python_command: python.command,
    installed_at: new Date().toISOString(),
    platform,
  });

  logger(`searxng（原生）已安装: ${url}（版本 ${String(version).slice(0, 12)}）`);
  return { mode: 'native', url, version, launch };
}

// ---------------------------------------------------------------------------
// 对外接口
// ---------------------------------------------------------------------------

/**
 * 安装 searxng。
 *
 * @param {{ root: string, platform: string, pins: object, options?: object, logger?: Function }} params
 * @returns {Promise<{ mode: 'native'|'external', url: string, version: string, launch: object|null }>}
 */
const SEARXNG_PINS_ERROR = 'runtime/pins.json 缺少 searxng.commit / archive / sha256';

function getSearxngPins(pins) {
  if (!pins) return null;
  return pins.searxng;
}

function assertSearxngPins(pins) {
  const searxng = getSearxngPins(pins);
  if (!searxng) throw new Error(SEARXNG_PINS_ERROR);
  if (!searxng.commit) throw new Error(SEARXNG_PINS_ERROR);
  if (!searxng.archive) throw new Error(SEARXNG_PINS_ERROR);
  if (!searxng.sha256) throw new Error(SEARXNG_PINS_ERROR);
}

function assertSearxngInstallParams({ root, platform, pins }) {
  if (!root) throw new Error('installSearxng 缺少 root 参数');
  if (!platform) throw new Error('installSearxng 缺少 platform 参数');
  assertSearxngPins(pins);
}

function isValidSearxngPort(port) {
  if (!Number.isInteger(port)) return false;
  if (port < 1) return false;
  if (port > 65535) return false;
  return true;
}

function parseSearxngPort(options) {
  const port = Number(options.port || 8888);
  if (!isValidSearxngPort(port)) {
    throw new Error(`searxng 端口不合法：${options.port}`);
  }
  return port;
}

function externalSearxngResult(options, log) {
  if (!options.url) {
    throw new Error('external 模式需要提供 searxng URL（options.url）');
  }
  const trimmed = String(options.url).trim();
  if (!trimmed) {
    throw new Error('external 模式需要提供 searxng URL（options.url）');
  }
  const url = trimmed.replace(/\/+$/, '');
  log(`使用已有 searxng: ${url}`);
  return { mode: 'external', url, version: 'external', launch: null };
}

function assertNativeSearxngMode(mode) {
  if (mode === 'auto') return;
  if (mode === 'native') return;
  throw new Error(
    `未知的 searxng 安装模式：${mode}（0.3.4 起不再支持 Docker 部署，可选 auto | native | external）`,
  );
}

/**
 * 安装 searxng。
 *
 * @param {{ root: string, platform: string, pins: object, options?: object, logger?: Function }} params
 * @returns {Promise<{ mode: 'native'|'external', url: string, version: string, launch: object|null }>}
 */
export async function installSearxng({ root, platform, pins, options = {}, logger } = {}) {
  const log = makeLogger(logger);
  assertSearxngInstallParams({ root, platform, pins });

  const mode = options.mode || 'auto';
  parseSearxngPort(options);
  const depsDir = path.join(root, DEPS_REL);

  if (mode === 'external') {
    return externalSearxngResult(options, log);
  }
  assertNativeSearxngMode(mode);

  await fs.mkdir(depsDir, { recursive: true });

  if (mode === 'auto') {
    log('auto 模式选择：native');
  }
  return installNative({ root, platform, pins, options, depsDir, logger: log });
}

/** 卸载：删除 data/deps/searxng。 */
export async function uninstallSearxng({ root, platform, options = {}, logger } = {}) {
  const log = makeLogger(logger);
  if (!root) throw new Error('uninstallSearxng 缺少 root 参数');
  const depsDir = path.join(root, DEPS_REL);

  if (await exists(depsDir)) {
    await fs.rm(depsDir, { recursive: true, force: true });
    log(`已删除 ${depsDir}`);
  } else {
    log(`未安装（${depsDir} 不存在）`);
  }
  void platform;
  void options;
  return { removed: true };
}

/**
 * 查询安装状态：模式、版本、URL 与 /healthz 健康状态。
 */
function fallbackChain(...values) {
  for (let i = 0; i < values.length - 1; i += 1) {
    if (values[i]) return values[i];
  }
  return values[values.length - 1];
}

function pinnedSearxngVersion(pins) {
  const searxng = getSearxngPins(pins);
  if (!searxng) return null;
  if (searxng.commit) return searxng.commit;
  return null;
}

function missingSearxngStatus(depsDir) {
  return {
    installed: false,
    mode: null,
    version: null,
    url: null,
    healthy: false,
    health: { ok: false, error: '未安装' },
    dir: depsDir,
  };
}

async function readSearxngMarker(markerFile) {
  try {
    return await readJson(markerFile);
  } catch (error) {
    throw new Error(`安装记录损坏（${markerFile}）：${error.message}`);
  }
}

function searxngMarkerUrl(marker) {
  if (marker.url) return marker.url;
  if (!marker.port) return null;
  return `http://127.0.0.1:${marker.port}`;
}

async function cancelResponseBody(res) {
  await res.body?.cancel().catch(() => {});
}

function searxngHealthError(error) {
  return error?.message || String(error);
}

async function probeSearxngHealth(url) {
  const timeout = startTimeout(3000);
  try {
    const res = await fetch(`${url}${HEALTH_PATH}`, { signal: timeout.signal });
    const ok = res.ok;
    const status = res.status;
    await cancelResponseBody(res);
    if (ok) return { ok: true, status };
    return { ok: false, status, error: `HTTP ${status}` };
  } catch (error) {
    return { ok: false, error: searxngHealthError(error) };
  } finally {
    timeout.dispose();
  }
}

async function resolveSearxngHealth(url) {
  if (!url) return { ok: false, error: '缺少 URL' };
  return probeSearxngHealth(url);
}

function logSearxngHealthFailure(health, log) {
  if (health.ok) return;
  log(`searxng 健康检查失败：${health.error || `HTTP ${health.status}`}`);
}

function installedSearxngStatus({ marker, url, health, depsDir, platform, version }) {
  return {
    installed: true,
    mode: fallbackChain(marker.mode, null),
    version: fallbackChain(marker.version, version),
    url,
    port: fallbackChain(marker.port, null),
    healthy: Boolean(health.ok),
    health,
    dir: depsDir,
    platform: fallbackChain(marker.platform, platform, null),
    python: fallbackChain(marker.python, null),
    installed_at: fallbackChain(marker.installed_at, null),
  };
}

/**
 * 查询安装状态：模式、版本、URL 与 /healthz 健康状态。
 */
export async function searxngStatus({ root, platform, pins, logger } = {}) {
  const log = makeLogger(logger);
  const depsDir = path.join(root, DEPS_REL);
  const markerFile = path.join(depsDir, 'install.json');
  const version = pinnedSearxngVersion(pins);

  if (!(await exists(markerFile))) {
    return missingSearxngStatus(depsDir);
  }

  const marker = await readSearxngMarker(markerFile);
  const url = searxngMarkerUrl(marker);
  const health = await resolveSearxngHealth(url);
  logSearxngHealthFailure(health, log);

  return installedSearxngStatus({ marker, url, health, depsDir, platform, version });
}

export { patchValkeyDb } from './windows-patch.mjs';
