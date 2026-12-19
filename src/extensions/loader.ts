/** 第三方扩展的运行时加载：扫描 `data/extensions`，按 manifest 读取入口模块。
 *
 * 约定（见 docs/extensions.md）：
 * - 只接受 `asg-extension.json`（api_version: 2）；
 * - 目录名必须等于 `manifest.id`，否则视为坏包；
 * - `provides: ["fetch"]` 读取命名导出 `fetch`，`provides: ["search"]` 读取 `engine`；
 * - `manifest.objects` 非空时读取命名导出 `resolve`（`provides: []` 也可只声明对象）；
 * - `fetch_channels` 只用于派生 platform，`search_engines` 补充展示名、描述等展示元数据；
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
  GatewaySearchResult,
  SourceCapability,
} from "../engines/provider.js";
import type { FetchCapability, FetchProvider } from "../fetch/plugins/types.js";
import type { Logger } from "../logger.js";
import { mcpSourcesSchema } from "../settings/schema.js";
import { resolveSecretValue } from "../settings/secret-ref.js";
import { redactString } from "../utils/redact.js";
import { abortError } from "../utils/timeout.js";
import { deepFreeze, resolvePluginConfig } from "./config.js";
import {
  pluginLogger,
  pluginSecretValues,
  redactFetchFailure,
  redactPluginError,
  redactSearchFailure,
} from "./diagnostics.js";
import { extensionsDir } from "./install.js";
import { V2_MANIFEST_FILE, parseManifest, type ExtensionManifest } from "./manifest.js";
import {
  createObjectPlugin,
  type ObjectPlugin,
  type ObjectResolveFunction,
} from "./objects.js";
import { createPluginBackends, type PluginBackends } from "./paths.js";
import {
  createPluginInvoker,
  type ExtensionServices,
  type PluginInvoker,
  type PluginPrivateContext,
} from "./services.js";

export { extensionsDir };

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
  /** 宿主提供的可选扩展服务；按每插件声明与账户在真实运行时绑定。 */
  services?: ExtensionServices;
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

function fetchDescription(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${field} 必须是字符串`);
  return trimmedString(value);
}

function normalizeFetchCapability(value: unknown, index: number): FetchCapability {
  const path = `fetch.capabilities[${index}]`;
  if (!isRecord(value)) throw new Error(`${path} 必须是对象`);
  const name = trimmedString(value.name);
  if (!name) throw new Error(`${path}.name 必须是非空字符串`);
  const description = fetchDescription(value.description, `${path}.description`);
  const aliases = stringList(value.aliases, `${path}.aliases`);
  const examples = stringList(value.examples, `${path}.examples`);
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
    ...(examples !== undefined ? { examples } : {}),
  };
}

function normalizeFetchCapabilities(value: unknown): FetchCapability[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("fetch.capabilities 必须是能力对象数组");
  return value.map((item, index) => normalizeFetchCapability(item, index));
}

function fetchPlatform(raw: Record<string, unknown>, manifest: ExtensionManifest): string {
  const own = nonEmptyString(raw.platform) ? raw.platform : undefined;
  return own ?? fetchChannelPlatform(manifest) ?? manifest.id;
}

function fetchMetadata(
  raw: Record<string, unknown>,
  manifest: ExtensionManifest,
): Partial<Pick<FetchProvider, "description" | "aliases" | "platform">> {
  const description =
    fetchDescription(raw.description, "fetch.description") ??
    trimmedString(manifest.description);
  const aliases = stringList(raw.aliases, "fetch.aliases");
  return {
    platform: fetchPlatform(raw, manifest),
    ...(description !== undefined ? { description } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
  };
}

/** 用 manifest 覆盖 fetch provider 的身份元数据，剔除入口的 name/description/aliases。 */
function toFetchProvider(
  manifest: ExtensionManifest,
  raw: Record<string, unknown>,
): FetchProvider {
  if (typeof raw.match !== "function" || typeof raw.fetch !== "function") {
    throw new Error("provides 含 fetch，但入口导出的 fetch 缺少 match / fetch 函数");
  }

  const capabilities = normalizeFetchCapabilities(raw.capabilities);
  const copy = { ...raw };
  delete copy.name;
  delete copy.description;
  delete copy.aliases;

  return {
    ...(copy as unknown as FetchProvider),
    id: manifest.id,
    displayName: manifest.name,
    ...fetchMetadata(raw, manifest),
    capabilities,
  };
}

function redactFetchCapability(
  capability: FetchCapability,
  secretValues: readonly string[],
): FetchCapability {
  const description =
    capability.description === undefined
      ? undefined
      : redactString(capability.description, secretValues);
  const aliases = capability.aliases?.map((alias) => redactString(alias, secretValues));
  const examples = capability.examples?.map((example) => redactString(example, secretValues));
  return {
    name: redactString(capability.name, secretValues),
    ...(description !== undefined ? { description } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
    ...(examples !== undefined ? { examples } : {}),
  };
}

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(nonEmptyString)) {
    throw new Error(`${field} 必须是非空字符串组成的数组`);
  }
  return value;
}

/** 扩展私有密钥名与 CLI 写入约束保持一致。 */
const EXTENSION_SECRET_NAME_RE = /^[a-z][a-z0-9_-]*$/;

function assertSecretRequirement(requirement: string): void {
  const name = requirement.slice("secret:".length);
  if (!EXTENSION_SECRET_NAME_RE.test(name)) {
    throw new Error(`engine.requiresV2 的密钥依赖不合法：${requirement}（只允许私有 secret:<name>）`);
  }
}

function assertConfigRequirement(manifestId: string, requirement: string): void {
  const ownConfigPrefix = `extensions.${manifestId}.config.`;
  const configRequirementPrefix = `config:${ownConfigPrefix}`;
  if (!requirement.startsWith(configRequirementPrefix)) {
    throw new Error(
      `engine.requiresV2 只能指向自己的私有配置：${requirement}（需要 config:${ownConfigPrefix}<path>）`,
    );
  }
  const segments = requirement.slice(configRequirementPrefix.length).split(".");
  if (segments.some((segment) => segment.length === 0)) {
    throw new Error(`engine.requiresV2 的配置路径不合法：${requirement}`);
  }
}

function validateRequirementV2(manifestId: string, requirement: string): void {
  if (requirement.startsWith("secret:")) {
    assertSecretRequirement(requirement);
    return;
  }
  if (requirement.startsWith("config:")) {
    assertConfigRequirement(manifestId, requirement);
    return;
  }
  throw new Error(
    `engine.requiresV2 不支持该依赖：${requirement}（只允许 secret:<name> 或 config:extensions.${manifestId}.config.<path>）`,
  );
}

/**
 * 外部 requiresV2 只能指向自己的资源：
 * - `secret:<name>`：secrets.yaml → extensions.<manifest id>.<name>；
 * - `config:extensions.<manifest id>.config.<path>`：自己的私有配置。
 * 内置 secrets.* / searxng.engines.* 与宿主/其它插件 config 一律拒绝。
 */
function normalizeRequiresV2(manifestId: string, value: unknown): string[] | undefined {
  const list = stringList(value, "engine.requiresV2");
  if (list === undefined) return undefined;
  for (const requirement of list) validateRequirementV2(manifestId, requirement);
  return list;
}

const ENGINE_REQUIRED_FIELDS = ["id", "group", "name"] as const;

function isEngineGroup(value: unknown): value is "gateway.search" | "gateway.reverse_image" {
  return value === "gateway.search" || value === "gateway.reverse_image";
}

function isEngineRuntimeKind(value: unknown): value is "search" | "reverse_image" {
  return value === "search" || value === "reverse_image";
}

function validateEngineIdentity(raw: Record<string, unknown>): void {
  for (const key of ENGINE_REQUIRED_FIELDS) {
    if (!nonEmptyString(raw[key])) {
      throw new Error(`provides 含 search，但入口导出的 engine 缺少 ${key}`);
    }
  }
  if (!isEngineGroup(raw.group)) {
    throw new Error(`provides 含 search，但 engine.group 不合法：${String(raw.group)}`);
  }
  const expectedId = `${raw.group}:${String(raw.name)}`;
  if (raw.id !== expectedId) {
    throw new Error(
      `provides 含 search，但 engine.id 必须等于 group:name（${expectedId}）：${String(raw.id)}`,
    );
  }
}

function validateEngineRuntime(raw: Record<string, unknown>): void {
  if (!isRecord(raw.runtime) || typeof raw.runtime.search !== "function") {
    throw new Error("provides 含 search，但入口导出的 engine 缺少 runtime.search");
  }
  if (typeof raw.capabilities !== "function") {
    throw new Error("provides 含 search，但入口导出的 engine 缺少 capabilities");
  }
  if (!isEngineRuntimeKind(raw.runtime.kind)) {
    throw new Error("engine.runtime.kind 必须是 search 或 reverse_image");
  }
}

function normalizeEnabledPathV2(manifestId: string, value: unknown): string[] | undefined {
  const enabledPath = stringList(value, "engine.enabledPathV2");
  if (!enabledPath) return undefined;
  const expected = ["extensions", manifestId, "config"];
  const valid = enabledPath.length >= 4 && expected.every((part, index) => enabledPath[index] === part);
  if (!valid) {
    throw new Error(`engine.enabledPathV2 只能指向 extensions.${manifestId}.config 下的开关`);
  }
  return enabledPath;
}

function engineDisplayName(
  raw: Record<string, unknown>,
  declaredEngine: { name?: string } | undefined,
  manifest: ExtensionManifest,
): string {
  const own = nonEmptyString(raw.displayName) ? raw.displayName : undefined;
  return own ?? declaredEngine?.name ?? manifest.name;
}

function engineDescription(
  raw: Record<string, unknown>,
  declaredEngine: { description?: string } | undefined,
  manifest: ExtensionManifest,
): string | undefined {
  return (
    trimmedString(declaredEngine?.description) ??
    trimmedString(raw.description) ??
    trimmedString(manifest.description)
  );
}

function bindEngineAvailable(raw: Record<string, unknown>): EngineProvider["available"] {
  if (typeof raw.available !== "function") return () => true;
  return (raw.available as EngineProvider["available"]).bind(raw);
}

function bindEngineEnabled(raw: Record<string, unknown>): EngineProvider["enabled"] {
  if (typeof raw.enabled !== "function") return undefined;
  return (raw.enabled as NonNullable<EngineProvider["enabled"]>).bind(raw);
}

function bindEngineTimeoutMs(raw: Record<string, unknown>): EngineProvider["timeoutMs"] {
  if (typeof raw.timeoutMs !== "function") return undefined;
  return (raw.timeoutMs as NonNullable<EngineProvider["timeoutMs"]>).bind(raw);
}

/** 校验 search 插件的最小契约，并把 V2 元数据归一化为内部字段。 */
function toEngineProvider(manifest: ExtensionManifest, raw: Record<string, unknown>): EngineProvider {
  validateEngineIdentity(raw);
  validateEngineRuntime(raw);

  // manifest 的 search_engines 补充展示名、描述等展示元数据；入口 engine 仍是运行时事实。
  const declaredEngine = manifest.search_engines?.find((item) => item.id === raw.id);
  const requires = normalizeRequiresV2(manifest.id, raw.requiresV2);
  const enabledPath = normalizeEnabledPathV2(manifest.id, raw.enabledPathV2);
  const runtime = raw.runtime as {
    kind: "search" | "reverse_image";
    search: EngineRuntime["search"];
  };

  return {
    id: raw.id as string,
    name: raw.name as string,
    group: raw.group as EngineProvider["group"],
    pluginId: manifest.id,
    kind: "gateway",
    displayName: engineDisplayName(raw, declaredEngine, manifest),
    description: engineDescription(raw, declaredEngine, manifest),
    capabilities: (raw.capabilities as EngineProvider["capabilities"]).bind(raw),
    available: bindEngineAvailable(raw),
    enabled: bindEngineEnabled(raw),
    timeoutMs: bindEngineTimeoutMs(raw),
    account: trimmedString(raw.account),
    aliases: stringList(raw.aliases, "engine.aliases"),
    authHint: trimmedString(raw.authHint),
    requires,
    enabledPath,
    runtime: { kind: runtime.kind, search: runtime.search.bind(runtime) },
  };
}

interface ExtensionRouting {
  category?: string;
  hotCategory?: string;
}

/** 按 key 取 `extensions` 段里的条目；非对象一律忽略（CLI 可能传未校验值）。 */
function extensionEntry(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(value) || !Object.hasOwn(value, key)) return undefined;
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

/** 仅反图 file@ 输入借用本次计划授予的读取权；URL 输入不建立额外文件授权。 */
function inputFileReader(
  provider: EngineProvider,
  query: string,
  { files }: EngineProviderContext,
) {
  if (provider.group !== "gateway.reverse_image" || !query.startsWith("file@")) return undefined;
  if (!files) {
    return { get: () => undefined, openReadStream: () => undefined };
  }
  return {
    get: (ref: string) => ref === query ? files.get(ref) : undefined,
    openReadStream: (ref: string) => ref === query ? files.openReadStream(ref) : undefined,
  };
}

async function invokeSearchCall(
  invoke: PluginInvoker,
  signal: AbortSignal,
  secretValues: readonly string[],
  run: Parameters<PluginInvoker>[1],
  files: Parameters<PluginInvoker>[2],
): Promise<GatewaySearchResult> {
  try {
    const result = await invoke(signal, run, files);
    return redactSearchFailure(result as GatewaySearchResult, secretValues);
  } catch (error) {
    throw redactPluginError(error, secretValues);
  }
}

/** 元数据钩子是同步调用：保留接收者与返回值，仅把插件抛错脱敏后重抛。 */
function withSyncErrorRedaction<This, Args extends unknown[], Result>(
  fn: (this: This, ...args: Args) => Result,
  secretValues: readonly string[],
): (this: This, ...args: Args) => Result {
  return function (this: This, ...args: Args): Result {
    try {
      return fn.apply(this, args);
    } catch (error) {
      throw redactPluginError(error, secretValues);
    }
  };
}

function redactCapability(
  capability: SourceCapability,
  secretValues: readonly string[],
): SourceCapability {
  if (!capability || typeof capability !== "object") return capability;
  const next: SourceCapability = { ...capability };
  if (typeof capability.description === "string") {
    next.description = redactString(capability.description, secretValues);
  }
  if (Array.isArray(capability.aliases)) {
    next.aliases = capability.aliases.map((alias) =>
      typeof alias === "string" ? redactString(alias, secretValues) : alias,
    );
  }
  if (Array.isArray(capability.examples)) {
    next.examples = capability.examples.map((example) =>
      typeof example === "string" ? redactString(example, secretValues) : example,
    );
  }
  return next;
}

/** 只复制并脱敏能力声明中的公开说明字段，不改类别、ID、召回或原始声明。 */
function redactCapabilityMetadata(
  declared: readonly SourceCapability[],
  secretValues: readonly string[],
): readonly SourceCapability[] {
  if (!Array.isArray(declared)) return declared;
  return declared.map((capability) => redactCapability(capability, secretValues));
}

function redactEngineProviderMetadata(
  provider: EngineProvider,
  secretValues: readonly string[],
): Partial<EngineProvider> {
  const fields: Partial<EngineProvider> = {
    displayName: redactString(provider.displayName, secretValues),
  };
  if (typeof provider.description === "string") {
    fields.description = redactString(provider.description, secretValues);
  }
  return fields;
}

/**
 * 用 gateway.yaml / secrets.yaml 的 `extensions` 段包装插件 provider。
 *
 * 外部插件始终收到清洗后的上下文：不暴露宿主 config / secrets 整树，
 * 只注入自身私有上下文与 logger；授权服务和反图文件仅在真实调用时绑定。
 * routing 覆盖按完整 engineId 读取，只对文本搜索源生效。
 */
function withExtensionOptions(
  provider: EngineProvider,
  options: LoadExtensionsOptions,
  privateContext: PluginPrivateContext,
  invoke: PluginInvoker,
): EngineProvider {
  const secretValues = pluginSecretValues(privateContext);
  const routing =
    provider.group === "gateway.search"
      ? routingOf(extensionEntry(options.extensionConfig, provider.id))
      : {};
  const hasRouting = routing.category !== undefined || routing.hotCategory !== undefined;
  const requiredSecrets = (provider.requires ?? []).filter((item) =>
    item.startsWith("secret:"),
  );

  const augment = (ctx: EngineProviderContext): EngineProviderContext => ({
    config: {},
    secrets: {},
    ...(ctx.logger ? { logger: pluginLogger(ctx.logger, secretValues) } : {}),
    ...privateContext,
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
  const rawCapabilities = withSyncErrorRedaction(
    (ctx: EngineProviderContext) =>
      redactCapabilityMetadata(provider.capabilities(augment(ctx)), secretValues),
    secretValues,
  );
  return {
    ...provider,
    ...redactEngineProviderMetadata(provider, secretValues),
    capabilities: withSyncErrorRedaction((ctx: EngineProviderContext) => {
      const declared = rawCapabilities(ctx);
      if (!hasRouting || !Array.isArray(declared)) return declared;
      return routingBindings(declared).map(({ category, role, matched }) => ({
        ...matched,
        category,
        own: undefined,
        requiresQuery: role === "normal",
      }));
    }, secretValues),
    available: withSyncErrorRedaction((ctx: EngineProviderContext) => {
      if (!provider.available(augment(ctx))) return false;
      return requiredSecrets.every((item) => {
        const name = item.slice("secret:".length);
        return (privateContext.pluginSecrets?.[name] ?? "").trim().length > 0;
      });
    }, secretValues),
    ...(provider.enabled
      ? {
          enabled: withSyncErrorRedaction(
            (ctx: EngineProviderContext) => provider.enabled!(augment(ctx)),
            secretValues,
          ),
        }
      : {}),
    timeoutMs: provider.timeoutMs
      ? withSyncErrorRedaction(
          (ctx: EngineProviderContext) => provider.timeoutMs!(augment(ctx)),
          secretValues,
        )
      : undefined,
    runtime: {
      kind: runtime.kind,
      search: async (query, options, ctx) => {
        let mappedOptions = options;
        if (hasRouting) {
          const declared = rawCapabilities(ctx);
          if (!Array.isArray(declared)) return invalid("类别覆盖无法映射：capabilities 未返回有效声明");
          const bindings = routingBindings(declared);
          if (bindings.length === 0) return invalid("类别覆盖无法映射：未找到对应的声明类别");
          const categories = categoriesForPlugin(bindings, options.categories);
          if (!categories) return invalid(`类别覆盖无法唯一映射：${options.categories.join(", ")}`);
          const unchanged =
            categories.length === options.categories.length &&
            categories.every((category, index) => category === options.categories[index]);
          if (!unchanged) mappedOptions = { ...options, categories };
        }
        return invokeSearchCall(
          invoke,
          options.signal,
          secretValues,
          (services, reader) => runtime.search(query, mappedOptions, {
            ...augment(ctx), ...(reader && { files: reader }), ...services,
          }),
          inputFileReader(provider, query, ctx),
        );
      },
    },
  };
}

/**
 * 用 `extensions` 段包装 fetch provider：只增强 `enabled` / `available` / `fetch`。
 *
 * `match(url)` 保持原函数原样（契约要求它只读 URL、不读配置）；
 * 没有 `enabled` / `available` 时不凭空补一个。元数据钩子只拿私有上下文，
 * 不注入 signal 或基础设施服务；授权服务与只读请求级 signal 只在真实 fetch 调用时绑定，
 * 不把宿主包装器上下文里的其它字段透传给插件。
 */
function withFetchOptions(
  provider: FetchProvider,
  privateContext: PluginPrivateContext,
  invoke: PluginInvoker,
): FetchProvider {
  const secretValues = pluginSecretValues(privateContext);
  const enabled = provider.enabled;
  const available = provider.available;
  const metadata: FetchProvider = {
    ...provider,
    displayName: redactString(provider.displayName, secretValues),
    ...(provider.description !== undefined
      ? { description: redactString(provider.description, secretValues) }
      : {}),
    ...(provider.aliases !== undefined
      ? { aliases: provider.aliases.map((alias) => redactString(alias, secretValues)) }
      : {}),
    capabilities: provider.capabilities.map((capability) =>
      redactFetchCapability(capability, secretValues),
    ),
  };

  return {
    ...metadata,
    ...(enabled
      ? {
          enabled: withSyncErrorRedaction(function (this: unknown) {
            return enabled.call(this, { ...privateContext });
          }, secretValues),
        }
      : {}),
    ...(available
      ? {
          available: withSyncErrorRedaction(function (this: unknown) {
            return available.call(this, { ...privateContext });
          }, secretValues),
        }
      : {}),
    fetch: async (url, ctx) => {
      const signal = ctx?.signal ?? new AbortController().signal;
      if (signal.aborted) throw abortError();
      try {
        const result = await invoke(signal, (services) =>
          provider.fetch(url, { ...privateContext, ...services, signal }),
        );
        return redactFetchFailure(result, secretValues);
      } catch (error) {
        throw redactPluginError(error, secretValues);
      }
    },
  };
}

interface ExtensionLoadContext {
  root: string;
  baseDir: string;
  opts: LoadExtensionsOptions;
  importModule: ExtensionModuleImporter;
  result: LoadedExtensions;
  objects: Map<string, ObjectPlugin>;
}

interface PreparedExtension {
  manifest: ExtensionManifest;
  mod: Record<string, unknown>;
  privateContext: PluginPrivateContext;
  invoke: PluginInvoker;
}

interface ResolvedExtensionConfig {
  hasConfig: boolean;
  pluginConfig: Readonly<Record<string, unknown>>;
}

async function readExtensionEntries(baseDir: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(baseDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function isExtensionDirectory(entry: Dirent): boolean {
  return entry.isDirectory() && !entry.name.startsWith(".");
}

async function readExtensionManifest(
  load: ExtensionLoadContext,
  dirName: string,
  dir: string,
): Promise<ExtensionManifest | undefined> {
  const manifestPath = path.join(dir, V2_MANIFEST_FILE);
  if (!fsSync.existsSync(manifestPath)) {
    fail(load.result, load.opts.logger, dirName, `未找到 ${V2_MANIFEST_FILE}`);
    return undefined;
  }
  let text: string;
  try {
    text = await fs.readFile(manifestPath, "utf8");
  } catch (error) {
    fail(load.result, load.opts.logger, dirName, `无法读取 ${V2_MANIFEST_FILE}：${messageOf(error)}`);
    return undefined;
  }
  let manifest: ExtensionManifest;
  try {
    manifest = parseManifest(text, V2_MANIFEST_FILE);
  } catch (error) {
    fail(load.result, load.opts.logger, dirName, error);
    return undefined;
  }
  if (manifest.id !== dirName) {
    fail(load.result, load.opts.logger, dirName, `目录名 ${dirName} 与 manifest.id ${manifest.id} 不一致`);
    return undefined;
  }
  return manifest;
}

function hasExplicitConfig(rawConfig: unknown): boolean {
  return isRecord(rawConfig) && Object.keys(rawConfig).length > 0;
}

function resolveExtensionConfig(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
  rawConfig: unknown,
): ResolvedExtensionConfig | undefined {
  const resolved = resolvePluginConfig(manifest.config_schema, rawConfig);
  if (!resolved.ok) {
    fail(load.result, load.opts.logger, manifest.id, `插件配置无效：${resolved.error}`);
    return undefined;
  }
  // settings 经 zod 后 config 默认是 {}；空对象不算“配置”，避免无谓包装与注入。
  const hasConfig = manifest.config_schema !== undefined || hasExplicitConfig(rawConfig);
  return { hasConfig, pluginConfig: deepFreeze(resolved.value) };
}

function extensionBackendsOf(
  root: string,
  manifest: ExtensionManifest,
): PluginBackends | undefined {
  const backendIds = (manifest.backends ?? []).map((backend) => backend.id);
  if (backendIds.length === 0) return undefined;
  return createPluginBackends(root, manifest.id, backendIds);
}

async function importExtensionModule(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
  dir: string,
): Promise<Record<string, unknown> | undefined> {
  let mod: unknown;
  try {
    mod = await load.importModule(pathToFileURL(path.join(dir, manifest.entry)).href);
  } catch (error) {
    fail(load.result, load.opts.logger, manifest.id, `导入 ${manifest.entry} 失败：${messageOf(error)}`);
    return undefined;
  }
  if (!isRecord(mod)) {
    fail(load.result, load.opts.logger, manifest.id, "入口模块没有可用的命名导出");
    return undefined;
  }
  return mod;
}

function buildPrivateContext(
  resolvedConfig: ResolvedExtensionConfig,
  pluginSecrets: Record<string, string>,
  pluginBackends: PluginBackends | undefined,
): PluginPrivateContext {
  return {
    ...(resolvedConfig.hasConfig ? { pluginConfig: resolvedConfig.pluginConfig } : {}),
    ...(Object.keys(pluginSecrets).length > 0 ? { pluginSecrets } : {}),
    ...(pluginBackends ? { pluginBackends } : {}),
  };
}

/** 原始 CLI 配置可能未经过 schema；复用统一 schema，非法白名单按空集拒绝。 */
function mcpSourcesOf(
  extensionConfig: Record<string, unknown> | undefined,
  manifestId: string,
): readonly string[] {
  const parsed = mcpSourcesSchema.safeParse(
    extensionEntry(extensionConfig, manifestId)?.mcp_sources,
  );
  return parsed.success ? parsed.data : [];
}

function createExtensionInvoker(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
  privateContext: PluginPrivateContext,
  storageAccount: unknown,
): PluginInvoker | undefined {
  try {
    return createPluginInvoker({
      manifest,
      services: load.opts.services,
      objectPlugins: load.objects,
      storageAccount,
      context: privateContext,
      mcpSources: mcpSourcesOf(load.opts.extensionConfig, manifest.id),
    });
  } catch {
    // CLI 或嵌入方可能传入原始配置；无法确定作用域时不能复用其他账户的数据。
    fail(
      load.result,
      load.opts.logger,
      manifest.id,
      "无法绑定插件存储作用域，请检查 storage_account 与私有配置",
    );
    return undefined;
  }
}

interface PreparedExtensionBase {
  manifest: ExtensionManifest;
  storageAccount: unknown;
  resolvedConfig: ResolvedExtensionConfig;
}

async function readExtensionManifestConfig(
  load: ExtensionLoadContext,
  dirName: string,
  dir: string,
): Promise<PreparedExtensionBase | undefined> {
  const manifest = await readExtensionManifest(load, dirName, dir);
  if (!manifest) return undefined;
  // config 的键是 manifest id（不是 engineId）；校验失败时整包跳过。
  const configEntry = extensionEntry(load.opts.extensionConfig, manifest.id);
  const resolvedConfig = resolveExtensionConfig(load, manifest, configEntry?.config);
  if (!resolvedConfig) return undefined;
  return { manifest, storageAccount: configEntry?.storage_account, resolvedConfig };
}

function extensionSecretsOf(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
): Record<string, string> {
  // 0.4.0 起密钥只认 `extensions.<manifest id>.<name>`；routing 仍按完整 engineId 读取。
  const entry = extensionEntry(load.opts.extensionSecrets, manifest.id);
  return deepFreeze(pluginSecretsOf(entry, load.opts.env ?? process.env));
}

async function prepareExtension(
  load: ExtensionLoadContext,
  dirName: string,
  dir: string,
): Promise<PreparedExtension | undefined> {
  const base = await readExtensionManifestConfig(load, dirName, dir);
  if (!base) return undefined;
  const { manifest, resolvedConfig, storageAccount } = base;
  const pluginBackends = extensionBackendsOf(load.root, manifest);
  const mod = await importExtensionModule(load, manifest, dir);
  if (!mod) return undefined;
  const pluginSecrets = extensionSecretsOf(load, manifest);
  const privateContext = buildPrivateContext(resolvedConfig, pluginSecrets, pluginBackends);
  const invoke = createExtensionInvoker(load, manifest, privateContext, storageAccount);
  if (!invoke) return undefined;
  return { manifest, mod, privateContext, invoke };
}

function withSafeObjectErrors(
  plugin: ObjectPlugin,
  secretValues: readonly string[],
): ObjectPlugin {
  return {
    pluginId: plugin.pluginId,
    ...(plugin.displayName !== undefined ? { displayName: plugin.displayName } : {}),
    ...(plugin.description !== undefined ? { description: plugin.description } : {}),
    objects: plugin.objects,
    resolve: (address, options) =>
      plugin.resolve(address, options).catch((error: unknown) => {
        throw redactPluginError(error, secretValues);
      }),
  };
}

function registerObjectExport(load: ExtensionLoadContext, prepared: PreparedExtension): void {
  const { manifest, mod, privateContext, invoke } = prepared;
  const definitions = manifest.objects;
  if (!definitions || definitions.length === 0) return;
  // 对象读取能力由 manifest.objects 声明，不依赖 search / fetch 导出；provides: [] 也可用。
  if (typeof mod.resolve !== "function") {
    fail(load.result, load.opts.logger, manifest.id, "manifest 声明了 objects，但入口未导出 resolve 函数");
    return;
  }
  if (load.objects.has(manifest.id)) {
    fail(load.result, load.opts.logger, manifest.id, `对象插件 id 重复：${manifest.id}`);
    return;
  }
  try {
    const rawResolve = (mod.resolve as ObjectResolveFunction).bind(mod);
    const plugin = createObjectPlugin({
      pluginId: manifest.id,
      displayName: manifest.name,
      ...(manifest.description !== undefined ? { description: manifest.description } : {}),
      definitions,
      resolve: (address, options, ctx) =>
        invoke(options.signal, (services) =>
          rawResolve(address, options, { ...ctx, ...services }),
        ),
      context: privateContext,
      objectPlugins: load.objects,
    });
    load.objects.set(
      manifest.id,
      withSafeObjectErrors(plugin, pluginSecretValues(privateContext)),
    );
  } catch (error) {
    fail(load.result, load.opts.logger, manifest.id, error);
  }
}

function registerFetchExport(load: ExtensionLoadContext, prepared: PreparedExtension): void {
  const { manifest, mod, privateContext, invoke } = prepared;
  if (!manifest.provides.includes("fetch")) return;
  if (!isRecord(mod.fetch)) {
    fail(load.result, load.opts.logger, manifest.id, "入口未导出 fetch 对象");
    return;
  }
  if (load.result.fetch.some((plugin) => plugin.id === manifest.id)) {
    fail(load.result, load.opts.logger, manifest.id, `fetch 插件 id 重复：${manifest.id}`);
    return;
  }
  try {
    const plugin = toFetchProvider(manifest, mod.fetch);
    load.result.fetch.push(withFetchOptions(plugin, privateContext, invoke));
  } catch (error) {
    fail(load.result, load.opts.logger, manifest.id, error);
  }
}

function registerSearchExport(load: ExtensionLoadContext, prepared: PreparedExtension): void {
  const { manifest, mod, privateContext, invoke } = prepared;
  if (!manifest.provides.includes("search")) return;
  if (!isRecord(mod.engine)) {
    fail(load.result, load.opts.logger, manifest.id, "入口未导出 engine 对象");
    return;
  }
  try {
    const provider = withExtensionOptions(
      toEngineProvider(manifest, mod.engine),
      load.opts,
      privateContext,
      invoke,
    );
    if (load.result.engines.some((item) => item.id === provider.id)) {
      fail(load.result, load.opts.logger, manifest.id, `search 插件 id 重复：${provider.id}`);
      return;
    }
    load.result.engines.push(provider);
  } catch (error) {
    fail(load.result, load.opts.logger, manifest.id, error);
  }
}

async function loadExtensionEntry(load: ExtensionLoadContext, entry: Dirent): Promise<void> {
  if (!isExtensionDirectory(entry)) return;
  const dirName = entry.name;
  const dir = path.join(load.baseDir, dirName);
  const prepared = await prepareExtension(load, dirName, dir);
  if (!prepared) return;
  registerObjectExport(load, prepared);
  registerFetchExport(load, prepared);
  registerSearchExport(load, prepared);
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
  const objects = new Map<string, ObjectPlugin>();
  const result: LoadedExtensions = { fetch: [], engines: [], objects, errors: [] };
  const baseDir = extensionsDir(root);
  const entries = await readExtensionEntries(baseDir);
  const load: ExtensionLoadContext = {
    root,
    baseDir,
    opts,
    importModule: opts.importModule ?? DEFAULT_IMPORT,
    result,
    objects,
  };

  // 排序保证错误与注册顺序稳定（import 顺序不影响已安装集合）。
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    await loadExtensionEntry(load, entry);
  }
  return result;
}
