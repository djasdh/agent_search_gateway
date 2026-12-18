/** 生成/更新 gateway.yaml 与 secrets.yaml。 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';

/**
 * 0.4.0 删除的旧平台配置段（gateway.yaml 顶层 + secrets.yaml 顶层）。
 * 清单里的 target 只用于错误提示。
 */
const LEGACY_PLATFORM_SECTIONS = [
  { file: 'gateway.yaml', path: ['bilibili'], target: 'extensions.bilibili.config' },
  { file: 'gateway.yaml', path: ['weibo'], target: 'extensions.weibo.config' },
  { file: 'gateway.yaml', path: ['search', 'weibo'], target: 'extensions.weibo.config.search' },
  { file: 'secrets.yaml', path: ['bilibili'], target: 'extensions.bilibili' },
];

/** 运行时已移除的旧搜索路由配置；任何旧形态（空列表/空对象/空值）都拒绝。 */
const LEGACY_SEARCH_CONFIG_PATHS = [
  ['search', 'engines'],
  ['search', 'resident_quota_floor'],
  ['search', 'quota_tight_threshold'],
];

/** 已移除的固定单例 SearXNG 配置入口与协议专有角色；含空值/空对象/新旧混用均拒绝。 */
const LEGACY_SEARXNG_CONFIG = [
  {
    path: ['searxng'],
    message:
      '检测到旧版顶层 searxng 配置：当前版本已移除固定单例 searxng 入口，请改用 search.sources.<id> 显式配置 SearXNG 实例。',
  },
  {
    path: ['search', 'routing', 'searxng_role'],
    message:
      '检测到旧版搜索路由字段 search.routing.searxng_role：当前版本已移除协议专有角色，请改用 search.routing.categories 按源 ID 配置角色。',
  },
];

const RETIRED_STORAGE_PATHS = [
  ['search', 'quota_enabled'],
  ['search', 'quota_ledger_path'],
  ['search', 'cache_ttl_ms'],
  ['search', 'cache_max_entries'],
  ['corpus'],
];

/** 运行期已拒绝的 gateway.yaml 旧密钥字段（与 src/settings/load.ts 保持一致）；只报路径，不回显值。 */
const LEGACY_SECRET_PATHS = [
  { path: ['gateway', 'token'], hint: 'secrets.yaml 的 gateway.token' },
  { path: ['embedding', 'api_key'], hint: 'secrets.yaml 的 embedding.api_key' },
  {
    path: ['search', 'reverse_image', 'saucenao', 'api_key'],
    hint: 'secrets.yaml 的 search.reverse_image.saucenao.api_key',
  },
  { path: ['search', 'deepseek', 'api_key'], hint: 'secrets.yaml 的 search.deepseek.api_key' },
  { path: ['bilibili', 'http', 'token'], hint: 'secrets.yaml 的 extensions.bilibili.token' },
  { path: ['browser', 'proxy_password'], hint: 'secrets.yaml 的 browser.proxy_password' },
];

function hasPathOwn(value, path) {
  let current = value;
  for (const key of path) {
    if (
      !current ||
      typeof current !== 'object' ||
      !Object.prototype.hasOwnProperty.call(current, key)
    ) {
      return false;
    }
    current = current[key];
  }
  return true;
}

async function readYamlIfPresent(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!text.trim()) return undefined;

  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new Error(`${file} 解析失败，无法检查旧版配置：${doc.errors[0].message}`);
  }
  return doc.toJS() ?? undefined;
}

function collectLegacySearxngHits(gatewayConfig) {
  return LEGACY_SEARXNG_CONFIG
    .filter((entry) => hasPathOwn(gatewayConfig, entry.path))
    .map((entry) => entry.message);
}

function collectLegacySecretHits(gatewayConfig) {
  return LEGACY_SECRET_PATHS
    .filter(({ path: segments }) => hasPathOwn(gatewayConfig, segments))
    .map(({ path: segments, hint }) => `gateway.yaml 的 ${segments.join('.')}（请改用 ${hint}）`);
}

function collectGatewayHits(gatewayConfig) {
  const searchHits = [];
  const secretHits = [];
  const searxngHits = [];
  if (gatewayConfig === undefined) return { searchHits, secretHits, searxngHits };
  for (const segments of LEGACY_SEARCH_CONFIG_PATHS) {
    if (hasPathOwn(gatewayConfig, segments)) {
      searchHits.push(`gateway.yaml 的 ${segments.join('.')}`);
    }
  }
  return {
    searchHits,
    secretHits: collectLegacySecretHits(gatewayConfig),
    searxngHits: collectLegacySearxngHits(gatewayConfig),
  };
}

async function collectLegacyHits(installRoot) {
  const cache = new Map();
  const load = async (file) => {
    if (!cache.has(file)) {
      cache.set(file, await readYamlIfPresent(path.join(installRoot, file)));
    }
    return cache.get(file);
  };

  const platformHits = [];
  for (const { file, path: segments, target } of LEGACY_PLATFORM_SECTIONS) {
    const value = await load(file);
    if (value !== undefined && hasPathOwn(value, segments)) {
      platformHits.push(`${file} 的 ${segments.join('.')}（请改用 ${target}）`);
    }
  }

  const gatewayConfig = await load('gateway.yaml');
  return { gatewayConfig, platformHits, ...collectGatewayHits(gatewayConfig) };
}

function buildLegacyErrors({ gatewayConfig, platformHits, searchHits, secretHits, searxngHits }) {
  const errors = [];
  const storageHits = RETIRED_STORAGE_PATHS.filter((segments) => hasPathOwn(gatewayConfig, segments));
  if (storageHits.length > 0) {
    errors.push(`请移除 gateway.yaml 中已停用的配置：${storageHits.map((segments) => segments.join('.')).join('、')}。`);
  }
  if (platformHits.length > 0) {
    errors.push(
      `检测到旧版平台配置段：${platformHits.join('；')}。当前版本已移除这些顶层段，请改用 extensions.* 配置。`,
    );
  }
  if (searchHits.length > 0) {
    errors.push(
      `检测到旧版搜索路由配置：${searchHits.join('；')}（空列表/空对象/空值等旧形态同样会被拒绝）。当前版本已不再接受该配置，请改用 search.routing.categories。`,
    );
  }
  if (secretHits.length > 0) {
    errors.push(
      `检测到旧版密钥字段（含空值）：${secretHits.join('；')}。gateway.yaml 不再接受密钥，请改用 secrets.yaml。`,
    );
  }
  errors.push(...searxngHits);
  return errors;
}

/**
 * 安装/升级切换前的守卫：旧版 gateway.yaml / secrets.yaml（旧平台段、旧搜索路由字段）
 * 在新版本启动时会被拒绝加载，因此安装器在重写配置/切换 current 前先 fail fast。
 *
 * 文件不存在或为空时直接通过；YAML 无法解析时抛出明确错误（不静默放过旧段）。
 */
export async function assertNoLegacyConfig(installRoot) {
  const hits = await collectLegacyHits(installRoot);
  const errors = buildLegacyErrors(hits);
  if (errors.length > 0) throw new Error(errors.join('\n'));
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function copyExample({ installRoot, currentDir, source, target, logger }) {
  const destination = path.join(installRoot, target);
  if (await exists(destination)) return false;
  const sourcePath = path.join(currentDir, source);
  await fs.copyFile(sourcePath, destination);
  logger?.(`已创建 ${target}`);
  return true;
}

async function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, file);
}

export function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

function parseGatewayPort(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return Number.NaN;
}

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** 读取 gateway.yaml 的 gateway.port；文件缺失、键缺失或值非法时回退 fallbackPort。 */
export async function readGatewayPort(installRoot, fallbackPort = 3000) {
  const configPath = path.join(installRoot, 'gateway.yaml');
  let value;
  try {
    const doc = parseDocument(await fs.readFile(configPath, 'utf8'));
    value = doc.getIn(['gateway', 'port']);
  } catch {
    return fallbackPort;
  }

  const port = parseGatewayPort(value);
  return isValidPort(port) ? port : fallbackPort;
}

function applyConfigDefaults(configDoc, defaults, overwrite) {
  for (const [keyPath, value] of defaults) {
    if (overwrite || configDoc.getIn(keyPath) === undefined) {
      configDoc.setIn(keyPath, value);
    }
  }
}

function resolveSecretToken(currentToken) {
  if (typeof currentToken === 'string' && currentToken.trim()) return currentToken.trim();
  return generateToken();
}

const DEFAULT_SEARXNG_TIMEOUT_MS = 5000;

function applySearxngSourceDefault(configDoc, searxngUrl, overwrite) {
  // 仅首次从模板创建配置时显式写入；已有配置（含空 sources / 纯 MCP）重装时绝不注入。
  if (!overwrite) return;
  const base = ['search', 'sources', 'searxng'];
  const existingType = configDoc.getIn([...base, 'type']);
  // 同 ID 若是其他类型，也绝不覆盖。
  if (existingType !== undefined && existingType !== 'searxng') return;
  configDoc.setIn(base, configDoc.createNode({
    type: 'searxng',
    url: searxngUrl,
    timeout_ms: DEFAULT_SEARXNG_TIMEOUT_MS,
  }));
}

export async function prepareConfig({
  installRoot,
  currentDir,
  port = 3000,
  searxngUrl = 'http://127.0.0.1:8888',
  flaresolverrUrl = 'http://127.0.0.1:8192',
  flaresolverrEnabled = true,
  logger,
}) {
  // 直接调用 prepareConfig 时也先挡住不兼容的旧配置，避免重写或生成新配置后被误切换。
  await assertNoLegacyConfig(installRoot);

  const configCreated = await copyExample({
    installRoot,
    currentDir,
    source: 'gateway.yaml.example',
    target: 'gateway.yaml',
    logger,
  });
  await copyExample({
    installRoot,
    currentDir,
    source: 'secrets.yaml.example',
    target: 'secrets.yaml',
    logger,
  });

  const configPath = path.join(installRoot, 'gateway.yaml');
  const secretsPath = path.join(installRoot, 'secrets.yaml');

  const configDoc = parseDocument(await fs.readFile(configPath, 'utf8'));
  // 首次从 example 复制时写入 CLI 默认值；升级/重装只补缺失键，保留用户已有配置。
  const defaults = [
    [['gateway', 'port'], port],
    [['flaresolverr', 'url'], flaresolverrUrl],
    [['flaresolverr', 'enabled'], Boolean(flaresolverrEnabled)],
  ];
  applyConfigDefaults(configDoc, defaults, configCreated);
  // 本地托管实例固定写入 search.sources.searxng；不再写旧顶层固定单例配置。
  applySearxngSourceDefault(configDoc, searxngUrl, configCreated);
  await writeAtomic(configPath, String(configDoc));

  const secretsDoc = parseDocument(await fs.readFile(secretsPath, 'utf8'));
  const currentToken = secretsDoc.getIn(['gateway', 'token']);
  const token = resolveSecretToken(currentToken);
  secretsDoc.setIn(['gateway', 'token'], token);
  await writeAtomic(secretsPath, String(secretsDoc));
  await fs.chmod(secretsPath, 0o600).catch(() => {});

  return { configPath, secretsPath, token };
}

export { exists };
