/** 适配器私有 `gateway.yaml` 与用户 `bindings` 覆盖的统一解析。
 *
 * 私有配置只定义包内的 adapter_only MCP 来源与 mcp_sources 白名单；
 * 用户覆盖仅按来源键完整替换 `transport`，不改其它字段也不回写磁盘。
 */

import YAML from "yaml";
import type { ExtensionManifest } from "./manifest.js";
import { AdapterError } from "./repository/index.js";
import {
  mcpAdapterOnlySourceSchema,
  mcpTransportSchema,
} from "../settings/schema.js";
import type { McpAdapterOnlySourceSettings } from "../settings/types.js";
import { resolveSecretValue } from "../settings/secret-ref.js";

export interface AdapterBindingRequirements {
  /** 生效 transport 需要的命令（stdio command）。 */
  commands: string[];
  /** 生效 transport 的 headers/env 中 `env:NAME` 占位引用的环境变量名。 */
  credentials: string[];
  /** 生效 transport 中仍是 `/path/to/...` 等占位的配置位置。 */
  configuration: string[];
  /** 被用户覆盖替换掉的包内命令，用于避免继续要求旧命令。 */
  replacedCommands: string[];
  /** 被用户覆盖替换掉的包内环境变量占位，用于避免继续要求旧凭据。 */
  replacedCredentials: string[];
}

export interface AdapterBindings {
  /** 生效的包内私有来源表（凭据占位已解析），键只在当前适配器命名空间内有效。 */
  sources: Record<string, McpAdapterOnlySourceSettings>;
  /** 包内允许 `ctx.mcp.call` 调用的来源键。 */
  mcpSources: readonly string[];
  /** 生效 transport 的依赖信息，供加载期缺失依赖检测复用。 */
  requirements: AdapterBindingRequirements;
}

const SOURCE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function invalid(message: string): never {
  throw new AdapterError("ADAPTER_CONFIG_INVALID", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record);
}

function assertNonEmptyMapping(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value) || ownKeys(value).length === 0) {
    invalid(`${label} 必须是非空映射`);
  }
  return value;
}

function parseYamlMapping(text: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (error) {
    invalid(`私有 gateway.yaml 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(raw) || ownKeys(raw).length === 0) {
    invalid("私有 gateway.yaml 必须是非空映射");
  }
  return raw;
}

function assertTopLevelKeys(raw: Record<string, unknown>): void {
  for (const key of ownKeys(raw)) {
    if (key !== "search" && key !== "extensions") {
      invalid(`私有 gateway.yaml 不允许顶层字段：${key}`);
    }
  }
}

function assertValidSourceKey(key: string): void {
  if (!SOURCE_KEY_RE.test(key) || UNSAFE_KEYS.has(key)) {
    invalid(`私有来源键不合法：${key}`);
  }
}

function invalidSourceEntry(key: string, issues: readonly { path: PropertyKey[]; message: string }[]): never {
  const issue = issues[0];
  const where = issue === undefined || issue.path.length === 0 ? key : `${key}.${issue.path.join(".")}`;
  return invalid(`私有来源 ${where} 不合法：${issue?.message ?? "配置无效"}`);
}

function parseSourceEntry(key: string, raw: unknown): McpAdapterOnlySourceSettings {
  assertValidSourceKey(key);
  const parsed = mcpAdapterOnlySourceSchema.safeParse(raw);
  if (!parsed.success) invalidSourceEntry(key, parsed.error.issues);
  return parsed.data;
}

function parseSources(raw: Record<string, unknown>): Record<string, McpAdapterOnlySourceSettings> {
  const search = raw.search;
  if (!isRecord(search) || !Object.hasOwn(search, "sources")) {
    invalid("私有 gateway.yaml 缺少非空 search.sources");
  }
  for (const key of ownKeys(search)) {
    if (key !== "sources") invalid(`search 段不允许字段：${key}`);
  }
  const mapping = assertNonEmptyMapping(search.sources, "search.sources");
  const sources: Record<string, McpAdapterOnlySourceSettings> = {};
  for (const [key, value] of Object.entries(mapping)) {
    sources[key] = parseSourceEntry(key, value);
  }
  return sources;
}

function validateMcpSourceItem(
  raw: unknown,
  seen: Set<string>,
  sourceKeys: ReadonlySet<string>,
): string {
  if (typeof raw !== "string" || raw.trim() !== raw || raw.length === 0) {
    invalid("mcp_sources 只能包含非空来源键字符串");
  }
  if (seen.has(raw)) invalid(`mcp_sources 不能包含重复项：${raw}`);
  if (!sourceKeys.has(raw)) invalid(`mcp_sources 引用了未声明来源：${raw}`);
  seen.add(raw);
  return raw;
}

function parseMcpSources(raw: unknown, sourceKeys: ReadonlySet<string>): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    invalid("extensions.<id>.mcp_sources 必须是非空数组");
  }
  const seen = new Set<string>();
  return raw.map((item) => validateMcpSourceItem(item, seen, sourceKeys));
}

function parseDeclaredMcpSources(
  raw: Record<string, unknown>,
  manifest: ExtensionManifest,
  sourceKeys: ReadonlySet<string>,
): string[] {
  const extensions = raw.extensions;
  if (!isRecord(extensions)) invalid("私有 gateway.yaml 的 extensions 必须是映射");
  for (const key of ownKeys(extensions)) {
    if (key !== manifest.id) invalid(`extensions 段不允许适配器以外字段：${key}`);
  }
  const entry = extensions[manifest.id];
  if (!isRecord(entry)) invalid(`extensions.${manifest.id} 必须是映射`);
  for (const key of ownKeys(entry)) {
    if (key !== "mcp_sources") invalid(`extensions.${manifest.id} 不允许字段：${key}`);
  }
  return parseMcpSources(entry.mcp_sources, sourceKeys);
}

function parseOverrideTransport(source: string, raw: unknown): McpAdapterOnlySourceSettings["transport"] {
  if (!isRecord(raw)) invalid(`bindings.${source} 必须是对象`);
  const keys = ownKeys(raw);
  if (keys.length !== 1 || keys[0] !== "transport") {
    invalid(`bindings.${source} 只允许 transport 字段`);
  }
  const parsed = mcpTransportSchema.safeParse(raw.transport);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    invalid(
      `bindings.${source}.transport 不合法：${issue?.message ?? "传输配置无效"}`,
    );
  }
  return parsed.data;
}

interface AppliedOverrides {
  sources: Record<string, McpAdapterOnlySourceSettings>;
  overridden: string[];
}

function applyOverrides(
  sources: Record<string, McpAdapterOnlySourceSettings>,
  overrides: unknown,
): AppliedOverrides {
  if (overrides === undefined) return { sources, overridden: [] };
  if (!isRecord(overrides)) invalid("extensions.bindings 必须是映射");
  const effective: Record<string, McpAdapterOnlySourceSettings> = { ...sources };
  const overridden: string[] = [];
  for (const [source, raw] of Object.entries(overrides)) {
    if (UNSAFE_KEYS.has(source) || !Object.hasOwn(sources, source)) {
      invalid(`bindings 覆盖了未声明来源：${source}`);
    }
    effective[source] = {
      ...sources[source]!,
      transport: parseOverrideTransport(source, raw),
    };
    overridden.push(source);
  }
  return { sources: effective, overridden };
}

interface SourceRequirements {
  commands: string[];
  credentials: string[];
  configuration: string[];
}

function envPlaceholderName(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("env:")) return undefined;
  const name = trimmed.slice("env:".length).trim();
  return name.length > 0 ? name : undefined;
}

function envPlaceholderNames(record: Record<string, string> | undefined): string[] {
  if (!record) return [];
  const names: string[] = [];
  for (const value of Object.values(record)) {
    const name = envPlaceholderName(value);
    if (name !== undefined) names.push(name);
  }
  return names;
}

function isPlaceholderPath(value: string): boolean {
  return /^\/path\/to(?:\/|$)/i.test(value.trim());
}

function placeholderArgPaths(args: readonly string[] | undefined, label: string): string[] {
  return (args ?? []).flatMap((arg, index) => (
    isPlaceholderPath(arg) ? [`${label}.args.${index}`] : []
  ));
}

function transportRequirements(
  transport: McpAdapterOnlySourceSettings["transport"],
  label: string,
): SourceRequirements {
  if (transport.type === "http") {
    return { commands: [], credentials: envPlaceholderNames(transport.headers), configuration: [] };
  }
  return {
    commands: [transport.command],
    credentials: envPlaceholderNames(transport.env),
    configuration: placeholderArgPaths(transport.args, label),
  };
}

function sourceRequirements(
  sources: Record<string, McpAdapterOnlySourceSettings>,
  manifestId: string,
): Map<string, SourceRequirements> {
  const result = new Map<string, SourceRequirements>();
  for (const [key, source] of Object.entries(sources)) {
    result.set(
      key,
      transportRequirements(
        source.transport,
        `extensions.${manifestId}.bindings.${key}.transport`,
      ),
    );
  }
  return result;
}

function mergeRequirements(items: Iterable<SourceRequirements>): SourceRequirements {
  const commands: string[] = [];
  const credentials: string[] = [];
  const configuration: string[] = [];
  for (const item of items) {
    commands.push(...item.commands);
    credentials.push(...item.credentials);
    configuration.push(...item.configuration);
  }
  return {
    commands: [...new Set(commands)],
    credentials: [...new Set(credentials)],
    configuration: [...new Set(configuration)],
  };
}

function replacedRequirements(
  declared: ReadonlyMap<string, SourceRequirements>,
  overridden: readonly string[],
): { commands: string[]; credentials: string[] } {
  const commands: string[] = [];
  const credentials: string[] = [];
  for (const key of overridden) {
    const item = declared.get(key);
    if (!item) continue;
    commands.push(...item.commands);
    credentials.push(...item.credentials);
  }
  return {
    commands: [...new Set(commands)],
    credentials: [...new Set(credentials)],
  };
}

function resolveCredentialRecord(
  record: Record<string, string>,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, resolveSecretValue(value, env)]),
  );
}

function resolveTransport(
  transport: McpAdapterOnlySourceSettings["transport"],
  env: NodeJS.ProcessEnv,
): McpAdapterOnlySourceSettings["transport"] {
  if (transport.type === "http") {
    if (!transport.headers) return transport;
    return { ...transport, headers: resolveCredentialRecord(transport.headers, env) };
  }
  if (!transport.env) return transport;
  return { ...transport, env: resolveCredentialRecord(transport.env, env) };
}

function resolveEffectiveSources(
  sources: Record<string, McpAdapterOnlySourceSettings>,
  env: NodeJS.ProcessEnv,
): Record<string, McpAdapterOnlySourceSettings> {
  const result: Record<string, McpAdapterOnlySourceSettings> = {};
  for (const [key, source] of Object.entries(sources)) {
    result[key] = { ...source, transport: resolveTransport(source.transport, env) };
  }
  return result;
}

function assertManifestSupportsMcp(manifest: ExtensionManifest): void {
  if (!manifest.services?.includes("mcp")) {
    invalid(`适配器 ${manifest.id} 的 manifest.services 必须包含 "mcp"`);
  }
}

/** 解析并校验私有 gateway.yaml，再按用户 bindings 完整替换指定来源的 transport 并解析 env 占位。 */
export function parseAdapterBindings(
  text: string,
  manifest: ExtensionManifest,
  overrides?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): AdapterBindings {
  assertManifestSupportsMcp(manifest);
  if (typeof text !== "string" || text.trim().length === 0) {
    invalid("私有 gateway.yaml 必须是非空映射");
  }
  const raw = parseYamlMapping(text);
  assertTopLevelKeys(raw);
  const declared = parseSources(raw);
  const mcpSources = parseDeclaredMcpSources(raw, manifest, new Set(Object.keys(declared)));
  const applied = applyOverrides(declared, overrides);
  const declaredHints = sourceRequirements(declared, manifest.id);
  const effectiveHints = sourceRequirements(applied.sources, manifest.id);
  const effective = mergeRequirements(effectiveHints.values());
  const replaced = replacedRequirements(declaredHints, applied.overridden);
  const sources = resolveEffectiveSources(applied.sources, env);
  return {
    sources,
    mcpSources,
    requirements: {
      commands: effective.commands,
      credentials: effective.credentials,
      configuration: effective.configuration,
      replacedCommands: replaced.commands,
      replacedCredentials: replaced.credentials,
    },
  };
}
