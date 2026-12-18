import type { Logger } from "../logger.js";
import { isAbortLikeError, startTimeout } from "../utils/timeout.js";
import { availableEngineSample, invalidSearchOutcome, splitList } from "./service-helpers.js";
import type { SearxngScope } from "../engines/searxng-policy.js";
import type { SearchFailure, SearchParams } from "./service-types.js";

/** `/config` 快照；探测由配置的 SearXNG 适配器实例在本次请求内完成。 */
export interface SearxngConfigSnapshot extends SearxngScope {
  categories: Set<string>;
  /** 生成快照的实例标识（用于未知类别提示的源名）。 */
  sourceLabel?: string;
}

interface RawEngine {
  name?: string;
  enabled?: boolean;
  categories?: unknown;
}

interface RawConfig {
  engines?: RawEngine[];
  categories?: unknown;
}

function isNamedEngine(engine: RawEngine): boolean {
  return typeof engine.name === "string" && engine.name.length > 0;
}

function addEnabledEngine(
  engines: Set<string>,
  engineCategories: Map<string, string[]>,
  engine: RawEngine,
): void {
  if (!isNamedEngine(engine)) return;
  if (!engine.enabled) return;
  const name = engine.name!;
  engines.add(name);
  if (!Array.isArray(engine.categories)) return;
  engineCategories.set(
    name,
    engine.categories.filter((category): category is string => typeof category === "string"),
  );
}

function parseDeclaredCategories(raw: unknown): Set<string> {
  const categories = new Set<string>();
  if (!Array.isArray(raw)) return categories;
  for (const item of raw) {
    if (typeof item === "string" && item.length > 0) categories.add(item);
  }
  return categories;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseConfigSnapshot(data: unknown, sourceLabel?: string): SearxngConfigSnapshot | undefined {
  if (!isRecord(data)) return undefined;
  const raw: RawConfig = {
    engines: Array.isArray(data.engines) ? (data.engines as RawEngine[]) : [],
    categories: data.categories,
  };
  const engines = new Set<string>();
  const engineCategories = new Map<string, string[]>();
  const engineList = raw.engines ?? [];
  const hasEngineList = engineList.some(isNamedEngine);
  for (const engine of engineList) addEnabledEngine(engines, engineCategories, engine);
  return {
    engines,
    categories: parseDeclaredCategories(raw.categories),
    engineCategories,
    hasEngineList,
    ...(sourceLabel ? { sourceLabel } : {}),
  };
}

export type SearxngConfigProbeOutcome =
  | { kind: "ok"; config: SearxngConfigSnapshot }
  | { kind: "timeout" }
  | { kind: "unavailable" };

/**
 * 探测单个 SearXNG 实例的 `/config`。
 *
 * - 传输/协议/HTTP 失败返回 unavailable，按当次可用信息继续；
 * - 本次调用期限到达或外部取消返回 timeout，由适配器按本次终态处理；
 * - 不保留跨请求缓存，多实例各自探测，实例之间互不共享。
 */
function probeTimedOut(signal: AbortSignal, timeout: ReturnType<typeof startTimeout>): boolean {
  return signal.aborted || timeout.timedOut();
}

type ConfigTextRead =
  | { kind: "ok"; text: string }
  | { kind: "timeout" }
  | { kind: "unavailable" };

function probeErrorOutcome(
  signal: AbortSignal,
  timeout: ReturnType<typeof startTimeout>,
  err: unknown,
): ConfigTextRead {
  return probeTimedOut(signal, timeout) || isAbortLikeError(err)
    ? { kind: "timeout" }
    : { kind: "unavailable" };
}

async function discardConfigResponse(
  res: Response,
  signal: AbortSignal,
  timeout: ReturnType<typeof startTimeout>,
): Promise<ConfigTextRead> {
  await res.body?.cancel().catch(() => {});
  return probeTimedOut(signal, timeout)
    ? { kind: "timeout" }
    : { kind: "unavailable" };
}

async function readSuccessfulConfig(
  res: Response,
  signal: AbortSignal,
  timeout: ReturnType<typeof startTimeout>,
): Promise<ConfigTextRead> {
  const text = await res.text();
  if (probeTimedOut(signal, timeout)) return { kind: "timeout" };
  return { kind: "ok", text };
}

async function readConfigText(
  baseUrl: string,
  signal: AbortSignal,
  combined: AbortSignal,
  timeout: ReturnType<typeof startTimeout>,
): Promise<ConfigTextRead> {
  try {
    const res = await fetch(`${baseUrl}/config`, { signal: combined });
    if (!res.ok) return await discardConfigResponse(res, signal, timeout);
    return await readSuccessfulConfig(res, signal, timeout);
  } catch (err) {
    return probeErrorOutcome(signal, timeout, err);
  }
}

function parseProbeText(text: string, sourceLabel?: string): SearxngConfigProbeOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: "unavailable" };
  }
  const config = parseConfigSnapshot(raw, sourceLabel);
  return config ? { kind: "ok", config } : { kind: "unavailable" };
}

export async function probeSearxngConfig(
  baseUrl: string,
  signal: AbortSignal,
  timeoutMs: number,
  sourceLabel?: string,
): Promise<SearxngConfigProbeOutcome> {
  if (signal.aborted) return { kind: "timeout" };
  const timeout = startTimeout(timeoutMs);
  const combined = AbortSignal.any([signal, timeout.signal]);
  try {
    const read = await readConfigText(baseUrl, signal, combined, timeout);
    if (read.kind !== "ok") return read;
    return parseProbeText(read.text, sourceLabel);
  } finally {
    timeout.dispose();
  }
}

/** 兼容旧调用的单次探测包装；不跨请求缓存。 */
export function createSearxngConfigLoader(
  searxngUrl: string,
  logger: Logger,
): (signal: AbortSignal) => Promise<SearxngConfigSnapshot | undefined> {
  const baseUrl = searxngUrl.replace(/\/+$/, "");
  return async (signal: AbortSignal): Promise<SearxngConfigSnapshot | undefined> => {
    const outcome = await probeSearxngConfig(baseUrl, signal, 3000);
    if (outcome.kind === "ok") return outcome.config;
    if (outcome.kind === "timeout") logger.debug("enabled engines fetch failed: timeout");
    return undefined;
  };
}

/** 校验显式 `engines` 是否可用（复用当次 `/config` 快照，不额外发请求）。 */
export function validateExplicitFilters(
  params: SearchParams,
  config: SearxngConfigSnapshot | undefined,
): SearchFailure | undefined {
  if (!config) return undefined;
  const engines = splitList(params.engines);
  if (engines.length === 0) return undefined;
  if (!config.hasEngineList && config.engines.size === 0) return undefined;
  if (engines.some((engine) => config.engines.has(engine))) return undefined;
  const available = availableEngineSample(config.engines) || "无";
  return invalidSearchOutcome(
    `指定引擎不可用：${engines.join(", ")}。当前可用：${available}`,
  );
}

/**
 * 未在 SearXNG `/config` 或网关 provider 中声明的类别：照常搜索，只在结果末尾提示。
 */
function knownCategorySet(
  config: SearxngConfigSnapshot,
  gatewayCategories: ReadonlySet<string> | undefined,
): Set<string> {
  const known = new Set([...config.categories].map((category) => category.toLowerCase()));
  for (const category of gatewayCategories ?? []) known.add(category.toLowerCase());
  return known;
}

function unknownCategories(
  params: SearchParams,
  known: ReadonlySet<string>,
): string[] {
  return splitList(params.categories).filter((category) => !known.has(category.toLowerCase()));
}

export function unknownCategoryNote(
  params: SearchParams,
  config: SearxngConfigSnapshot | undefined,
  gatewayCategories: ReadonlySet<string> | undefined,
  sourceLabel?: string,
): string | undefined {
  if (!config || config.categories.size === 0) return undefined;
  const unknown = unknownCategories(params, knownCategorySet(config, gatewayCategories));
  if (unknown.length === 0) return undefined;
  const label = sourceLabel ?? config.sourceLabel ?? "searxng";
  return `> 注：类别 ${unknown.join(", ")} 未被 ${label} 声明，已按普通搜索处理；若为扩展类别，请先安装对应扩展。`;
}

/** 显式过滤（engines/categories）且 0 结果时的提示。 */
export function zeroResultFilterNote(params: SearchParams): string | undefined {
  const parts: string[] = [];
  const engines = splitList(params.engines);
  const categories = splitList(params.categories);
  if (engines.length > 0) parts.push(`engines=${engines.join(",")}`);
  if (categories.length > 0) parts.push(`categories=${categories.join(",")}`);
  if (parts.length === 0) return undefined;
  return `> 注：已按 ${parts.join(" / ")} 过滤；0 结果可能是该来源未启用或无匹配。`;
}
