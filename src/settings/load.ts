import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import YAML from "yaml";
import { settingsSchema } from "./schema.js";
import { applySecretEnv, defaultSecrets, secretsPermissionWarning, secretsSchema, type Secrets } from "./secrets.js";
import { resolveSecretTree, resolveSecretValue } from "./secret-ref.js";
import type { Settings } from "./types.js";

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

/** 旧版把密钥写在 gateway.yaml 的字段路径；出现即拒绝（含空值）。 */
const LEGACY_SECRET_PATHS: Array<{ path: string[]; hint: string }> = [
  { path: ["gateway", "token"], hint: "secrets.yaml 的 gateway.token" },
  { path: ["embedding", "api_key"], hint: "secrets.yaml 的 embedding.api_key" },
  {
    path: ["search", "reverse_image", "saucenao", "api_key"],
    hint: "secrets.yaml 的 search.reverse_image.saucenao.api_key",
  },
  { path: ["search", "deepseek", "api_key"], hint: "secrets.yaml 的 search.deepseek.api_key" },
  {
    path: ["bilibili", "http", "token"],
    hint: "secrets.yaml 的 extensions.bilibili.token",
  },
  { path: ["browser", "proxy_password"], hint: "secrets.yaml 的 browser.proxy_password" },
];

/**
 * 0.4.0 已从 schema 删除的旧平台段；出现即拒绝。
 *
 * 注意只匹配顶层 `bilibili` / `weibo` 与 `search.weibo`，不会误判
 * `extensions.<id>.config` 下的同名键。
 */
const LEGACY_PLATFORM_SECTIONS: Array<{ path: string[]; target: string }> = [
  { path: ["bilibili"], target: "extensions.bilibili.config" },
  { path: ["weibo"], target: "extensions.weibo.config" },
  { path: ["search", "weibo"], target: "extensions.weibo.config.search" },
];

/** 运行时已移除的旧搜索路由字段；出现即拒绝，包括空列表、空对象与空值。 */
const LEGACY_SEARCH_CONFIG_FIELDS = [
  ["search", "engines"],
  ["search", "resident_quota_floor"],
  ["search", "quota_tight_threshold"],
] as const;

/** 旧 SearXNG 固定入口与协议专有角色；任何形态（含空值/空对象）均拒绝。 */
const LEGACY_SEARXNG_CONFIG_FIELDS: Array<{ path: string[]; message: string }> = [
  {
    path: ["searxng"],
    message:
      "检测到旧版顶层 searxng 配置：当前版本已移除该段，请改用 search.sources.<id> 显式配置 SearXNG 实例。",
  },
  {
    path: ["search", "routing", "searxng_role"],
    message:
      "检测到旧版搜索路由字段 search.routing.searxng_role：当前版本已移除协议专有角色，请改用 search.routing.categories 按源 ID 配置角色。",
  },
];

/** secrets.yaml 里 0.4.0 已删除的旧段。 */
function assertNoLegacySecrets(raw: JsonObject, secretsPath: string): void {
  if (!Object.prototype.hasOwnProperty.call(raw, "bilibili")) return;
  throw new Error(
    `${secretsPath} 仍包含旧版 bilibili 段：请改用 secrets.yaml 的 extensions.bilibili.token。`,
  );
}

type JsonObject = Record<string, unknown>;

/** 路径存在性（值为 null / 空对象也算存在，旧段不能被静默忽略）。 */
function hasPath(obj: unknown, path: string[]): boolean {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, key)) {
      return false;
    }
    cur = (cur as JsonObject)[key];
  }
  return true;
}

function rejectLegacySecretPaths(raw: JsonObject): void {
  for (const { path, hint } of LEGACY_SECRET_PATHS) {
    if (!hasPath(raw, path)) continue;
    throw new Error(
      `检测到旧版密钥字段 ${path.join(".")}：gateway.yaml 不再接受密钥，请改用 ${hint}。`,
    );
  }
}

function rejectLegacyPlatformSections(raw: JsonObject): void {
  for (const { path, target } of LEGACY_PLATFORM_SECTIONS) {
    if (!hasPath(raw, path)) continue;
    throw new Error(
      `检测到旧版平台配置段 ${path.join(".")}：当前版本已移除该段，请改用 ${target}。`,
    );
  }
}

function rejectLegacySearchFields(raw: JsonObject): void {
  for (const path of LEGACY_SEARCH_CONFIG_FIELDS) {
    if (!hasPath(raw, [...path])) continue;
    throw new Error(
      `检测到旧版搜索配置字段 ${path.join(".")}（包括空列表、空对象与空值等任何旧形态）；当前版本已不再接受旧版搜索路由配置，请改用 search.routing.categories。`,
    );
  }
}

function rejectLegacySearxngFields(raw: JsonObject): void {
  for (const { path, message } of LEGACY_SEARXNG_CONFIG_FIELDS) {
    if (!hasPath(raw, path)) continue;
    throw new Error(message);
  }
}

/**
 * 拒绝旧版配置：
 * - 旧密钥字段（任何形态，包括空值）→ 直接报错（绝不能静默忽略，否则网关可能变成未鉴权）；
 * - 旧平台配置段 → 直接报错；
 * - 旧搜索路由字段（任何形态，包括空列表/空对象）→ 直接拒绝；
 * - 旧顶层 searxng 与 search.routing.searxng_role（含新旧混用）→ 直接拒绝。
 */
function rejectLegacyFormat(raw: JsonObject): void {
  rejectLegacySecretPaths(raw);
  rejectLegacyPlatformSections(raw);
  rejectLegacySearchFields(raw);
  rejectLegacySearxngFields(raw);
}

function formatIssues(issues: Array<{ path: PropertyKey[]; message: string }>): string {
  return issues.map((i) => `${i.path.map(String).join(".")}: ${i.message}`).join("; ");
}

function readYaml(path: string, required: boolean): unknown {
  if (!existsSync(path)) {
    if (!required) return undefined;
    throw new Error(`配置文件不存在: ${path}。请复制 gateway.yaml.example 为 gateway.yaml 后修改。`);
  }
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    throw new Error(`${path} 解析失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  return raw;
}

function resolveCredentialRecord(
  record: Record<string, string> | undefined,
  env: NodeJS.ProcessEnv,
): void {
  if (!record) return;
  for (const key of Object.keys(record)) {
    record[key] = resolveSecretValue(record[key] ?? "", env);
  }
}

function resolveTransportCredentials(
  transport: { type: string; headers?: Record<string, string>; env?: Record<string, string> },
  env: NodeJS.ProcessEnv,
): void {
  if (transport.type === "http") resolveCredentialRecord(transport.headers, env);
  else resolveCredentialRecord(transport.env, env);
}

/** 归一化：URL 去尾斜杠；MCP 连接凭据支持显式 `env:NAME` 引用。 */
function normalizeSettings(settings: Settings, env: NodeJS.ProcessEnv): Settings {
  for (const source of Object.values(settings.search.sources)) {
    if (source.type === "searxng") {
      source.url = stripTrailingSlashes(source.url);
    } else {
      resolveTransportCredentials(source.transport, env);
    }
  }
  settings.flaresolverr.url = stripTrailingSlashes(settings.flaresolverr.url);
  settings.search.reverse_image.tracemoe_url = stripTrailingSlashes(
    settings.search.reverse_image.tracemoe_url,
  );
  settings.search.reverse_image.saucenao.url = stripTrailingSlashes(
    settings.search.reverse_image.saucenao.url,
  );
  settings.search.reverse_image.baidu.url = stripTrailingSlashes(
    settings.search.reverse_image.baidu.url,
  );
  settings.embedding.base_url = stripTrailingSlashes(settings.embedding.base_url);
  return settings;
}

export function defaultConfigPath(): string {
  return process.env.GATEWAY_CONFIG_FILE || resolve(process.cwd(), "gateway.yaml");
}

export function defaultSecretsPath(configPath: string = defaultConfigPath()): string {
  return process.env.GATEWAY_SECRETS_FILE || resolve(dirname(configPath), "secrets.yaml");
}

export interface LoadSettingsOptions {
  configPath?: string;
  secretsPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface LoadedSettings {
  settings: Settings;
  secrets: Secrets;
  /** 不影响启动、但值得在日志里提示的问题（旧字段、文件权限等）。 */
  warnings: string[];
  configPath: string;
  secretsPath: string;
}

/**
 * 唯一设置入口：读取 gateway.yaml + secrets.yaml，校验后返回 { settings, secrets }。
 *
 * - gateway.yaml 必填；secrets.yaml 缺失时全部密钥为空（不报错）。
 * - 环境变量对密钥的覆盖优先级最高（见 applySecretEnv）。
 * - 只加载一次；进程级单例的初始化参数在启动时确定，不支持热更新。
 */
export function loadSettings(options: LoadSettingsOptions = {}): LoadedSettings {
  const configPath = options.configPath ?? defaultConfigPath();
  const secretsPath = options.secretsPath ?? defaultSecretsPath(configPath);
  return loadSettingsFrom(configPath, secretsPath, options.env ?? process.env);
}

function loadConfigSettings(configPath: string, env: NodeJS.ProcessEnv): Settings {
  const raw = readYaml(configPath, true);
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${configPath} 内容为空或格式非法`);
  }
  rejectLegacyFormat(raw as JsonObject);

  const parsed = settingsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${configPath} 校验失败: ${formatIssues(parsed.error.issues)}`);
  }
  return normalizeSettings(parsed.data, env);
}

function parseSecretsObject(
  secretsPath: string,
  rawSecrets: unknown,
  env: NodeJS.ProcessEnv,
): Secrets {
  if (typeof rawSecrets !== "object" || Array.isArray(rawSecrets)) {
    throw new Error(`${secretsPath} 内容格式非法`);
  }
  assertNoLegacySecrets(rawSecrets as JsonObject, secretsPath);
  const parsedSecrets = secretsSchema.safeParse(rawSecrets);
  if (!parsedSecrets.success) {
    throw new Error(`${secretsPath} 校验失败: ${formatIssues(parsedSecrets.error.issues)}`);
  }
  return resolveSecretTree(parsedSecrets.data, env);
}

function loadSecrets(secretsPath: string, env: NodeJS.ProcessEnv): Secrets {
  const rawSecrets = readYaml(secretsPath, false);
  if (rawSecrets === undefined || rawSecrets === null) {
    // 默认值里没有 env:，仍走一次解析，保持与文件路径一致的行为。
    return resolveSecretTree(defaultSecrets(), env);
  }
  return parseSecretsObject(secretsPath, rawSecrets, env);
}

function collectSecretsWarnings(secretsPath: string): string[] {
  if (!existsSync(secretsPath)) return [];
  const warning = secretsPermissionWarning(secretsPath);
  return warning ? [warning] : [];
}

/** 按显式路径加载，供 CLI 写入前校验临时配置；传入空 env 可隔离外部密钥。 */
export function loadSettingsFrom(
  configPath: string,
  secretsPath: string,
  env: NodeJS.ProcessEnv = process.env,
): LoadedSettings {
  const settings = loadConfigSettings(configPath, env);
  const secrets = loadSecrets(secretsPath, env);
  applySecretEnv(secrets, env);
  const warnings = collectSecretsWarnings(secretsPath);
  return { settings, secrets, warnings, configPath, secretsPath };
}
