/** 第三方扩展的运行时加载：扫描 `data/extensions`，按 manifest 读取入口模块。
 *
 * 约定（见 docs/extensions.md）：
 * - 只接受 `asg-extension.json`（api_version: 2）；
 * - 目录名必须等于 `manifest.id`，否则视为坏包；
 * - `provides: ["fetch"]` 读取命名导出 `fetch`，`provides: ["search"]` 读取 `engine`；
 * - `manifest.objects` 非空时读取命名导出 `resolve`（`provides: []` 也可只声明对象）；
 * - `fetch_channels` 只用于派生 platform，`search_engines` 补充展示名、描述等展示元数据，
 *   其可选 `discovery` 仅用于单类别搜索能力的展示/发现，不影响选源与路由；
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
import { hasBuiltinEngineProvider } from "../engines/registry.js";
import { normalizeCategory } from "../search/categories.js";
import type { Logger } from "../logger.js";
import { mcpSourcesSchema } from "../settings/schema.js";
import { resolveSecretValue } from "../settings/secret-ref.js";
import { redactString } from "../utils/redact.js";
import { abortError } from "../utils/timeout.js";
import {
  readInstalledAdapter,
  type AdapterReceipt,
  type PersistedAdapter,
} from "./adapter-install.js";
import { adapterAvailability, type AdapterAvailability } from "./adapter-availability.js";
import { parseAdapterBindings, type AdapterBindings } from "./bindings.js";
import { deepFreeze, resolvePluginConfig } from "./config.js";
import {
  pluginLogger,
  pluginSecretValues,
  redactFetchFailure,
  redactPluginError,
  redactSearchFailure,
} from "./diagnostics.js";
import { extensionsDir } from "./install.js";
import {
  V2_MANIFEST_FILE,
  parseManifest,
  type ExtensionManifest,
  type ExtensionSearchEngine,
} from "./manifest.js";
import { manifestUsesMcp } from "./package.js";
import { createMcpSourceService, type McpServiceHost } from "./mcp.js";
import {
  createObjectPlugin,
  type ObjectPlugin,
  type ObjectResolveFunction,
} from "./objects.js";
import { createPluginBackends, type PluginBackends } from "./paths.js";
import { AdapterError } from "./repository/index.js";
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
  /** 安装时按本地搜索目录的反图配置判定能力。 */
  reverseImage?: { enabled: boolean; category: string; sources: string[] };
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

/** 判断能力声明是否只包含一个规范化类别；含非法项或类别不唯一时返回 false。 */
function hasSingleSearchCategory(declared: readonly SourceCapability[]): boolean {
  let category: string | undefined;
  for (const item of declared) {
    const rawCategory = (item as { category?: unknown } | null)?.category;
    if (typeof rawCategory !== "string") return false;
    const normalized = normalizeCategory(rawCategory);
    if (!normalized) return false;
    if (category === undefined) category = normalized;
    else if (category !== normalized) return false;
  }
  return category !== undefined;
}

/**
 * manifest.search_engines[].discovery 仅补充“单类别”搜索能力的展示/发现元数据：
 * - 只覆盖该能力的 description / aliases，且不进入 engine.aliases，因此不参与选源与类别路由；
 * - 多类别（或含无效类别项）时原样返回，不覆盖各类别独立语义；
 * - 不改变 category / requiresQuery / own / multiCategory / examples / recall。
 */
function bindEngineCapabilities(
  raw: Record<string, unknown>,
  declaredEngine: ExtensionSearchEngine | undefined,
): EngineProvider["capabilities"] {
  const original = (raw.capabilities as EngineProvider["capabilities"]).bind(raw);
  const discovery = declaredEngine?.discovery;
  if (!discovery) return original;
  return function (ctx: EngineProviderContext): readonly SourceCapability[] {
    const declared = original(ctx);
    if (!Array.isArray(declared) || declared.length === 0) return declared;
    if (!hasSingleSearchCategory(declared)) return declared;
    return declared.map((item) => ({
      ...item,
      ...(discovery.description !== undefined ? { description: discovery.description } : {}),
      ...(discovery.aliases !== undefined ? { aliases: [...discovery.aliases] } : {}),
    }));
  };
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
    capabilities: bindEngineCapabilities(raw, declaredEngine),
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
      return requiredSecrets.every((item) =>
        pluginSecretPresent(privateContext.pluginSecrets, item.slice("secret:".length)),
      );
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
  loadedAdapters: Map<string, AdapterState>;
  hooks?: ExtensionLoadHooks;
}

export interface AdapterMissingState {
  commands: string[];
  credentials: string[];
  configuration: string[];
}

export type AdapterState = AdapterAvailability & {
  receipt: AdapterReceipt;
  missing?: AdapterMissingState;
};

export interface CommitDelta {
  manifest: ExtensionManifest;
  engines: readonly EngineProvider[];
  fetch: readonly FetchProvider[];
}

export interface ExtensionLoadHooks {
  /** 所有校验完成后、提交 loader 内部表前同步调用；失败则不提交。 */
  onCommit?(delta: CommitDelta): void;
}

interface PreparedExtension {
  manifest: ExtensionManifest;
  mod: Record<string, unknown>;
  privateContext: PluginPrivateContext;
  invoke: PluginInvoker;
  resolvedConfig: ResolvedExtensionConfig;
  bindings?: AdapterBindings;
}

interface ResolvedExtensionConfig {
  hasConfig: boolean;
  pluginConfig: Readonly<Record<string, unknown>>;
  missingConfig: string[];
}

export interface StagedExports {
  object?: ObjectPlugin;
  fetch?: FetchProvider;
  engine?: EngineProvider;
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

async function readManifestFromDir(dirName: string, dir: string): Promise<ExtensionManifest> {
  const manifestPath = path.join(dir, V2_MANIFEST_FILE);
  if (!fsSync.existsSync(manifestPath)) throw new Error(`未找到 ${V2_MANIFEST_FILE}`);
  let text: string;
  try {
    text = await fs.readFile(manifestPath, "utf8");
  } catch (error) {
    throw new Error(`无法读取 ${V2_MANIFEST_FILE}：${messageOf(error)}`);
  }
  const manifest = parseManifest(text, V2_MANIFEST_FILE);
  if (manifest.id !== dirName) {
    throw new Error(`目录名 ${dirName} 与 manifest.id ${manifest.id} 不一致`);
  }
  return manifest;
}

function hasExplicitConfig(rawConfig: unknown): boolean {
  return isRecord(rawConfig) && Object.keys(rawConfig).length > 0;
}

function requiredPropertyKeys(schema: Record<string, unknown>): string[] {
  return Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === "string")
    : [];
}

function isPlaceholderConfigString(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (/^\/path\/to(?:\/|$)/i.test(trimmed)) return true;
  return /^env:[A-Za-z_][A-Za-z0-9_]*$/i.test(trimmed);
}

function isConfiguredValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return !isPlaceholderConfigString(value);
  return true;
}

function missingRequiredKeys(manifest: ExtensionManifest, rawConfig: unknown): string[] {
  const schema = manifest.config_schema;
  if (!isRecord(schema)) return [];
  const raw = isRecord(rawConfig) ? rawConfig : {};
  const props = isRecord(schema.properties) ? schema.properties : {};
  return requiredPropertyKeys(schema).filter((key) => {
    if (Object.hasOwn(raw, key)) return !isConfiguredValue(raw[key]);
    const prop = props[key];
    if (!isRecord(prop) || !Object.hasOwn(prop, "default")) return true;
    return !isConfiguredValue(prop.default);
  });
}

function withoutTopLevelRequired(
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!isRecord(schema)) return undefined;
  const copy = { ...schema };
  delete copy.required;
  return copy;
}

function buildResolvedConfig(
  manifest: ExtensionManifest,
  rawConfig: unknown,
  value: Record<string, unknown>,
  missingKeys: readonly string[],
): ResolvedExtensionConfig {
  return {
    hasConfig: manifest.config_schema !== undefined || hasExplicitConfig(rawConfig),
    pluginConfig: deepFreeze(value),
    missingConfig: missingKeys.map((key) => `extensions.${manifest.id}.config.${key}`),
  };
}

function resolveExtensionConfig(
  manifest: ExtensionManifest,
  rawConfig: unknown,
  allowMissingRequired: boolean,
): ResolvedExtensionConfig {
  const missing = missingRequiredKeys(manifest, rawConfig);
  if (allowMissingRequired && missing.length > 0) {
    const resolved = resolvePluginConfig(withoutTopLevelRequired(manifest.config_schema), rawConfig);
    if (!resolved.ok) throw new Error(`插件配置无效：${resolved.error}`);
    return buildResolvedConfig(manifest, rawConfig, resolved.value, missing);
  }
  const resolved = resolvePluginConfig(manifest.config_schema, rawConfig);
  if (!resolved.ok) throw new Error(`插件配置无效：${resolved.error}`);
  return buildResolvedConfig(manifest, rawConfig, resolved.value, []);
}

function extensionBackendsOf(root: string, manifest: ExtensionManifest): PluginBackends | undefined {
  const backendIds = (manifest.backends ?? []).map((backend) => backend.id);
  if (backendIds.length === 0) return undefined;
  return createPluginBackends(root, manifest.id, backendIds);
}

async function importExtensionModule(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
  dir: string,
): Promise<Record<string, unknown>> {
  let mod: unknown;
  try {
    mod = await load.importModule(pathToFileURL(path.join(dir, manifest.entry)).href);
  } catch (error) {
    throw new Error(`导入 ${manifest.entry} 失败：${messageOf(error)}`);
  }
  if (!isRecord(mod)) throw new Error("入口模块没有可用的命名导出");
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
  mcp: { sources: readonly string[]; host?: McpServiceHost },
): PluginInvoker {
  try {
    return createPluginInvoker({
      manifest,
      services: load.opts.services,
      objectPlugins: load.objects,
      storageAccount,
      context: privateContext,
      mcpSources: mcp.sources,
      ...(mcp.host ? { mcpHost: mcp.host } : {}),
    });
  } catch {
    // CLI 或嵌入方可能传入原始配置；无法确定作用域时不能复用其他账户的数据。
    throw new Error("无法绑定插件存储作用域，请检查 storage_account 与私有配置");
  }
}

function extensionSecretsOf(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
): Record<string, string> {
  // 0.4.0 起密钥只认 `extensions.<manifest id>.<name>`；routing 仍按完整 engineId 读取。
  const entry = extensionEntry(load.opts.extensionSecrets, manifest.id);
  return deepFreeze(pluginSecretsOf(entry, load.opts.env ?? process.env));
}

async function readPrivateBindings(
  dir: string,
  manifest: ExtensionManifest,
  overrides: unknown,
  env: NodeJS.ProcessEnv,
): Promise<AdapterBindings> {
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, "gateway.yaml"), "utf8");
  } catch (error) {
    throw new AdapterError(
      "ADAPTER_CONFIG_INVALID",
      `无法读取私有 gateway.yaml：${messageOf(error)}`,
    );
  }
  return parseAdapterBindings(text, manifest, overrides, env);
}

async function resolveManifestForLoad(
  dirName: string,
  dir: string,
  persisted?: PersistedAdapter,
): Promise<ExtensionManifest> {
  if (persisted) return persisted.manifest;
  return readManifestFromDir(dirName, dir);
}

function loadEnv(load: ExtensionLoadContext): NodeJS.ProcessEnv {
  return load.opts.env ?? process.env;
}

async function resolveBindingsForLoad(
  dir: string,
  manifest: ExtensionManifest,
  overrides: unknown,
  persisted?: PersistedAdapter,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AdapterBindings | undefined> {
  if (!persisted || !manifestUsesMcp(manifest)) return undefined;
  return readPrivateBindings(dir, manifest, overrides, env);
}

function resolveMcpBinding(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
  bindings: AdapterBindings | undefined,
): { sources: readonly string[]; host?: McpServiceHost } {
  if (!manifestUsesMcp(manifest)) return { sources: [] };
  if (!bindings) return { sources: mcpSourcesOf(load.opts.extensionConfig, manifest.id) };
  return {
    sources: bindings.mcpSources,
    host: createMcpSourceService(bindings.sources),
  };
}

async function prepareExtension(
  load: ExtensionLoadContext,
  dirName: string,
  dir: string,
  persisted?: PersistedAdapter,
): Promise<PreparedExtension> {
  const env = loadEnv(load);
  const manifest = await resolveManifestForLoad(dirName, dir, persisted);
  const configEntry = extensionEntry(load.opts.extensionConfig, manifest.id);
  const resolvedConfig = resolveExtensionConfig(
    manifest,
    configEntry?.config,
    persisted !== undefined,
  );
  const bindings = await resolveBindingsForLoad(
    dir,
    manifest,
    configEntry?.bindings,
    persisted,
    env,
  );
  const mod = await importExtensionModule(load, manifest, dir);
  const pluginSecrets = extensionSecretsOf(load, manifest);
  const pluginBackends = extensionBackendsOf(load.root, manifest);
  const privateContext = buildPrivateContext(resolvedConfig, pluginSecrets, pluginBackends);
  const mcp = resolveMcpBinding(load, manifest, bindings);
  const invoke = createExtensionInvoker(
    load,
    manifest,
    privateContext,
    configEntry?.storage_account,
    mcp,
  );
  return {
    manifest,
    mod,
    privateContext,
    invoke,
    resolvedConfig,
    ...(bindings ? { bindings } : {}),
  };
}

function withSafeObjectErrors(
  plugin: ObjectPlugin,
  secretValues: readonly string[],
): ObjectPlugin {
  return {
    pluginId: plugin.pluginId,
    ...(plugin.displayName !== undefined ? { displayName: plugin.displayName } : {}),
    ...(plugin.description !== undefined ? { description: plugin.description } : {}),
    ...(plugin.available !== undefined ? { available: plugin.available } : {}),
    objects: plugin.objects,
    resolve: (address, options) =>
      plugin.resolve(address, options).catch((error: unknown) => {
        throw redactPluginError(error, secretValues);
      }),
  };
}

function buildObjectExport(load: ExtensionLoadContext, prepared: PreparedExtension): ObjectPlugin | undefined {
  const { manifest, mod, privateContext, invoke } = prepared;
  const definitions = manifest.objects;
  if (!definitions || definitions.length === 0) return undefined;
  // 对象读取能力由 manifest.objects 声明，不依赖 search / fetch 导出；provides: [] 也可用。
  if (typeof mod.resolve !== "function") {
    throw new Error("manifest 声明了 objects，但入口未导出 resolve 函数");
  }
  const rawResolve = (mod.resolve as ObjectResolveFunction).bind(mod);
  const plugin = createObjectPlugin({
    pluginId: manifest.id,
    displayName: manifest.name,
    ...(manifest.description !== undefined ? { description: manifest.description } : {}),
    definitions,
    resolve: (address, options, ctx) =>
      invoke(options.signal, (services) => rawResolve(address, options, { ...ctx, ...services })),
    context: privateContext,
    objectPlugins: load.objects,
  });
  return withSafeObjectErrors(plugin, pluginSecretValues(privateContext));
}

function buildFetchExport(load: ExtensionLoadContext, prepared: PreparedExtension): FetchProvider | undefined {
  const { manifest, mod, privateContext, invoke } = prepared;
  if (!manifest.provides.includes("fetch")) return undefined;
  if (!isRecord(mod.fetch)) throw new Error("入口未导出 fetch 对象");
  const plugin = toFetchProvider(manifest, mod.fetch);
  return withFetchOptions(plugin, privateContext, invoke);
}

function buildSearchExport(load: ExtensionLoadContext, prepared: PreparedExtension): EngineProvider | undefined {
  const { manifest, mod, privateContext, invoke } = prepared;
  if (!manifest.provides.includes("search")) return undefined;
  if (!isRecord(mod.engine)) throw new Error("入口未导出 engine 对象");
  return withExtensionOptions(
    toEngineProvider(manifest, mod.engine),
    load.opts,
    privateContext,
    invoke,
  );
}

function buildStagedExports(
  load: ExtensionLoadContext,
  prepared: PreparedExtension,
): StagedExports {
  const object = buildObjectExport(load, prepared);
  const fetch = buildFetchExport(load, prepared);
  const engine = buildSearchExport(load, prepared);
  return {
    ...(object ? { object } : {}),
    ...(fetch ? { fetch } : {}),
    ...(engine ? { engine } : {}),
  };
}

function hasAdapterIdConflict(load: ExtensionLoadContext, id: string): boolean {
  return (
    load.objects.has(id) ||
    load.result.fetch.some((plugin) => plugin.id === id) ||
    load.result.engines.some((provider) => provider.pluginId === id)
  );
}

function assertEngineAvailable(
  load: ExtensionLoadContext,
  engine: EngineProvider,
  rejectBuiltin: boolean,
): void {
  if (load.result.engines.some((item) => item.id === engine.id)) {
    throw new AdapterError("ADAPTER_CONFLICT", `search 插件 id 冲突：${engine.id}`);
  }
  if (rejectBuiltin && hasBuiltinEngineProvider(engine.id)) {
    throw new AdapterError("ADAPTER_CONFLICT", `search 插件 id 与内置源冲突：${engine.id}`);
  }
}

function assertObjectConflict(manifest: ExtensionManifest, object: ObjectPlugin | undefined): void {
  if (!object) return;
  if (manifest.id === "web" || manifest.id === "file") {
    throw new AdapterError("ADAPTER_CONFLICT", `对象命名空间保留：${manifest.id}`);
  }
}

function assertFetchConflict(load: ExtensionLoadContext, fetch: FetchProvider | undefined): void {
  if (!fetch) return;
  if (load.result.fetch.some((plugin) => plugin.id === fetch.id)) {
    throw new AdapterError("ADAPTER_CONFLICT", `fetch 插件 id 冲突：${fetch.id}`);
  }
}

/** V1 新注册策略：跨类型适配器 ID 与内置命名空间都视为冲突。 */
function assertV1Conflicts(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
  staged: StagedExports,
): void {
  if (hasAdapterIdConflict(load, manifest.id)) {
    throw new AdapterError("ADAPTER_CONFLICT", `适配器 id 冲突：${manifest.id}`);
  }
  assertObjectConflict(manifest, staged.object);
  assertFetchConflict(load, staged.fetch);
  if (staged.engine) assertEngineAvailable(load, staged.engine, true);
}

/** 旧无收据 V2 兼容：保留原有加载语义，允许同名覆盖内置 provider。 */
function assertLegacyConflicts(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
  staged: StagedExports,
): void {
  if (staged.object && load.objects.has(manifest.id)) {
    throw new AdapterError("ADAPTER_CONFLICT", `对象插件 id 重复：${manifest.id}`);
  }
  if (staged.fetch && load.result.fetch.some((plugin) => plugin.id === staged.fetch!.id)) {
    throw new AdapterError("ADAPTER_CONFLICT", `fetch 插件 id 重复：${staged.fetch.id}`);
  }
  if (staged.engine && load.result.engines.some((item) => item.id === staged.engine!.id)) {
    throw new AdapterError("ADAPTER_CONFLICT", `search 插件 id 重复：${staged.engine.id}`);
  }
}

function assertNoRegistrationConflicts(
  load: ExtensionLoadContext,
  manifest: ExtensionManifest,
  staged: StagedExports,
  adapterV1: boolean,
): void {
  if (adapterV1) assertV1Conflicts(load, manifest, staged);
  else assertLegacyConflicts(load, manifest, staged);
}

function withEngineAdapterAvailability(
  provider: EngineProvider,
  available: boolean,
  missingCredentials: readonly string[],
): EngineProvider {
  if (available) return provider;
  return {
    ...provider,
    available: () => false,
    missingCredentials: [...missingCredentials],
  };
}

function withFetchAdapterAvailability(
  provider: FetchProvider,
  available: boolean,
): FetchProvider {
  if (!available) return { ...provider, available: () => false };
  if (provider.available) return provider;
  return { ...provider, available: () => true };
}

function decorateStagedAvailability(
  staged: StagedExports,
  commonAvailable: boolean,
  engineDependenciesAvailable: boolean,
  missingCredentials: readonly string[],
): StagedExports {
  return {
    ...(staged.object
      ? {
          object: {
            ...staged.object,
            available: commonAvailable && staged.object.available !== false,
          },
        }
      : {}),
    ...(staged.fetch
      ? { fetch: withFetchAdapterAvailability(staged.fetch, commonAvailable) }
      : {}),
    ...(staged.engine
      ? {
          engine: withEngineAdapterAvailability(
            staged.engine,
            engineDependenciesAvailable,
            missingCredentials,
          ),
        }
      : {}),
  };
}

function singleList<T>(value: T | undefined): T[] {
  return value === undefined ? [] : [value];
}

function notifyCommit(
  load: ExtensionLoadContext,
  prepared: PreparedExtension,
  staged: StagedExports,
): void {
  const hook = load.hooks?.onCommit;
  if (!hook) return;
  hook({
    manifest: prepared.manifest,
    engines: singleList(staged.engine),
    fetch: singleList(staged.fetch),
  });
}

function commitStaged(
  load: ExtensionLoadContext,
  prepared: PreparedExtension,
  staged: StagedExports,
): void {
  notifyCommit(load, prepared, staged);
  if (staged.object) load.objects.set(prepared.manifest.id, staged.object);
  if (staged.fetch) load.result.fetch.push(staged.fetch);
  if (staged.engine) load.result.engines.push(staged.engine);
}

function isPathCommand(command: string): boolean {
  return command.includes("/") || command.includes("\\") || /^[A-Za-z]:/.test(command);
}

function executableExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATHEXT;
  if (!raw && process.platform !== "win32") return [""];
  const source = raw ?? ".COM;.EXE;.BAT;.CMD";
  const extensions = new Set<string>([""]);
  for (const part of source.split(";")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const normalized = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    extensions.add(normalized);
    extensions.add(normalized.toLowerCase());
  }
  return [...extensions];
}

function isExecutableFile(candidate: string, extensionMatched: boolean): boolean {
  try {
    const stat = fsSync.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === "win32" || extensionMatched) return true;
    fsSync.accessSync(candidate, fsSync.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function commandBases(command: string, env: NodeJS.ProcessEnv): string[] {
  if (isPathCommand(command)) return [command];
  const dirs = (env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
  return dirs.map((dir) => path.join(dir, command));
}

function commandExists(command: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  const extensions = executableExtensions(env);
  return commandBases(trimmed, env).some((base) => extensions.some((extension) => (
    isExecutableFile(`${base}${extension}`, extension.length > 0)
  )));
}

function credentialExists(name: string, env: NodeJS.ProcessEnv): boolean {
  return (env[name] ?? "").trim().length > 0;
}

function uniqueStrings(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function filterReplacedRequirements(
  base: readonly string[],
  replaced: readonly string[] | undefined,
): string[] {
  if (!replaced || replaced.length === 0) return [...base];
  const removed = new Set(replaced);
  return base.filter((item) => !removed.has(item));
}

function requiredCommands(
  persisted: PersistedAdapter,
  bindings: AdapterBindings | undefined,
): string[] {
  const requirements = bindings?.requirements;
  return uniqueStrings([
    ...filterReplacedRequirements(persisted.requires.commands, requirements?.replacedCommands),
    ...(requirements?.commands ?? []),
  ]);
}

function requiredCredentials(
  persisted: PersistedAdapter,
  bindings: AdapterBindings | undefined,
): string[] {
  const requirements = bindings?.requirements;
  return uniqueStrings([
    ...filterReplacedRequirements(
      persisted.requires.credentials,
      requirements?.replacedCredentials,
    ),
    ...(requirements?.credentials ?? []),
  ]);
}

function configValueAt(rawConfig: unknown, segments: readonly string[]): unknown {
  let current: unknown = isRecord(rawConfig) ? rawConfig : {};
  for (const segment of segments) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function missingEngineConfig(
  manifestId: string,
  engine: EngineProvider | undefined,
  rawConfig: unknown,
): string[] {
  const prefix = `config:extensions.${manifestId}.config.`;
  const missing: string[] = [];
  for (const requirement of engine?.requires ?? []) {
    if (!requirement.startsWith(prefix)) continue;
    const pathText = requirement.slice(prefix.length);
    const value = configValueAt(rawConfig, pathText.split("."));
    if (!isConfiguredValue(value)) missing.push(requirement.slice("config:".length));
  }
  return missing;
}

function pluginSecretPresent(
  pluginSecrets: Readonly<Record<string, string>> | undefined,
  name: string,
): boolean {
  return (pluginSecrets?.[name] ?? "").trim().length > 0;
}

function missingEngineSecrets(
  manifestId: string,
  engine: EngineProvider | undefined,
  pluginSecrets: Readonly<Record<string, string>> | undefined,
): string[] {
  return (engine?.requires ?? [])
    .filter((requirement) => requirement.startsWith("secret:"))
    .map((requirement) => requirement.slice("secret:".length))
    .filter((name) => !pluginSecretPresent(pluginSecrets, name))
    .map((name) => `extensions.${manifestId}.${name}`);
}

interface AdapterDependenciesEvaluation {
  missing: AdapterMissingState;
  commonAvailable: boolean;
  engineDependenciesAvailable: boolean;
}

function evaluateAdapterDependencies(
  load: ExtensionLoadContext,
  persisted: PersistedAdapter,
  prepared: PreparedExtension,
  staged: StagedExports,
): AdapterDependenciesEvaluation {
  const env = loadEnv(load);
  const sharedCommands = requiredCommands(persisted, prepared.bindings)
    .filter((command) => !commandExists(command, env));
  const sharedCredentials = requiredCredentials(persisted, prepared.bindings)
    .filter((name) => !credentialExists(name, env));
  const sharedConfiguration = uniqueStrings([
    ...prepared.resolvedConfig.missingConfig,
    ...(prepared.bindings?.requirements.configuration ?? []),
  ]);
  const engineCredentials = missingEngineSecrets(
    prepared.manifest.id,
    staged.engine,
    prepared.privateContext.pluginSecrets,
  );
  const engineConfiguration = missingEngineConfig(
    prepared.manifest.id,
    staged.engine,
    prepared.resolvedConfig.pluginConfig,
  );
  const commonAvailable =
    sharedCommands.length === 0 &&
    sharedCredentials.length === 0 &&
    sharedConfiguration.length === 0;
  return {
    missing: {
      commands: sharedCommands,
      credentials: uniqueStrings([...sharedCredentials, ...engineCredentials]),
      configuration: uniqueStrings([...sharedConfiguration, ...engineConfiguration]),
    },
    commonAvailable,
    engineDependenciesAvailable:
      commonAvailable && engineCredentials.length === 0 && engineConfiguration.length === 0,
  };
}

async function loadDirectory(
  load: ExtensionLoadContext,
  dirName: string,
  dir: string,
  persisted?: PersistedAdapter,
): Promise<AdapterState | undefined> {
  const prepared = await prepareExtension(load, dirName, dir, persisted);
  const staged = buildStagedExports(load, prepared);
  assertNoRegistrationConflicts(load, prepared.manifest, staged, persisted !== undefined);
  if (!persisted) {
    commitStaged(load, prepared, staged);
    return undefined;
  }
  const { commonAvailable, engineDependenciesAvailable, missing } =
    evaluateAdapterDependencies(load, persisted, prepared, staged);
  const committed = decorateStagedAvailability(
    staged,
    commonAvailable,
    engineDependenciesAvailable,
    missing.credentials,
  );
  const state: AdapterState = {
    receipt: persisted.receipt,
    ...adapterAvailability(committed, load.opts),
    ...(engineDependenciesAvailable ? {} : { missing }),
  };
  commitStaged(load, prepared, committed);
  load.loadedAdapters.set(prepared.manifest.id, state);
  return state;
}

function createLoadContext(
  loader: ExtensionLoader,
  hooks?: ExtensionLoadHooks,
): ExtensionLoadContext {
  return {
    root: loader.root,
    baseDir: loader.baseDir,
    opts: loader.opts,
    importModule: loader.importModule,
    result: loader.result,
    objects: loader.result.objects as Map<string, ObjectPlugin>,
    loadedAdapters: loader.loadedAdapters,
    ...(hooks ? { hooks } : {}),
  };
}

async function scanExtensions(loader: ExtensionLoader): Promise<LoadedExtensions> {
  const load = createLoadContext(loader);
  const entries = await readExtensionEntries(loader.baseDir);
  // 排序保证错误与注册顺序稳定（import 顺序不影响已安装集合）。
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!isExtensionDirectory(entry)) continue;
    const dir = path.join(loader.baseDir, entry.name);
    try {
      const persisted = await readInstalledAdapter(loader.root, entry.name);
      await loadDirectory(load, entry.name, dir, persisted ?? undefined);
    } catch (error) {
      fail(load.result, load.opts.logger, entry.name, error);
    }
  }
  return load.result;
}

/** 正式扩展加载器：启动扫描与进程内动态加载共用同一套校验、冲突检查与提交逻辑。 */
export class ExtensionLoader {
  readonly root: string;
  readonly baseDir: string;
  readonly opts: LoadExtensionsOptions;
  readonly importModule: ExtensionModuleImporter;
  readonly result: LoadedExtensions;
  readonly loadedAdapters = new Map<string, AdapterState>();

  constructor(root: string, opts: LoadExtensionsOptions = {}) {
    this.root = root;
    this.baseDir = extensionsDir(root);
    this.opts = opts;
    this.importModule = opts.importModule ?? DEFAULT_IMPORT;
    this.result = { fetch: [], engines: [], objects: new Map(), errors: [] };
  }

  scan(): Promise<LoadedExtensions> {
    return scanExtensions(this);
  }

  /** 显式复用安装时重读本包的运行时元数据，不重新导入模块或检查磁盘。 */
  refreshAvailability(state: AdapterState): AdapterState {
    const { id } = state.receipt;
    const availability = adapterAvailability({
      engine: this.result.engines.find((provider) => provider.pluginId === id),
      fetch: this.result.fetch.find((provider) => provider.id === id),
      object: this.result.objects.get(id),
    }, this.opts);
    return Object.assign(state, availability);
  }

  /** 动态加载一个已持久化 V1 适配器；失败时保持注册表不变并抛出稳定错误码。 */
  async loadPersisted(
    persisted: PersistedAdapter,
    hooks?: ExtensionLoadHooks,
  ): Promise<AdapterState> {
    const load = createLoadContext(this, hooks);
    let result: AdapterState | undefined;
    try {
      result = await loadDirectory(load, persisted.manifest.id, persisted.dir, persisted);
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw new AdapterError("ADAPTER_LOAD_FAILED", messageOf(error));
    }
    if (!result) throw new AdapterError("ADAPTER_LOAD_FAILED", "适配器加载未产生结果");
    return result;
  }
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
  const loader = new ExtensionLoader(root, opts);
  return loader.scan();
}
