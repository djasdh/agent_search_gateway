/** MCP 源显式字段映射：参数写入与结构化结果读取均只走配置路径，不解析自由文本。 */

import type { McpSearchSourceSettings } from "../../settings/index.js";
import type { SearchCandidate } from "../provider.js";

type McpInput = McpSearchSourceSettings["input"];
type McpOutput = McpSearchSourceSettings["output"];

export interface McpMappedOutput {
  results: SearchCandidate[];
  billing?: unknown;
}

export type McpMappingResult =
  | { ok: true; value: McpMappedOutput }
  | { ok: false; reason: string };

type CandidatePart<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

const UNSAFE_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownValue(value: unknown, key: string): unknown {
  if (!isRecord(value) || UNSAFE_SEGMENTS.has(key)) return undefined;
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

/** 按点号路径读取对象自有字段；任一段缺失或不是对象时返回 undefined。 */
export function resolveMappedPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const segment of path.split(".")) {
    current = ownValue(current, segment);
    if (current === undefined) return undefined;
  }
  return current;
}

function splitSafePath(path: string): string[] | undefined {
  const parts = path.split(".");
  const unsafe = parts.some((part) => part.length === 0 || UNSAFE_SEGMENTS.has(part));
  return unsafe ? undefined : parts;
}

function setMappedValue(
  root: Record<string, unknown>,
  path: string,
  value: unknown,
): boolean {
  const parts = splitSafePath(path);
  if (!parts) return false;
  const last = parts.pop()!;
  let parent = root;
  for (const segment of parts) {
    const next = parent[segment];
    if (isRecord(next)) {
      parent = next;
      continue;
    }
    const created: Record<string, unknown> = {};
    parent[segment] = created;
    parent = created;
  }
  parent[last] = value;
  return true;
}

/** 按 input.query / input.limit 映射构造单次工具参数。 */
export function buildMcpArguments(
  input: McpInput,
  query: string,
  recallLimit: number | undefined,
): Record<string, unknown> | undefined {
  const args: Record<string, unknown> = {};
  if (!setMappedValue(args, input.query, query)) return undefined;
  if (input.limit === undefined || recallLimit === undefined) return args;
  return setMappedValue(args, input.limit, recallLimit) ? args : undefined;
}

function validPublicHttpUrl(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const parsed = new URL(address);
  return /^https?:$/.test(parsed.protocol) && parsed.username === "" && parsed.password === "";
}

function mappedRef(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (value.startsWith("web@")) {
    return validPublicHttpUrl(value.slice("web@".length)) ? value : undefined;
  }
  return validPublicHttpUrl(value) ? `web@${value}` : undefined;
}

function mappedText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function mappedScore(
  item: unknown,
  path: string | undefined,
): CandidatePart<number | undefined> {
  if (path === undefined) return { ok: true, value: undefined };
  const raw = resolveMappedPath(item, path);
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, reason: `字段 ${path} 必须是有限数字` };
  }
  return { ok: true, value: raw };
}

function mapCandidate(item: unknown, output: McpOutput): CandidatePart<SearchCandidate> {
  if (!isRecord(item)) return { ok: false, reason: "候选必须是对象" };
  const ref = mappedRef(resolveMappedPath(item, output.ref));
  if (ref === undefined) {
    return { ok: false, reason: `字段 ${output.ref} 不是有效的公开网页引用` };
  }
  const text = mappedText(resolveMappedPath(item, output.text));
  if (text === undefined) {
    return { ok: false, reason: `字段 ${output.text} 必须是字符串` };
  }
  const score = mappedScore(item, output.score);
  if (!score.ok) return score;
  const candidate: SearchCandidate = { ref, text };
  if (score.value !== undefined) candidate.score = score.value;
  return { ok: true, value: candidate };
}

function rootBilling(output: McpOutput, root: unknown): unknown {
  if (output.billing === undefined) return undefined;
  return resolveMappedPath(root, output.billing);
}

function firstItemBilling(output: McpOutput, items: unknown): unknown {
  if (output.billing === undefined || !Array.isArray(items)) return undefined;
  for (const item of items) {
    const value = resolveMappedPath(item, output.billing);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** 计费字段兼容响应级与逐条位置：优先读取结构化结果根字段，其次取条目首个值。 */
export function extractMcpBilling(
  settings: McpSearchSourceSettings,
  structuredContent: unknown,
  items?: unknown,
): unknown {
  const root = rootBilling(settings.output, structuredContent);
  return root !== undefined ? root : firstItemBilling(settings.output, items);
}

/** 失败工具结果也可能携带费用；根字段缺失时回退读取配置的 items 条目字段。 */
export function extractMcpFailureBilling(
  settings: McpSearchSourceSettings,
  structuredContent: unknown,
): unknown {
  const root = rootBilling(settings.output, structuredContent);
  if (root !== undefined) return root;
  const items = resolveMappedPath(structuredContent, settings.output.items);
  return firstItemBilling(settings.output, items);
}

/** 严格校验结构化结果；任一候选非法均使整源失败，不吞成空数组。 */
export function mapMcpOutput(
  settings: McpSearchSourceSettings,
  structuredContent: unknown,
): McpMappingResult {
  if (!isRecord(structuredContent)) {
    return { ok: false, reason: "缺少 structuredContent 对象" };
  }
  const items = resolveMappedPath(structuredContent, settings.output.items);
  if (!Array.isArray(items)) {
    return { ok: false, reason: `字段 ${settings.output.items} 必须是数组` };
  }
  const results: SearchCandidate[] = [];
  for (const item of items) {
    const mapped = mapCandidate(item, settings.output);
    if (!mapped.ok) return { ok: false, reason: mapped.reason };
    results.push(mapped.value);
  }
  const billing = extractMcpBilling(settings, structuredContent, items);
  const value: McpMappedOutput = { results };
  if (billing !== undefined) value.billing = billing;
  return { ok: true, value };
}
