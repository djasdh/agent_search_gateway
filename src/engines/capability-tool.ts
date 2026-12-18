/**
 * MCP `search_capabilities` 的目录构建、元数据清洗与文本渲染。
 *
 * 只读取正式搜索源目录：复用正式搜索的配置切片、真实注册表与反图类别，
 * 不调用搜索、不执行源预检、不访问任何上游。公开说明在检索前清洗，
 * 避免敏感值经关键词匹配回显，同时不改动 sourceId/category 路由标识。
 */

import type { Logger } from "../logger.js";
import { searchServiceDepsFromSettings } from "../search/runtime-service.js";
import type { Secrets, Settings } from "../settings/index.js";
import { collectSecretStrings, redactString } from "../utils/redact.js";
import {
  searchCapabilities,
  type CapabilityMatch,
  type CapabilitySearchResult,
} from "./capability-search.js";
import type { EngineProviderContext } from "./provider.js";
import {
  buildSourceCatalog,
  type ResolvedSourceCapability,
  type SourceCatalog,
  type SourceDescriptor,
} from "./source-catalog.js";

const MAX_FIELD_CHARS = 160;
const MAX_NAME_CHARS = 100;
const MAX_TEXT_CHARS = 3600;
const MAX_TEXT_LINES = 20;
const SENSITIVE_KEY_RE = /(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)/i;
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\u0000-\u001f\u007f]+/g;

export interface CapabilityToolResult {
  structuredContent: CapabilitySearchResult;
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSensitiveConfigKey(key: string): boolean {
  return key === "headers" || key === "env" || SENSITIVE_KEY_RE.test(key);
}

function addSensitiveValue(value: string, out: string[]): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  out.push(trimmed);
  const bearer = /^bearer\s+(.+)$/i.exec(trimmed);
  if (bearer?.[1]) out.push(bearer[1].trim());
}

function collectConfigSecrets(value: unknown, out: string[], sensitive = false): void {
  if (typeof value === "string") {
    if (sensitive) addSensitiveValue(value, out);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectConfigSecrets(item, out, sensitive);
    return;
  }
  collectObjectConfigSecrets(value, out, sensitive);
}

function collectObjectConfigSecrets(
  value: unknown,
  out: string[],
  sensitive: boolean,
): void {
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    collectConfigSecrets(item, out, sensitive || isSensitiveConfigKey(key));
  }
}

/** 收集密钥树与配置中敏感字段的真实值，仅用于公开说明字段的检索前清洗。 */
export function capabilitySecretValues(settings: Settings, secrets: Secrets): string[] {
  const values = collectSecretStrings(secrets);
  collectConfigSecrets(settings, values);
  return values.filter((value) => value.trim().length > 0);
}

function sanitizePublicText(value: string, secretValues: readonly string[]): string {
  return redactString(value, secretValues)
    .replace(ANSI_RE, "")
    .replace(CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeCapability(
  capability: ResolvedSourceCapability,
  secretValues: readonly string[],
): ResolvedSourceCapability {
  const next: ResolvedSourceCapability = { ...capability };
  if (capability.description !== undefined) {
    next.description = sanitizePublicText(capability.description, secretValues);
  }
  if (capability.examples !== undefined) {
    next.examples = capability.examples.map((example) =>
      sanitizePublicText(example, secretValues),
    );
  }
  return next;
}

function sanitizeSource(source: SourceDescriptor, secretValues: readonly string[]): SourceDescriptor {
  const next: SourceDescriptor = {
    ...source,
    displayName: sanitizePublicText(source.displayName, secretValues),
    capabilities: source.capabilities.map((capability) =>
      sanitizeCapability(capability, secretValues),
    ),
  };
  if (source.description !== undefined) {
    next.description = sanitizePublicText(source.description, secretValues);
  }
  return next;
}

/** 只复制并清洗公开说明字段；sourceId、name、category、aliases 等路由字段原样保留。 */
function sanitizeCatalogMetadata(
  catalog: SourceCatalog,
  secretValues: readonly string[],
): SourceCatalog {
  const sources = catalog.sources.map((source) => sanitizeSource(source, secretValues));
  return {
    ...catalog,
    sources,
    byId: new Map(sources.map((source) => [source.id, source])),
  };
}

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value;
}

function compactText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(ANSI_RE, "")
    .replace(CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncateText(cleaned, maxChars);
}

function capabilityPurpose(item: CapabilityMatch): string {
  const source = compactText(item.description, MAX_FIELD_CHARS);
  const capability = compactText(item.descriptionOfCapability, MAX_FIELD_CHARS);
  const parts = source ? [source] : [];
  if (capability && capability !== source) parts.push(capability);
  return truncateText(parts.join("；"), MAX_FIELD_CHARS) || "未提供说明";
}

function capabilityLine(item: CapabilityMatch): string {
  const sourceId = compactText(item.sourceId, MAX_NAME_CHARS) || "未知源";
  const displayName = compactText(item.displayName, MAX_NAME_CHARS);
  const category = compactText(item.category, MAX_NAME_CHARS) || "未分类";
  const name = displayName && displayName !== sourceId ? `${sourceId}（${displayName}）` : sourceId;
  const requiresQuery = item.requiresQuery ? "是" : "否";
  const available = item.available ? "是" : "否";
  const purpose = capabilityPurpose(item);
  return `- ${name}｜类别 ${category}｜需关键词 ${requiresQuery}｜可用 ${available}｜用途：${purpose}`;
}

function selectTextLines(
  results: readonly CapabilityMatch[],
  headerChars: number,
): string[] {
  const lines: string[] = [];
  let used = headerChars;
  for (const item of results) {
    if (lines.length >= MAX_TEXT_LINES) break;
    const line = capabilityLine(item);
    if (used + line.length + 1 > MAX_TEXT_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines;
}

/** 渲染精简安全文本：只展示用途、源 ID、类别、关键词要求与可用性。 */
export function renderCapabilityText(payload: CapabilitySearchResult): string {
  const results = payload.results;
  const total =
    typeof payload.total === "number" && Number.isFinite(payload.total)
      ? Math.max(0, Math.trunc(payload.total))
      : results.length;
  const header = `共 ${total} 条能力，显示 ${results.length} 条；sourceId→engines，category→categories。`;
  if (results.length === 0) return `${header}\n未找到匹配的搜索能力。`;
  const lines = selectTextLines(results, header.length);
  const omitted = results.length - lines.length;
  if (omitted > 0) lines.push(`…其余 ${omitted} 条已省略。`);
  return `${header}\n${lines.join("\n")}`;
}

/** 构建与正式搜索相同的 provider 上下文与源目录（不探测、不预检、不搜索）。 */
export function buildCapabilityCatalog(settings: Settings, secrets: Secrets, logger: Logger) {
  const deps = searchServiceDepsFromSettings(settings, secrets);
  const ctx: EngineProviderContext = {
    config: {
      search: deps.search,
      request: {},
      ...(deps.fetch ? { fetch: { max_bytes: deps.fetch.max_bytes } } : {}),
    },
    secrets: { search: deps.secrets.search },
    logger,
  };
  return buildSourceCatalog(ctx, {
    reverseCategory: deps.search.reverse_image.category,
  });
}

export async function searchCapabilityCatalog(options: {
  settings: Settings;
  secrets: Secrets;
  logger: Logger;
  query?: string;
  limit?: number;
}): Promise<CapabilityToolResult> {
  const { settings, secrets, logger } = options;
  const catalog = buildCapabilityCatalog(settings, secrets, logger);
  const sanitizedCatalog = sanitizeCatalogMetadata(
    catalog,
    capabilitySecretValues(settings, secrets),
  );
  const query = options.query?.trim() || undefined;
  const limit = options.limit ?? 10;
  const structuredContent = await searchCapabilities(sanitizedCatalog, query, limit);
  return {
    structuredContent,
    text: renderCapabilityText(structuredContent),
  };
}

export function capabilityErrorMessage(): string {
  return "能力目录查询失败，请检查配置或稍后重试。";
}
