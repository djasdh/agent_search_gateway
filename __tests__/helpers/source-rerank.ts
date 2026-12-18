/**
 * 可替换源黑盒重排测试夹具。
 *
 * 目标：同一组候选可以通过「内置 EngineProvider / 真实 V2 搜索插件 / SearXNG 网络夹具」
 * 三种方式注入，走正式搜索服务（createRuntimeSearchService + 路由调度 + 清洗/融合/重排/渲染），
 * 测试只从最终渲染文本与正式 SearchMetrics 观察排序、过滤和数量，而不是断言内部函数被调用。
 *
 * 对外接口（图片代理可直接复用）：
 * - `createSourceRerankFixture(options)`：安装临时插件、替换全局 provider/fetch、构造正式搜索服务；
 *   返回对象包含 `service`、`search()`、`sourceIds`、`pluginIds`、`metrics`、`networkCalls`、`lastMetrics()`、`dispose()`。
 * - `RerankSourceSpec`：`via: "builtin" | "plugin" | "searxng"`，`results` 提供固定成功候选，
 *   `pool` 提供按实际请求量返回的动态候选池；`recall` 声明源召回能力；
 *   `failure` 注入结构化失败；`searxng` 还可传 `searxngFault` 复用现有网络故障夹具。
 *   模拟内置源与真实 V2 插件统一经 `webSearchResult` 生产新的 SearchCandidate + display 展示页；
 *   夹具里的 SearxngResult（如 `img_src` 等 snake_case 字段）只在夹具边界显式映射为 camelCase WebHit；
 *   `searxng` 仍保持 SearXNG 网络原始线格式（SearxngResult JSON）。
 * - `fixture.sourceCalls` / `fixture.lastCall(name)`：观察源 runtime 实际收到的 query 与 options。
 * - `parseRenderedResults(text)`：解析正式渲染 markdown 中的结果顺序、标题、URL、引擎和 score，
 *   同时支持普通文本结果与图片结果。
 * - `renderedResultHeader(text)`：解析顶部 `*N 个结果 ...*` 行，用于断言最终条数与过滤说明。
 */

import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import type {
  EngineProvider,
  GatewaySearchError,
  GatewaySearchResult,
  RecallCapability,
} from "../../src/engines/provider.js";
import {
  resetExternalEngineProvidersForTests,
  setExternalEngineProviders,
} from "../../src/engines/registry.js";
import { extensionsDir, loadExtensions } from "../../src/extensions/loader.js";
import type { DomainFilter } from "../../src/filter/domain-filter.js";
import { Logger } from "../../src/logger.js";
import type { CategoryRoutingPolicy } from "../../src/search/routing.js";
import { createRuntimeSearchService } from "../../src/search/runtime-service.js";
import type { SearchOutcome, SearchParams, SearchService, SearchMetrics } from "../../src/search/service.js";
import type { SearxngResult } from "../../src/search/searxng.js";
import { webSearchResult, type WebHit } from "../../src/engines/web.js";
import type { RerankSettings, Secrets, Settings } from "../../src/settings/index.js";
import {
  buildSearxngFaultResponse,
  hangUntilAbort,
  makeFetchStub,
  type FetchCall,
  type SearxngFaultMode,
} from "./network.js";
import {
  configureWeb,
  deepMerge,
  makeSecrets,
  makeSettings,
  type DeepPartial,
} from "./settings.js";

export type RerankSourceVia = "builtin" | "plugin" | "searxng";
/** 测试夹具沿用 SearXNG 形状的原始候选；内置/插件边界显式映射为 camelCase WebHit。 */
export type RerankCandidate = SearxngResult;

function setHitField<K extends keyof WebHit>(hit: WebHit, key: K, value: WebHit[K] | undefined): void {
  if (value !== undefined) hit[key] = value;
}

/** 夹具边界：把 SearxngResult 形状（含 snake_case 图片字段）显式映射成 WebHit。 */
export function candidateToWebHit(candidate: RerankCandidate): WebHit {
  const hit: WebHit = {};
  setHitField(hit, "url", candidate.url);
  setHitField(hit, "title", candidate.title);
  setHitField(hit, "content", candidate.content);
  setHitField(hit, "engine", candidate.engine);
  if (Array.isArray(candidate.engines)) hit.engines = [...candidate.engines];
  setHitField(hit, "score", candidate.score);
  setHitField(hit, "publishedDate", candidate.publishedDate);
  setHitField(hit, "imgSrc", candidate.img_src);
  setHitField(hit, "thumbnailSrc", candidate.thumbnail_src);
  setHitField(hit, "resolution", candidate.resolution);
  setHitField(hit, "imgFormat", candidate.img_format);
  setHitField(hit, "imgSource", candidate.source);
  return hit;
}

/** 模拟内置源与插件共用的候选页构造：唯一入口为 webSearchResult。 */
export function webSearchResultFromCandidates(
  candidates: readonly RerankCandidate[],
  latencyMs: number,
): Extract<GatewaySearchResult, { ok: true }> {
  return webSearchResult(candidates.map(candidateToWebHit), latencyMs);
}

/** 按请求量同时截断候选与展示项，保持 results/display.items 下标对齐。 */
function sliceSearchPage<T extends Extract<GatewaySearchResult, { ok: true }>>(
  page: T,
  count: number,
): T {
  const display = page.display;
  return {
    ...page,
    results: page.results.slice(0, count),
    ...(display
      ? {
          display: {
            ...display,
            ...(display.items
              ? { items: display.items.slice(0, count) }
              : {}),
          },
        }
      : {}),
  };
}

export interface ObservedSearchOptions {
  categories?: readonly string[];
  recallLimit?: number;
}

export interface ObservedSourceCall {
  query: string;
  options: ObservedSearchOptions;
  /** runtime 收到的 options 是否实际包含 `recallLimit` 键（不是只判断值非空）。 */
  hasRecallLimit: boolean;
}

export interface RerankSourceSpec {
  /**
   * 源短名。`builtin`/`plugin` 源 id 默认为 `gateway.search:<name>`；
   * `searxng` 源固定映射到虚拟源 `searxng`，name 仅用于展示/映射键。
   */
  name: string;
  /** 默认 `builtin`。 */
  via?: RerankSourceVia;
  /** 声明支持的类别，默认 `["general"]`。 */
  categories?: string[];
  displayName?: string;
  /** 成功时返回的固定候选；内置/插件经 webSearchResult 转为新候选页，SearXNG 原样走网络线格式。 */
  results?: RerankCandidate[];
  /**
   * 成功时返回的动态候选池：runtime 收到 `options.recallLimit` 时返回前 N 条
   * （受候选池长度限制）；未传 `recallLimit`（自主召回）时返回完整候选池，不按 limit 控制。
   * 未设置时 `results` 保持原有的固定候选行为。
   */
  pool?: RerankCandidate[];
  /** 源召回能力声明；内置写入 capabilities[].recall，插件写入导出的 capabilities()。 */
  recall?: RecallCapability;
  /** 失败注入；设置后返回 ok:false，忽略 results/pool（searxng 映射成 HTTP/网络失败）。 */
  failure?: GatewaySearchError;
  /** 成功/失败结果的 latencyMs，默认 1。 */
  latencyMs?: number;
  /** 路由策略中的角色；默认 `rotating`。 */
  role?: "resident" | "rotating" | "fallback" | "exclude";
  /** 仅 `via: "searxng"`：复用现有 SearxNG 网络故障夹具（优先于 results/failure）。 */
  searxngFault?: SearxngFaultMode;
}

export interface SourceRerankFixtureOptions {
  sources: RerankSourceSpec[];
  /** 路由类别，默认 `general`。 */
  category?: string;
  /** 默认请求参数。 */
  query?: string;
  numResults?: number;
  /** 重排配置便捷覆盖（与 settings 合并，settings 优先）。 */
  rerank?: DeepPartial<RerankSettings>;
  /** gateway.yaml 等效配置覆盖（经 makeSettings 补齐默认值）。 */
  settings?: DeepPartial<Settings>;
  /** secrets.yaml 等效覆盖（经 makeSecrets 补齐默认值）。 */
  secrets?: DeepPartial<Secrets>;
  /** 直接提供正式域名过滤器；缺省按 blockedHosts 构造。 */
  domainFilter?: DomainFilter;
  /** 构造启用域名过滤、屏蔽这些主机（含子域）的 DomainFilter。 */
  blockedHosts?: string[];
  /** 覆盖自动生成的类别路由策略（数组整体替换语义）；`fanout` 默认覆盖全部源。 */
  categoryPolicy?: Partial<CategoryRoutingPolicy>;
  /** 轮换扇出；默认等于参与源数量（上限 8）。 */
  fanout?: number;
  /** 额外指标回调；夹具自身仍维护 metrics 数组。 */
  metricsSink?: (metrics: SearchMetrics) => void;
}

export interface SourceRerankFixture {
  readonly root: string;
  readonly service: SearchService;
  /** 源短名 → 生效源标识（`gateway.search:<name>` 或 `searxng`）。 */
  readonly sourceIds: Readonly<Record<string, string>>;
  /** 本次夹具通过真实 loadExtensions 装载的 manifest id 列表。 */
  readonly pluginIds: readonly string[];
  readonly metrics: SearchMetrics[];
  readonly networkCalls: readonly FetchCall[];
  /** 每个源短名累计观察到的 runtime 实际入参（含失败/重复调用）。 */
  readonly sourceCalls: Readonly<Record<string, readonly ObservedSourceCall[]>>;
  search(overrides?: Partial<SearchParams>): Promise<SearchOutcome>;
  lastMetrics(): SearchMetrics | undefined;
  /** 指定源（短名或完整源 id）最近一次实际收到的 query/options。 */
  lastCall(sourceName: string): ObservedSourceCall | undefined;
  /** 恢复全局 provider/fetch 并清理临时扩展目录。 */
  dispose(): void;
}

export interface RenderedSearchResult {
  rank: number;
  title: string;
  url?: string;
  imageSrc?: string;
  engines: string[];
  score?: number;
  line: string;
  block: string;
}

export interface RenderedResultHeader {
  count: number;
  skipped?: number;
  latencyMs?: number;
  raw: string;
}

function silentLogger(): Logger {
  const logger = new Logger("error");
  logger.debug = () => {};
  logger.info = () => {};
  logger.warn = () => {};
  logger.error = () => {};
  return logger;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sourceIdOf(spec: RerankSourceSpec): string {
  if ((spec.via ?? "builtin") === "searxng") return "searxng";
  return spec.name.startsWith("gateway.search:") ? spec.name : `gateway.search:${spec.name}`;
}

function sourceNameOf(spec: RerankSourceSpec): string {
  return sourceIdOf(spec).replace(/^gateway\.search:/, "");
}

function requestedPoolCount(
  options: Partial<ObservedSearchOptions> | undefined,
  poolSize: number,
): number {
  const recallLimit = options?.recallLimit;
  if (typeof recallLimit !== "number" || !Number.isFinite(recallLimit)) return poolSize;
  return Math.max(0, Math.min(poolSize, Math.floor(recallLimit)));
}

function responseFor(
  spec: RerankSourceSpec,
  options?: Partial<ObservedSearchOptions>,
): GatewaySearchResult {
  const latencyMs = spec.latencyMs ?? 1;
  if (spec.failure) {
    return { ok: false, error: { ...spec.failure }, latencyMs };
  }
  if (spec.pool) {
    const count = requestedPoolCount(options, spec.pool.length);
    return sliceSearchPage(webSearchResultFromCandidates(spec.pool, latencyMs), count);
  }
  return webSearchResultFromCandidates(spec.results ?? [], latencyMs);
}

function serializeObservedOptions(options: (Partial<ObservedSearchOptions> & { signal?: AbortSignal }) | undefined): {
  options: ObservedSearchOptions;
  hasRecallLimit: boolean;
} {
  const hasRecallLimit =
    options !== undefined && Object.prototype.hasOwnProperty.call(options, "recallLimit");
  if (!options) return { options: {}, hasRecallLimit };
  const { signal: _signal, ...serializable } = options;
  return { options: serializable, hasRecallLimit };
}

function recordObservedCall(
  logPath: string,
  query: string,
  options: (Partial<ObservedSearchOptions> & { signal?: AbortSignal }) | undefined,
): void {
  const observed = serializeObservedOptions(options);
  appendFileSync(
    logPath,
    JSON.stringify({
      query,
      options: observed.options,
      hasRecallLimit: observed.hasRecallLimit,
    }) + "\n",
    "utf8",
  );
}

function readObservedCalls(logPath: string): ObservedSourceCall[] {
  try {
    return readFileSync(logPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as ObservedSourceCall);
  } catch {
    return [];
  }
}

function pluginIdOf(index: number, name: string): string {
  const safe = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 40);
  const id = `rerank-${index}-${safe || "source"}`;
  return id.length >= 3 && id.endsWith("-") ? `${id}x` : id;
}

function pluginDisplayName(spec: RerankSourceSpec): string {
  return spec.displayName ?? `Rerank ${spec.via ?? "builtin"} ${spec.name}`;
}

function pluginPoolHits(spec: RerankSourceSpec): WebHit[] | null {
  return spec.pool ? spec.pool.map(candidateToWebHit) : null;
}

function pluginFixedHits(spec: RerankSourceSpec): WebHit[] {
  return (spec.results ?? []).map(candidateToWebHit);
}

function pluginModuleSource(spec: RerankSourceSpec, callLogPath: string): string {
  const id = sourceIdOf(spec);
  const name = sourceNameOf(spec);
  const categories = spec.categories ?? ["general"];
  const displayName = pluginDisplayName(spec);
  const fixedResponse = responseFor({ ...spec, pool: undefined });
  const webModuleUrl = new URL("../../src/engines/web.ts", import.meta.url).href;
  const poolHits = pluginPoolHits(spec);
  const fixedHits = pluginFixedHits(spec);
  return [
    "import { appendFileSync } from 'node:fs';",
    "import { webSearchResult } from " + JSON.stringify(webModuleUrl) + ";",
    "const CALL_LOG = " + JSON.stringify(callLogPath) + ";",
    "const POOL_HITS = " + JSON.stringify(poolHits) + ";",
    "const FIXED_HITS = " + JSON.stringify(fixedHits) + ";",
    "const FAILURE_RESPONSE = " + JSON.stringify(fixedResponse) + ";",
    "const LATENCY_MS = " + JSON.stringify(spec.latencyMs ?? 1) + ";",
    "const FAILURE = " + JSON.stringify(Boolean(spec.failure)) + ";",
    "const RECALL = " + JSON.stringify(spec.recall ?? null) + ";",
    "const CATEGORIES = " + JSON.stringify(categories) + ";",
    "const recordCall = (query, options) => {",
    "  const hasRecallLimit = Boolean(",
    "    options && typeof options === 'object' && Object.prototype.hasOwnProperty.call(options, 'recallLimit'),",
    "  );",
    "  const { signal: _signal, ...serializable } = options && typeof options === 'object' ? options : {};",
    "  const entry = { query: String(query ?? ''), options: serializable, hasRecallLimit };",
    "  appendFileSync(CALL_LOG, JSON.stringify(entry) + '\\n', 'utf8');",
    "};",
    "const requestedPoolCount = (options) => {",
    "  const recallLimit = options && typeof options === 'object' ? options.recallLimit : undefined;",
    "  if (typeof recallLimit !== 'number' || !Number.isFinite(recallLimit)) return POOL_HITS.length;",
    "  return Math.max(0, Math.min(POOL_HITS.length, Math.floor(recallLimit)));",
    "};",
    "const slicePage = (page, count) => ({",
    "  ...page,",
    "  results: page.results.slice(0, count),",
    "  ...(page.display ? { display: { ...page.display, ...(page.display.items ? { items: page.display.items.slice(0, count) } : {}) } } : {}),",
    "});",
    "const buildResponse = (options) => {",
    "  if (FAILURE) return JSON.parse(JSON.stringify(FAILURE_RESPONSE));",
    "  if (POOL_HITS) {",
    "    const page = webSearchResult(POOL_HITS, LATENCY_MS);",
    "    return slicePage(page, requestedPoolCount(options));",
    "  }",
    "  return webSearchResult(FIXED_HITS, LATENCY_MS);",
    "};",
    "export const engine = {",
    "  id: " + JSON.stringify(id) + ",",
    "  group: 'gateway.search',",
    "  name: " + JSON.stringify(name) + ",",
    "  kind: 'gateway',",
    "  displayName: " + JSON.stringify(displayName) + ",",
    "  capabilities: () => CATEGORIES.map((category) => ({",
    "    category,",
    "    requiresQuery: true,",
    "    ...(RECALL ? { recall: RECALL } : {}),",
    "  })),",
    "  available: () => true,",
    "  enabled: () => true,",
    "  runtime: {",
    "    kind: 'search',",
    "    async search(query, options) {",
    "      recordCall(query, options);",
    "      return buildResponse(options);",
    "    },",
    "  },",
    "};",
    "",
  ].join("\n");
}

function makeBuiltinProvider(spec: RerankSourceSpec, callLogPath: string): EngineProvider {
  const id = sourceIdOf(spec);
  const name = sourceNameOf(spec);
  const categories = spec.categories ?? ["general"];
  const displayName = spec.displayName ?? `Rerank builtin ${spec.name}`;
  return {
    id,
    group: "gateway.search",
    name,
    kind: "gateway",
    displayName,
    capabilities: () =>
      categories.map((category) => ({
        category,
        requiresQuery: true,
        ...(spec.recall ? { recall: spec.recall } : {}),
      })),
    available: () => true,
    enabled: () => true,
    runtime: {
      kind: "search",
      async search(query, options) {
        recordObservedCall(callLogPath, query, options);
        return responseFor(spec, options);
      },
    },
  };
}

/** 构造自动路由策略：所有夹具源进入指定角色，数组顺序即稳定顺序。 */
function buildCategoryPolicy(
  sources: RerankSourceSpec[],
  fanout: number,
): CategoryRoutingPolicy {
  const resident: string[] = [];
  const rotating: string[] = [];
  const fallback: string[] = [];
  const exclude: string[] = [];
  const order: string[] = [];
  for (const source of sources) {
    const id = sourceIdOf(source);
    order.push(id);
    const role = source.role ?? "rotating";
    if (role === "resident") resident.push(id);
    else if (role === "fallback") fallback.push(id);
    else if (role === "exclude") exclude.push(id);
    else rotating.push(id);
  }
  const activeCount = resident.length + rotating.length + fallback.length;
  return {
    mode: "auto",
    resident,
    rotating,
    fallback,
    exclude,
    order,
    fanout: Math.max(1, Math.min(8, Math.max(1, Math.min(fanout, activeCount || 1)))),
  };
}

function failureResponseForSearxng(
  spec: RerankSourceSpec,
  signal: AbortSignal | null,
): Response | Promise<Response> {
  const failure = spec.failure!;
  if (failure.kind === "timeout") return hangUntilAbort(signal);
  if (failure.kind === "network") throw new Error(failure.message);
  if (failure.kind === "invalid") {
    return new Response("<not-json>", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  const status = failure.status ?? (failure.kind === "auth" ? 401 : 500);
  return jsonResponse({ error: failure.message }, status);
}

function decodeEscapedLabel(value: string): string {
  return value.replace(/\\([[\]])/g, "$1");
}

function splitMetaSegments(raw: string): string[] {
  return raw
    .split(" · ")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isScoreSegment(segment: string): boolean {
  return segment.startsWith("score ");
}

function isIgnoredMetaSegment(segment: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(segment) || segment.startsWith("本地缓存");
}

function parseMetaScore(segments: string[]): number | undefined {
  let score: number | undefined;
  for (const segment of segments) {
    if (!isScoreSegment(segment)) continue;
    const value = Number(segment.slice("score ".length));
    if (Number.isFinite(value)) score = value;
  }
  return score;
}

function parseEngineLabels(engineSegment: string | undefined): string[] {
  if (!engineSegment) return [];
  return engineSegment.split("/").map((item) => item.trim()).filter(Boolean);
}

function parseMetaSegments(
  raw: string,
  mode: "text" | "image" = "text",
): { engines: string[]; score?: number } {
  const segments = splitMetaSegments(raw);
  const score = parseMetaScore(segments);
  const body = segments.filter(
    (segment) => !isScoreSegment(segment) && !isIgnoredMetaSegment(segment),
  );
  // 文本结果的引擎标签在首段；图片结果的详情行先渲染分辨率/格式/来源，引擎标签在末尾。
  const engineSegment = mode === "text" ? body[0] : body.at(-1);
  const engines = parseEngineLabels(engineSegment);
  return { engines, ...(score !== undefined ? { score } : {}) };
}

const TEXT_RESULT_PATTERN = /^(\d+)\. \[((?:\\.|[^\]])*)\]\(([^)]*)\)(.*)$/;
const IMAGE_RESULT_PATTERN = /^(\d+)\. !\[((?:\\.|[^\]])*)\]\(([^)]*)\)(.*)$/;

interface ResultBlock {
  first: string;
  blockLines: string[];
  end: number;
}

function collectResultBlock(lines: string[], start: number): ResultBlock {
  const first = lines[start]!;
  let end = start + 1;
  while (end < lines.length && lines[end]!.trim() !== "") end += 1;
  return { first, blockLines: lines.slice(start, end), end };
}

function parseTextBlock(first: string, block: string): RenderedSearchResult | undefined {
  const match = TEXT_RESULT_PATTERN.exec(first);
  if (!match) return undefined;
  const meta = parseMetaSegments(match[4] ?? "");
  return {
    rank: Number(match[1]),
    title: decodeEscapedLabel(match[2] ?? ""),
    url: match[3],
    engines: meta.engines,
    ...(meta.score !== undefined ? { score: meta.score } : {}),
    line: first,
    block,
  };
}

function parseImageDetail(blockLines: string[]): {
  urlMatch: RegExpExecArray | null;
  meta: ReturnType<typeof parseMetaSegments>;
} {
  const detailLine = blockLines.find((line) => line.includes("[来源页](")) ?? "";
  const urlMatch = /\[来源页\]\(([^)]*)\)/.exec(detailLine);
  const metaRaw = detailLine.slice((urlMatch?.index ?? 0) + (urlMatch?.[0].length ?? 0));
  return { urlMatch, meta: parseMetaSegments(metaRaw, "image") };
}

function parseImageBlock(
  first: string,
  blockLines: string[],
  block: string,
): RenderedSearchResult | undefined {
  const match = IMAGE_RESULT_PATTERN.exec(first);
  if (!match) return undefined;
  const { urlMatch, meta } = parseImageDetail(blockLines);
  return {
    rank: Number(match[1]),
    title: decodeEscapedLabel(match[2] ?? ""),
    ...(urlMatch ? { url: urlMatch[1] } : {}),
    imageSrc: match[3],
    engines: meta.engines,
    ...(meta.score !== undefined ? { score: meta.score } : {}),
    line: first,
    block,
  };
}

function parseResultBlock(block: ResultBlock): RenderedSearchResult | undefined {
  const joined = block.blockLines.join("\n");
  return (
    parseTextBlock(block.first, joined) ??
    parseImageBlock(block.first, block.blockLines, joined)
  );
}

/**
 * 解析正式搜索渲染出的 markdown 结果块（普通文本结果与图片结果均支持）。
 * 仅解析 `## 结果` 之后，按 `1. ...` 编号行切块。
 */
export function parseRenderedResults(text: string): RenderedSearchResult[] {
  const lines = text.split(/\r?\n/);
  const results: RenderedSearchResult[] = [];
  let i = 0;
  while (i < lines.length) {
    const first = lines[i]!;
    if (!/^\d+\. /.test(first)) {
      i += 1;
      continue;
    }
    const block = collectResultBlock(lines, i);
    const parsed = parseResultBlock(block);
    if (parsed) results.push(parsed);
    i = parsed ? block.end : i + 1;
  }
  return results;
}

/** 解析渲染顶部 `*N 个结果 · ...*` 行。 */
export function renderedResultHeader(text: string): RenderedResultHeader | undefined {
  const line = text.split(/\r?\n/).find((item) => /^\*.*个结果.*\*$/.test(item.trim()));
  if (!line) return undefined;
  const raw = line.trim();
  const count = /^\*(\d+) 个结果/.exec(raw);
  if (!count) return undefined;
  const skipped = /\(已过滤 (\d+) 条\)/.exec(raw);
  const latency = /· (\d+)ms/.exec(raw);
  return {
    count: Number(count[1]),
    ...(skipped ? { skipped: Number(skipped[1]) } : {}),
    ...(latency ? { latencyMs: Number(latency[1]) } : {}),
    raw,
  };
}

type FetchStub = ReturnType<typeof makeFetchStub>;
type LoadedExtensions = Awaited<ReturnType<typeof loadExtensions>>;

function sourceIdsOf(sources: readonly RerankSourceSpec[]): Record<string, string> {
  const sourceIds: Record<string, string> = {};
  for (const source of sources) {
    sourceIds[source.name] = sourceIdOf(source);
  }
  return sourceIds;
}

function writePluginFixture(
  source: RerankSourceSpec,
  index: number,
  root: string,
  callLogPath: string,
  pluginIds: string[],
): void {
  const pluginId = pluginIdOf(index, source.name);
  pluginIds.push(pluginId);
  const id = sourceIdOf(source);
  const dir = path.join(extensionsDir(root), pluginId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "asg-extension.json"),
    JSON.stringify({
      id: pluginId,
      name: `Rerank Fixture ${source.name}`,
      version: "1.0.0",
      api_version: 2,
      provides: ["search"],
      entry: "index.mjs",
      search_engines: [{ id, name: source.displayName ?? `Rerank plugin ${source.name}` }],
    }),
    "utf8",
  );
  writeFileSync(path.join(dir, "index.mjs"), pluginModuleSource(source, callLogPath), "utf8");
}

// 真实 V2 插件夹具：按现有 data/extensions/<manifest id>/asg-extension.json 布局落盘，
// 再交给正式 loadExtensions 解析/导入/包装，不绕过插件加载链路。
function writePluginFixtures(
  sources: readonly RerankSourceSpec[],
  root: string,
  callLogPaths: readonly string[],
  pluginIds: string[],
): void {
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index]!;
    if ((source.via ?? "builtin") !== "plugin") continue;
    writePluginFixture(source, index, root, callLogPaths[index]!, pluginIds);
  }
}

function pluginLoadError(loaded: LoadedExtensions): Error {
  return new Error(
    `source-rerank 插件夹具加载失败：${loaded.errors
      .map((item) => `${item.id}: ${item.error}`)
      .join("；")}`,
  );
}

async function loadPluginEngines(
  root: string,
  logger: Logger,
  pluginIds: readonly string[],
): Promise<LoadedExtensions> {
  const loaded: LoadedExtensions =
    pluginIds.length > 0
      ? await loadExtensions(root, { logger })
      : { fetch: [], engines: [], objects: new Map(), errors: [] };
  if (loaded.errors.length > 0) throw pluginLoadError(loaded);
  return loaded;
}

function collectBuiltinProviders(
  sources: readonly RerankSourceSpec[],
  callLogPaths: readonly string[],
): EngineProvider[] {
  return sources
    .map((source, index) => ({ source, index }))
    .filter(({ source }) => (source.via ?? "builtin") === "builtin")
    .map(({ source, index }) => makeBuiltinProvider(source, callLogPaths[index]!));
}

function unexpectedNetworkError(url: string): Error {
  return new Error(`source-rerank fixture 未预期的网络请求：${url}`);
}

function searxngConfigResponse(): Response {
  return jsonResponse({
    engines: [{ name: "mock", enabled: true }],
    categories: ["general", "news", "images", "science", "videos", "files"],
  });
}

function searxngSearchResponse(
  spec: RerankSourceSpec,
  parsed: URL,
  init: RequestInit,
): Response | Promise<Response> {
  const query = parsed.searchParams.get("q") ?? "";
  const signal = init.signal ?? null;
  if (spec.searxngFault) {
    return buildSearxngFaultResponse(spec.searxngFault, query, signal);
  }
  if (spec.failure) return failureResponseForSearxng(spec, signal);
  return jsonResponse({
    query,
    results: (spec.results ?? []).map((item) => ({ ...item })),
  });
}

async function searxngFetchResponse(
  spec: RerankSourceSpec,
  parsed: URL,
  init: RequestInit,
  url: string,
): Promise<Response> {
  if (parsed.pathname === "/config") return searxngConfigResponse();
  if (parsed.pathname === "/search") return await searxngSearchResponse(spec, parsed, init);
  throw unexpectedNetworkError(url);
}

async function fixtureFetchResponse(
  spec: RerankSourceSpec | undefined,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const parsed = new URL(url);
  if (!spec) throw unexpectedNetworkError(url);
  if (parsed.origin !== "http://searxng.test") throw unexpectedNetworkError(url);
  return await searxngFetchResponse(spec, parsed, init, url);
}

// 复用现有网络夹具：SearXNG 走 makeFetchStub，其余请求一律显式失败，避免真实外网。
function makeFixtureFetchStub(searxngSpec: RerankSourceSpec | undefined): FetchStub {
  return makeFetchStub((url, init) => fixtureFetchResponse(searxngSpec, url, init));
}

function searchViaOf(source: RerankSourceSpec): RerankSourceVia {
  return source.via ?? "builtin";
}

function findSearxngSpec(sources: readonly RerankSourceSpec[]): RerankSourceSpec | undefined {
  return sources.find((source) => searchViaOf(source) === "searxng");
}

function fixturePolicy(options: SourceRerankFixtureOptions): CategoryRoutingPolicy {
  return {
    ...buildCategoryPolicy(options.sources, options.fanout ?? options.sources.length),
    ...(options.categoryPolicy ?? {}),
  };
}

type FixtureWebSource = { type: "searxng"; url: string; timeout_ms: number };
type FixtureSearchSettings = {
  sources?: Record<string, FixtureWebSource>;
};

const FIXTURE_SEARXNG_URL = "http://searxng.test";

function registerFixtureWeb(settings: Settings): void {
  const search = settings.search as unknown as FixtureSearchSettings;
  search.sources ??= {};
  search.sources.searxng ??= {
    type: "searxng",
    url: FIXTURE_SEARXNG_URL,
    timeout_ms: 5000,
  };
  configureWeb(settings, "fallback");
}

function fixtureBaseSettings(
  category: string,
  policy: CategoryRoutingPolicy,
): DeepPartial<Settings> {
  return {
    rerank: { enabled: true, engine_boost: {} },
    search: {
      max_concurrent: 4,
      source_max_concurrent: 8,
      request_timeout_ms: 1_000,
      routing: {
        default_role: "rotating",
        categories: { [category]: policy },
      },
    } as DeepPartial<Settings["search"]>,
    ad_filter: { enabled: false, level: "off" },
    embedding: { enabled: false },
  } as DeepPartial<Settings>;
}

function mergeFixtureSettings(
  base: DeepPartial<Settings>,
  options: SourceRerankFixtureOptions,
): DeepPartial<Settings> {
  let merged = base;
  if (options.rerank) merged = deepMerge(merged, { rerank: options.rerank });
  if (options.settings) merged = deepMerge(merged, options.settings);
  return merged;
}

function fixtureSettings(options: SourceRerankFixtureOptions, category: string): Settings {
  const hasSearxng = options.sources.some((source) => searchViaOf(source) === "searxng");
  const base = fixtureBaseSettings(category, fixturePolicy(options));
  const settings = makeSettings(mergeFixtureSettings(base, options));
  if (hasSearxng) registerFixtureWeb(settings);
  return settings;
}

function fixtureDomainFilter(options: SourceRerankFixtureOptions): DomainFilter {
  return options.domainFilter ?? buildDomainFilter(options.blockedHosts);
}

function buildDomainFilter(blockedHosts: readonly string[] = []): DomainFilter {
  const blocked = blockedHosts.map((host) => host.toLowerCase());
  return {
    enabled: blocked.length > 0,
    blocked: new Set(blocked),
    allowlist: new Set(),
    count: blocked.length,
  };
}

function fixtureDefaults(options: SourceRerankFixtureOptions): {
  category: string;
  defaultQuery: string;
  defaultNumResults: number | undefined;
} {
  return {
    category: options.category ?? "general",
    defaultQuery: options.query ?? "source rerank",
    defaultNumResults: options.numResults,
  };
}

function collectObservedCalls(
  sources: readonly RerankSourceSpec[],
  callLogPaths: readonly string[],
): Record<string, ObservedSourceCall[]> {
  const result: Record<string, ObservedSourceCall[]> = {};
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index]!;
    result[source.name] = readObservedCalls(callLogPaths[index]!);
  }
  return result;
}

function buildFixtureSearchParams(
  category: string,
  defaultQuery: string,
  defaultNumResults: number | undefined,
  overrides: Partial<SearchParams>,
): SearchParams {
  return {
    query: defaultQuery,
    categories: category,
    ...(defaultNumResults !== undefined ? { numResults: defaultNumResults } : {}),
    ...overrides,
  };
}

function lastObservedCall(
  sources: readonly RerankSourceSpec[],
  callLogPaths: readonly string[],
  sourceName: string,
): ObservedSourceCall | undefined {
  const index = sources.findIndex(
    (source) => source.name === sourceName || sourceIdOf(source) === sourceName,
  );
  if (index < 0) return undefined;
  return readObservedCalls(callLogPaths[index]!).at(-1);
}

function cleanupFixture(
  root: string,
  originalFetch: typeof globalThis.fetch,
  stub: FetchStub | undefined,
): void {
  resetExternalEngineProvidersForTests();
  if (stub && globalThis.fetch === stub.fetch) {
    vi.stubGlobal("fetch", originalFetch);
  }
  rmSync(root, { recursive: true, force: true });
}

function disposeFixture(
  state: { disposed: boolean },
  root: string,
  originalFetch: typeof globalThis.fetch,
  stub: FetchStub | undefined,
): void {
  if (state.disposed) return;
  state.disposed = true;
  cleanupFixture(root, originalFetch, stub);
}

interface FixtureAssemblyInput {
  root: string;
  service: SearchService;
  sourceIds: Record<string, string>;
  pluginIds: string[];
  metrics: SearchMetrics[];
  networkCalls: readonly FetchCall[];
  sources: RerankSourceSpec[];
  callLogPaths: string[];
  category: string;
  defaultQuery: string;
  defaultNumResults: number | undefined;
  originalFetch: typeof globalThis.fetch;
  stub: FetchStub;
  state: { disposed: boolean };
}

function assembleSourceRerankFixture(input: FixtureAssemblyInput): SourceRerankFixture {
  return {
    root: input.root,
    service: input.service,
    sourceIds: input.sourceIds,
    pluginIds: input.pluginIds,
    metrics: input.metrics,
    networkCalls: input.networkCalls,
    get sourceCalls(): Readonly<Record<string, readonly ObservedSourceCall[]>> {
      return collectObservedCalls(input.sources, input.callLogPaths);
    },
    async search(overrides: Partial<SearchParams> = {}): Promise<SearchOutcome> {
      const params = buildFixtureSearchParams(
        input.category,
        input.defaultQuery,
        input.defaultNumResults,
        overrides,
      );
      return await input.service.search(params);
    },
    lastMetrics(): SearchMetrics | undefined {
      return input.metrics.at(-1);
    },
    lastCall(sourceName: string): ObservedSourceCall | undefined {
      return lastObservedCall(input.sources, input.callLogPaths, sourceName);
    },
    dispose(): void {
      disposeFixture(input.state, input.root, input.originalFetch, input.stub);
    },
  };
}

/**
 * 安装夹具。创建后全局 provider/fetch 被替换，测试结束时必须调用 `fixture.dispose()`
 * （或在 afterEach 中 resetExternalEngineProvidersForTests + vi.unstubAllGlobals）。
 */
export async function createSourceRerankFixture(
  options: SourceRerankFixtureOptions,
): Promise<SourceRerankFixture> {
  if (options.sources.length === 0) throw new Error("source-rerank fixture 至少需要一个源");
  const root = mkdtempSync(path.join(tmpdir(), "asg-source-rerank-"));
  const callLogPaths = options.sources.map((_, index) =>
    path.join(root, `source-calls-${index}.jsonl`),
  );
  const originalFetch = globalThis.fetch;
  const logger = silentLogger();
  const sourceIds = sourceIdsOf(options.sources);
  const pluginIds: string[] = [];
  const state = { disposed: false };
  let stub: FetchStub | undefined;

  try {
    writePluginFixtures(options.sources, root, callLogPaths, pluginIds);
    const loaded = await loadPluginEngines(root, logger, pluginIds);
    const builtinProviders = collectBuiltinProviders(options.sources, callLogPaths);
    setExternalEngineProviders([...builtinProviders, ...loaded.engines]);

    stub = makeFixtureFetchStub(findSearxngSpec(options.sources));
    vi.stubGlobal("fetch", stub.fetch);

    const { category, defaultQuery, defaultNumResults } = fixtureDefaults(options);
    const settings = fixtureSettings(options, category);
    const secrets = makeSecrets(options.secrets);
    const metrics: SearchMetrics[] = [];
    const service = createRuntimeSearchService(settings, secrets, logger, {
      domainFilter: fixtureDomainFilter(options),
      metricsSink: (metric) => {
        metrics.push(metric);
        options.metricsSink?.(metric);
      },
    });
    return assembleSourceRerankFixture({
      root,
      service,
      sourceIds,
      pluginIds,
      metrics,
      networkCalls: stub.calls,
      sources: options.sources,
      callLogPaths,
      category,
      defaultQuery,
      defaultNumResults,
      originalFetch,
      stub,
      state,
    });
  } catch (error) {
    cleanupFixture(root, originalFetch, stub);
    throw error;
  }
}
