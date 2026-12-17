/** 第三方扩展的运行时加载：扫描 `data/extensions`，按 manifest 读取入口模块。
 *
 * 约定（见 docs/extensions.md）：
 * - 只加载 `asg-extension.json`（api_version: 2）；只有 `asg-plugin.json` 的旧安装会报错；
 * - 目录名必须等于 `manifest.id`，否则视为坏包；
 * - `provides: ["fetch"]` 读取命名导出 `fetch`，`provides: ["search"]` 读取 `engine`；
 * - `manifest.objects` 非空时读取命名导出 `resolve`（`provides: []` 也可只声明对象）；
 * - `fetch_channels` 只用于派生 platform，`search_engines` 只补展示名；
 * - manifest 声明 `backends` 时，把后端目录与状态注入插件上下文；
 * - 单个插件加载失败只记录 error + warn，不影响网关启动与其它插件。
 */

import fsSync from "node:fs";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  EngineProvider,
  EngineProviderContext,
  EngineRuntime,
  SourceCapability,
} from "../engines/provider.js";
import type { FetchProvider, FetchProviderContext } from "../fetch/plugins/types.js";
import type { Logger } from "../logger.js";
import { resolveSecretValue } from "../settings/secret-ref.js";
import { deepFreeze, resolvePluginConfig, type PluginConfig } from "./config.js";
import { extensionsDir } from "./install.js";
import { V2_MANIFEST_FILE, parseManifest, type ExtensionManifest } from "./manifest.js";
import {
  createObjectPlugin,
  type ObjectPlugin,
  type ObjectPluginContext,
  type ObjectResolveFunction,
} from "./objects.js";
import { createPluginBackends, type PluginBackends } from "./paths.js";

export { extensionsDir };

/** V1 文件名只用于诊断旧安装，不再参与发现或解析。 */
const LEGACY_MANIFEST_FILE = "asg-plugin.json";
const LEGACY_UPGRADE_MESSAGE = `未找到 ${V2_MANIFEST_FILE}；0.4.0 起不再加载 ${LEGACY_MANIFEST_FILE}，请执行 asg extensions install <repo>`;

export interface LoadedExtensions {
  fetch: FetchProvider[];
  engines: EngineProvider[];
  /** 已加载的对象插件，按 manifest.id（pluginId）索引；每项携带声明与唯一 resolve。 */
  objects: ReadonlyMap<string, ObjectPlugin>;
  errors: Array<{ id: string; error: string }>;
}

/** 测试注入点：默认走原生动态 import。 */
export type ExtensionModuleImporter = (url: string) => Promise<unknown>;

export interface LoadExtensionsOptions {
  logger?: Logger;
  importModule?: ExtensionModuleImporter;
  /** gateway.yaml 的 `extensions` 段：routing 按完整 engineId 索引，config 按 manifest id 索引。
   *  CLI 可能传未经 schema 校验的原始值。 */
  extensionConfig?: Record<string, unknown>;
  /** secrets.yaml 的 `extensions` 段：只按 manifest id 读取（`extensions.<manifest id>.<name>`）。 */
  extensionSecrets?: Record<string, unknown>;
  /** 解析 `env:NAME` 用的环境变量，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_IMPORT: ExtensionModuleImporter = (url) => import(url);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** 记录单个插件的加载错误；warn 只影响日志，不中断整轮扫描。 */
function fail(
  result: LoadedExtensions,
  logger: Logger | undefined,
  id: string,
  error: unknown,
): void {
  const message = messageOf(error);
  result.errors.push({ id, error: message });
  logger?.warn(`扩展 ${id} 加载失败：${message}`);
}

/** 从第一个 fetch channel 的 `platform:channel` 前缀派生 platform。 */
function fetchChannelPlatform(manifest: ExtensionManifest): string | undefined {
  const id = manifest.fetch_channels?.[0]?.id;
  if (!id) return undefined;
  const index = id.indexOf(":");
  return index > 0 ? id.slice(0, index) : undefined;
}

/** 用 manifest 覆盖 fetch provider 的身份元数据，函数实现与可选字段原样保留。 */
function toFetchProvider(
  manifest: ExtensionManifest,
  raw: Record<string, unknown>,
): FetchProvider {
  if (typeof raw.match !== "function" || typeof raw.fetch !== "function") {
    throw new Error("provides 含 fetch，但入口导出的 fetch 缺少 match / fetch 函数");
  }

  // platform 优先级：入口声明 > fetch_channels[0] 的 platform 前缀 > manifest.id。
  const platform =
    (nonEmptyString(raw.platform) ? raw.platform : undefined) ??
    fetchChannelPlatform(manifest) ??
    manifest.id;

  const capabilities = Array.isArray(raw.capabilities)
    ? raw.capabilities.filter((item): item is string => typeof item === "string")
    : [];

  return {
    ...(raw as unknown as FetchProvider),
    id: manifest.id,
    name: manifest.id,
    displayName: manifest.name,
    platform,
    capabilities,
  };
}

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(nonEmptyString)) {
    throw new Error(`engine.${field} 必须是非空字符串组成的数组`);
  }
  return value;
}

/** 扩展私有密钥名与 CLI 写入约束保持一致。 */
const EXTENSION_SECRET_NAME_RE = /^[a-z][a-z0-9_-]*$/;

/**
 * 外部 requiresV2 只能指向自己的资源：
 * - `secret:<name>`：secrets.yaml → extensions.<manifest id>.<name>；
 * - `config:extensions.<manifest id>.config.<path>`：自己的私有配置。
 * 内置 secrets.* / searxng.engines.* 与宿主/其它插件 config 一律拒绝。
 */
function normalizeRequiresV2(manifestId: string, value: unknown): string[] | undefined {
  const list = stringList(value, "requiresV2");
  if (list === undefined) return undefined;
  const ownConfigPrefix = `extensions.${manifestId}.config.`;
  const configRequirementPrefix = `config:${ownConfigPrefix}`;
  for (const requirement of list) {
    if (requirement.startsWith("secret:")) {
      const name = requirement.slice("secret:".length);
      if (!EXTENSION_SECRET_NAME_RE.test(name)) {
        throw new Error(`engine.requiresV2 的密钥依赖不合法：${requirement}（只允许私有 secret:<name>）`);
      }
      continue;
    }
    if (requirement.startsWith("config:")) {
      if (!requirement.startsWith(configRequirementPrefix)) {
        throw new Error(
          `engine.requiresV2 只能指向自己的私有配置：${requirement}（需要 config:${ownConfigPrefix}<path>）`,
        );
      }
      const segments = requirement.slice(configRequirementPrefix.length).split(".");
      if (segments.some((segment) => segment.length === 0)) {
        throw new Error(`engine.requiresV2 的配置路径不合法：${requirement}`);
      }
      continue;
    }
    throw new Error(
      `engine.requiresV2 不支持该依赖：${requirement}（只允许 secret:<name> 或 config:${ownConfigPrefix}<path>）`,
    );
  }
  return list;
}

/** 校验 search 插件的最小契约，并把 V2 元数据归一化为内部字段。 */
function toEngineProvider(manifest: ExtensionManifest, raw: Record<string, unknown>): EngineProvider {
  for (const key of ["id", "group", "name"] as const) {
    if (!nonEmptyString(raw[key])) {
      throw new Error(`provides 含 search，但入口导出的 engine 缺少 ${key}`);
    }
  }
  if (raw.group !== "gateway.reverse_image" && raw.group !== "gateway.search") {
    throw new Error(`provides 含 search，但 engine.group 不合法：${String(raw.group)}`);
  }
  const expectedId = `${raw.group}:${String(raw.name)}`;
  if (raw.id !== expectedId) {
    throw new Error(
      `provides 含 search，但 engine.id 必须等于 group:name（${expectedId}）：${String(raw.id)}`,
    );
  }
  if (!isRecord(raw.runtime) || typeof raw.runtime.search !== "function") {
    throw new Error("provides 含 search，但入口导出的 engine 缺少 runtime.search");
  }
  if (typeof raw.capabilities !== "function") {
    throw new Error("provides 含 search，但入口导出的 engine 缺少 capabilities");
  }

  // manifest 的 search_engines 只补展示名；入口 engine 仍是运行时事实。
  const declaredEngine = manifest.search_engines?.find((item) => item.id === raw.id);
  const requires = normalizeRequiresV2(manifest.id, raw.requiresV2);
  const enabledPath = stringList(raw.enabledPathV2, "enabledPathV2");
  if (enabledPath && (enabledPath.length < 4 || enabledPath[0] !== "extensions" ||
      enabledPath[1] !== manifest.id || enabledPath[2] !== "config")) {
    throw new Error(`engine.enabledPathV2 只能指向 extensions.${manifest.id}.config 下的开关`);
  }
  const runtime = raw.runtime;
  if (runtime.kind !== "search" && runtime.kind !== "reverse_image") {
    throw new Error("engine.runtime.kind 必须是 search 或 reverse_image");
  }

  return {
    id: raw.id as string,
    name: raw.name as string,
    group: raw.group,
    pluginId: manifest.id,
    kind: "gateway",
    displayName:
      (nonEmptyString(raw.displayName) ? raw.displayName : undefined) ??
      declaredEngine?.name ??
      manifest.name,
    capabilities: raw.capabilities.bind(raw) as EngineProvider["capabilities"],
    available: typeof raw.available === "function" ? raw.available.bind(raw) : () => true,
    enabled: typeof raw.enabled === "function" ? raw.enabled.bind(raw) : undefined,
    timeoutMs: typeof raw.timeoutMs === "function" ? raw.timeoutMs.bind(raw) : undefined,
    account: trimmedString(raw.account),
    aliases: stringList(raw.aliases, "aliases"),
    authHint: trimmedString(raw.authHint),
    requires,
    enabledPath,
    runtime: { kind: runtime.kind, search: (runtime.search as EngineRuntime["search"]).bind(runtime) },
  };
}

interface ExtensionRouting {
  category?: string;
  hotCategory?: string;
}

/** 按 key 取 `extensions` 段里的条目；非对象一律忽略（CLI 可能传未校验值）。 */
function extensionEntry(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const entry = value[key];
  return isRecord(entry) ? entry : undefined;
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** 读取路由覆盖；只接受非空字符串，其余字段忽略。 */
function routingOf(entry: Record<string, unknown> | undefined): ExtensionRouting {
  const routing = isRecord(entry?.routing) ? entry.routing : {};
  return {
    category: trimmedString(routing.category),
    hotCategory: trimmedString(routing.hot_category),
  };
}

/** 把扩展密钥解析成插件可见的扁平 map；空值不注入。 */
function pluginSecretsOf(
  entry: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!entry) return out;
  for (const [name, raw] of Object.entries(entry)) {
    if (typeof raw !== "string") continue;
    const value = resolveSecretValue(raw, env);
    if (value.trim().length > 0) out[name] = value;
  }
  return out;
}

/**
 * 用 gateway.yaml / secrets.yaml 的 `extensions` 段包装插件 provider。
 *
 * 外部插件始终收到清洗后的上下文：不暴露宿主 config / secrets 整树，
 * 只注入自身 pluginConfig / pluginSecrets / pluginBackends，并透传 files / logger。
 */
function withExtensionOptions(
  provider: EngineProvider,
  pluginSecrets: Record<string, string>,
  routing: ExtensionRouting,
  pluginConfig: PluginConfig,
  hasConfig: boolean,
  pluginBackends: PluginBackends | undefined,
): EngineProvider {
  const hasRouting = routing.category !== undefined || routing.hotCategory !== undefined;
  const hasSecrets = Object.keys(pluginSecrets).length > 0;
  const hasBackends = pluginBackends !== undefined;
  const requiredSecrets = (provider.requires ?? []).filter((item) =>
    item.startsWith("secret:"),
  );

  const augment = (ctx: EngineProviderContext): EngineProviderContext => ({
    config: {},
    secrets: {},
    ...(ctx.logger ? { logger: ctx.logger } : {}),
    ...(ctx.files ? { files: ctx.files } : {}),
    ...(hasConfig ? { pluginConfig } : {}),
    ...(hasSecrets ? { pluginSecrets } : {}),
    ...(hasBackends ? { pluginBackends } : {}),
  });

  const categoryKey = (name: string): string => name.trim().toLowerCase();
  /** 配置路由只重绑定已声明的能力；同角色多类别时仅在类别名唯一命中时绑定。 */
  const capabilityFor = (
    declared: readonly SourceCapability[],
    category: string,
    role: "normal" | "hot",
  ): SourceCapability | undefined => {
    const sameRole = declared.filter((cap) => {
      if (!cap || typeof cap.category !== "string") return false;
      const capRole = cap.requiresQuery === false ? "hot" : "normal";
      return capRole === role;
    });
    if (sameRole.length === 1) return sameRole[0];
    const exact = sameRole.filter((cap) => categoryKey(cap.category) === categoryKey(category));
    return exact.length === 1 ? exact[0] : undefined;
  };

  type RoutingBinding = { category: string; role: "normal" | "hot"; matched: SourceCapability };
  const routingBindings = (declared: readonly SourceCapability[]): RoutingBinding[] => {
    const bindings: RoutingBinding[] = [];
    for (const [category, role] of [[routing.category, "normal"], [routing.hotCategory, "hot"]] as const) {
      if (!category) continue;
      const matched = capabilityFor(declared, category, role);
      if (matched) bindings.push({ category, role, matched });
    }
    return bindings;
  };
  /** 网关侧覆盖类别必须唯一对应到绑定声明；否则返回 undefined 拒绝调用插件。 */
  const categoriesForPlugin = (
    bindings: readonly RoutingBinding[],
    categories: readonly string[],
  ): string[] | undefined => {
    const mapped: string[] = [];
    for (const category of categories) {
      const key = categoryKey(category);
      const matches = bindings.filter((binding) => categoryKey(binding.category) === key);
      if (matches.length !== 1) return undefined;
      mapped.push(matches[0]!.matched.category);
    }
    return mapped;
  };
  const invalid = (message: string) => ({
    ok: false as const,
    error: { kind: "invalid" as const, message },
    latencyMs: 0,
  });

  const runtime = provider.runtime!;
  return {
    ...provider,
    capabilities(ctx) {
      const declared = provider.capabilities(augment(ctx));
      if (!hasRouting || !Array.isArray(declared)) return declared;
      return routingBindings(declared).map(({ category, role, matched }) => ({
        ...matched,
        category,
        own: undefined,
        requiresQuery: role === "normal",
      }));
    },
    available: (ctx) => {
      if (!provider.available(augment(ctx))) return false;
      return requiredSecrets.every((item) => {
        const name = item.slice("secret:".length);
        return (pluginSecrets[name] ?? "").trim().length > 0;
      });
    },
    ...(provider.enabled
      ? { enabled: (ctx: EngineProviderContext) => provider.enabled!(augment(ctx)) }
      : {}),
    timeoutMs: provider.timeoutMs ? (ctx) => provider.timeoutMs!(augment(ctx)) : undefined,
    runtime: {
      kind: runtime.kind,
      search: async (query, options, ctx) => {
        const pluginCtx = augment(ctx);
        if (!hasRouting) return runtime.search(query, options, pluginCtx);
        const declared = provider.capabilities(pluginCtx);
        if (!Array.isArray(declared)) return invalid("类别覆盖无法映射：capabilities 未返回有效声明");
        const bindings = routingBindings(declared);
        if (bindings.length === 0) return invalid("类别覆盖无法映射：未找到对应的声明类别");
        const categories = categoriesForPlugin(bindings, options.categories);
        if (!categories) return invalid(`类别覆盖无法唯一映射：${options.categories.join(", ")}`);
        const unchanged =
          categories.length === options.categories.length &&
          categories.every((category, index) => category === options.categories[index]);
        return runtime.search(query, unchanged ? options : { ...options, categories }, pluginCtx);
      },
    },
  };
}

/** routing 按完整 engineId 读；密钥/私有配置由调用方按 manifest id 解析后注入。 */
function applyExtensionOptions(
  provider: EngineProvider,
  options: LoadExtensionsOptions,
  pluginConfig: PluginConfig,
  pluginSecrets: Record<string, string>,
  hasConfig: boolean,
  pluginBackends: PluginBackends | undefined,
): EngineProvider {
  // routing 仍只认 `extensions.<engineId>.routing`；config 的键是 manifest id（由调用方解析）。
  const configEntry = extensionEntry(options.extensionConfig, provider.id);
  const routing = provider.group === "gateway.search" ? routingOf(configEntry) : {};
  return withExtensionOptions(
    provider,
    pluginSecrets,
    routing,
    pluginConfig,
    hasConfig,
    pluginBackends,
  );
}

/**
 * 用 `extensions` 段包装 fetch provider：只增强 `enabled` / `available` / `fetch`。
 *
 * `match(url)` 保持原函数原样（契约要求它只读 URL、不读配置）；
 * 没有 `enabled` / `available` 时不凭空补一个。
 */
function withFetchOptions(
  provider: FetchProvider,
  pluginConfig: PluginConfig,
  pluginSecrets: Record<string, string>,
  hasConfig: boolean,
  pluginBackends: PluginBackends | undefined,
): FetchProvider {
  const hasSecrets = Object.keys(pluginSecrets).length > 0;
  const hasBackends = pluginBackends !== undefined;
  const augment = (): FetchProviderContext => ({
    ...(hasConfig ? { pluginConfig } : {}),
    ...(hasSecrets ? { pluginSecrets } : {}),
    ...(hasBackends ? { pluginBackends } : {}),
  });

  const enabled = provider.enabled;
  const available = provider.available;

  return {
    ...provider,
    ...(enabled ? { enabled: () => enabled(augment()) } : {}),
    ...(available ? { available: () => available(augment()) } : {}),
    fetch: (url: URL) => provider.fetch(url, augment()),
  };
}

/**
 * 扫描并加载 `<root>/data/extensions` 下的全部插件。
 *
 * 扩展目录不存在时返回空结果；任何单个插件的问题都只进入 `errors`。
 */
export async function loadExtensions(
  root: string,
  opts: LoadExtensionsOptions = {},
): Promise<LoadedExtensions> {
  const { logger } = opts;
  const importModule = opts.importModule ?? DEFAULT_IMPORT;
  const objects = new Map<string, ObjectPlugin>();
  const result: LoadedExtensions = { fetch: [], engines: [], objects, errors: [] };
  const baseDir = extensionsDir(root);

  let entries: Dirent[];
  try {
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    fail(result, logger, "extensions", error);
    return result;
  }

  // 排序保证错误与注册顺序稳定（import 顺序不影响已安装集合）。
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;

    const dirName = entry.name;
    const dir = path.join(baseDir, dirName);

    const manifestPath = path.join(dir, V2_MANIFEST_FILE);
    if (!fsSync.existsSync(manifestPath)) {
      const onlyLegacy = fsSync.existsSync(path.join(dir, LEGACY_MANIFEST_FILE));
      fail(
        result,
        logger,
        dirName,
        onlyLegacy ? LEGACY_UPGRADE_MESSAGE : `未找到 ${V2_MANIFEST_FILE}`,
      );
      continue;
    }

    let text: string;
    try {
      text = await fs.readFile(manifestPath, "utf8");
    } catch (error) {
      fail(result, logger, dirName, `无法读取 ${V2_MANIFEST_FILE}：${messageOf(error)}`);
      continue;
    }

    let manifest: ExtensionManifest;
    try {
      manifest = parseManifest(text, V2_MANIFEST_FILE);
    } catch (error) {
      fail(result, logger, dirName, error);
      continue;
    }

    if (manifest.id !== dirName) {
      fail(result, logger, dirName, `目录名 ${dirName} 与 manifest.id ${manifest.id} 不一致`);
      continue;
    }

    // config 的键是 manifest id（不是 engineId）；校验失败时整包跳过。
    const rawConfig = extensionEntry(opts.extensionConfig, manifest.id)?.config;
    const resolved = resolvePluginConfig(manifest.config_schema, rawConfig);
    if (!resolved.ok) {
      fail(result, logger, manifest.id, `插件配置无效：${resolved.error}`);
      continue;
    }
    // settings 经 zod 后 config 默认是 {}；空对象不算“配置”，避免无谓包装与注入。
    const hasConfig =
      manifest.config_schema !== undefined ||
      (isRecord(rawConfig) && Object.keys(rawConfig).length > 0);
    const pluginConfig = deepFreeze(resolved.value);
    const backendIds = (manifest.backends ?? []).map((backend) => backend.id);
    const pluginBackends =
      backendIds.length > 0
        ? createPluginBackends(root, manifest.id, backendIds)
        : undefined;

    let mod: unknown;
    try {
      mod = await importModule(pathToFileURL(path.join(dir, manifest.entry)).href);
    } catch (error) {
      fail(result, logger, manifest.id, `导入 ${manifest.entry} 失败：${messageOf(error)}`);
      continue;
    }
    if (!isRecord(mod)) {
      fail(result, logger, manifest.id, "入口模块没有可用的命名导出");
      continue;
    }

    // 0.4.0 起密钥只认 `extensions.<manifest id>.<name>`；routing 仍按完整 engineId 读取。
    const pluginSecrets = deepFreeze(
      pluginSecretsOf(extensionEntry(opts.extensionSecrets, manifest.id), opts.env ?? process.env),
    );

    // 对象读取能力由 manifest.objects 声明，不依赖 search / fetch 导出；provides: [] 也可用。
    if (manifest.objects && manifest.objects.length > 0) {
      if (typeof mod.resolve !== "function") {
        fail(result, logger, manifest.id, "manifest 声明了 objects，但入口未导出 resolve 函数");
      } else if (objects.has(manifest.id)) {
        fail(result, logger, manifest.id, `对象插件 id 重复：${manifest.id}`);
      } else {
        try {
          const context: ObjectPluginContext = {
            ...(hasConfig ? { pluginConfig } : {}),
            ...(Object.keys(pluginSecrets).length > 0 ? { pluginSecrets } : {}),
            ...(pluginBackends ? { pluginBackends } : {}),
          };
          const plugin = createObjectPlugin({
            pluginId: manifest.id,
            definitions: manifest.objects,
            resolve: (mod.resolve as ObjectResolveFunction).bind(mod),
            context,
          });
          objects.set(manifest.id, plugin);
        } catch (error) {
          fail(result, logger, manifest.id, error);
        }
      }
    }

    if (manifest.provides.includes("fetch")) {
      if (!isRecord(mod.fetch)) {
        fail(result, logger, manifest.id, "入口未导出 fetch 对象");
      } else if (result.fetch.some((plugin) => plugin.id === manifest.id)) {
        fail(result, logger, manifest.id, `fetch 插件 id 重复：${manifest.id}`);
      } else {
        try {
          const plugin = toFetchProvider(manifest, mod.fetch);
          result.fetch.push(
            withFetchOptions(plugin, pluginConfig, pluginSecrets, hasConfig, pluginBackends),
          );
        } catch (error) {
          fail(result, logger, manifest.id, error);
        }
      }
    }

    if (manifest.provides.includes("search")) {
      if (!isRecord(mod.engine)) {
        fail(result, logger, manifest.id, "入口未导出 engine 对象");
      } else {
        try {
          const provider = applyExtensionOptions(
            toEngineProvider(manifest, mod.engine),
            opts,
            pluginConfig,
            pluginSecrets,
            hasConfig,
            pluginBackends,
          );
          if (result.engines.some((item) => item.id === provider.id)) {
            fail(result, logger, manifest.id, `search 插件 id 重复：${provider.id}`);
          } else {
            result.engines.push(provider);
          }
        } catch (error) {
          fail(result, logger, manifest.id, error);
        }
      }
    }
  }

  return result;
}
