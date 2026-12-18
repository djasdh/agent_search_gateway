import type { Logger } from "../logger.js";
import { startTimeout } from "../utils/timeout.js";
import { availableEngineSample, invalidSearchOutcome, splitList } from "./service-helpers.js";
import type {
  SearchFailure,
  SearchParams,
  SearxngConfigSnapshot,
} from "./service-types.js";

/** searxng /config 的 enabled 引擎集合缓存时长。 */
const ENABLED_ENGINES_TTL_MS = 60_000;

interface RawEngine {
  name?: string;
  enabled?: boolean;
  categories?: unknown;
}

interface RawConfig {
  engines?: RawEngine[];
  categories?: unknown;
}

interface ConfigTimeout {
  signal: AbortSignal;
  timedOut(): boolean;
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

function parseConfigSnapshot(data: RawConfig): SearxngConfigSnapshot {
  const engines = new Set<string>();
  const engineCategories = new Map<string, string[]>();
  const engineList = data.engines ?? [];
  const hasEngineList = engineList.some(isNamedEngine);
  for (const engine of engineList) addEnabledEngine(engines, engineCategories, engine);
  return {
    engines,
    categories: parseDeclaredCategories(data.categories),
    engineCategories,
    hasEngineList,
  };
}

async function fetchConfigSnapshot(
  searxngUrl: string,
  signal: AbortSignal,
): Promise<SearxngConfigSnapshot> {
  const res = await fetch(`${searxngUrl}/config`, { signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  const text = await res.text();
  return parseConfigSnapshot(JSON.parse(text) as RawConfig);
}

async function probeConfig(
  searxngUrl: string,
  signal: AbortSignal,
  timeout: ConfigTimeout,
  logger: Logger,
): Promise<{ config: SearxngConfigSnapshot; cacheable: boolean } | undefined> {
  try {
    const resSignal = AbortSignal.any([signal, timeout.signal]);
    const config = await fetchConfigSnapshot(searxngUrl, resSignal);
    // 仅缓存成功且未被取消/超时的快照；失败与迟到结果留给下一次请求重新探测。
    const cacheable = !signal.aborted && !timeout.timedOut();
    return { config, cacheable };
  } catch (err) {
    logger.debug(`enabled engines fetch failed: ${String(err)}`);
    return undefined;
  }
}

/** 加载 searxng `/config`（已启用引擎 + 类别声明），短期缓存避免重复打网络。 */
export function createSearxngConfigLoader(
  searxngUrl: string,
  logger: Logger,
): (signal: AbortSignal) => Promise<SearxngConfigSnapshot | undefined> {
  let cached: { at: number; config: SearxngConfigSnapshot } | undefined;
  return async (signal: AbortSignal): Promise<SearxngConfigSnapshot | undefined> => {
    const now = Date.now();
    if (cached && now - cached.at < ENABLED_ENGINES_TTL_MS) return cached.config;
    const timeout = startTimeout(3000);
    try {
      const probed = await probeConfig(searxngUrl, signal, timeout, logger);
      if (!probed) return undefined;
      if (probed.cacheable) cached = { at: now, config: probed.config };
      return probed.config;
    } finally {
      timeout.dispose();
    }
  };
}

/** 校验显式 `engines` 是否可用（复用 `/config` 快照，不额外发请求）。 */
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
 * 未在 searxng `/config` 或网关 provider 中声明的类别：照常搜索，只在结果末尾提示。
 */
export function unknownCategoryNote(
  params: SearchParams,
  config: SearxngConfigSnapshot | undefined,
  gatewayCategories: ReadonlySet<string> | undefined,
): string | undefined {
  if (!config || config.categories.size === 0) return undefined;
  const known = new Set([...config.categories].map((category) => category.toLowerCase()));
  for (const category of gatewayCategories ?? []) known.add(category.toLowerCase());
  const unknown = splitList(params.categories).filter((category) => !known.has(category.toLowerCase()));
  if (unknown.length === 0) return undefined;
  return `> 注：类别 ${unknown.join(", ")} 未被 searxng 声明，已按普通搜索处理；若为扩展类别，请先安装对应扩展。`;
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
