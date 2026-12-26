import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { BrowserPool } from "./browser/pool.js";
import { BrowserTools } from "./browser/tools.js";
import { ssrfOf, type Secrets, type Settings } from "./settings/index.js";
import { fetchAdList, isAdListStale, startAdListScheduler } from "./filter/adlist.js";
import { buildDomainFilter, type DomainFilter } from "./filter/domain-filter.js";
import { createFlareSolverrClient, type FlareSolverrClient } from "./fetch/flaresolverr.js";
import { createFetchProviderRegistry } from "./fetch/plugins/index.js";
import type { FetchProviderRegistry } from "./fetch/plugins/registry.js";
import { createFetchService } from "./fetch/service.js";
import type {
  FetchOutcome,
  FetchParams,
  FetchResolveOutcome,
  FetchResolveParams,
} from "./fetch/service.js";
import type { FetchStore, StoredFileRef } from "./fetch/store.js";
import { classifyFetchTarget, formatFetchObjectText } from "./fetch/target.js";
import { parseRef } from "./engines/ref.js";
import { ExtensionLoader, type LoadedExtensions } from "./extensions/loader.js";
import type { ObjectPlugin } from "./extensions/objects.js";
import { createAdapterRuntime, type AdapterRuntime } from "./extensions/runtime.js";
import {
  createBrowserPool,
  createFetchStoreRuntime,
  createReverseImageFiles,
  extensionRuntimeResources,
  filesBaseUrl,
  probeEmbeddingProvider,
  type FetchStoreRuntime,
} from "./extensions/runtime-resources.js";
import { createExtensionServices } from "./extensions/services.js";
import { setExternalEngineProviders } from "./engines/registry.js";
import {
  capabilityErrorMessage,
  searchCapabilityCatalog,
} from "./capabilities/tool.js";
import { getHealth, type SemanticHealth } from "./health.js";
import type { Logger } from "./logger.js";
import { createGatewayPythonBridge } from "./python/bridge.js";
import { registerPythonTool } from "./python/mcp.js";
import { createPythonSession } from "./python/session.js";
import { createRuntimeSearchService } from "./search/runtime-service.js";
import { publicCandidate } from "./search/clean.js";
import { createSearchPageStore, type SearchPageStore } from "./search/page-store.js";
import { paginationFooter } from "./search/pagination.js";
import { renderSelectedResults } from "./search/render.js";
import type { SearchOutcome, SearchResultCandidate } from "./search/service-types.js";
import { closeSharedSourceState, sharedSourceState } from "./sources/runtime.js";
import { searchScopeSchema } from "./search/object-scope.js";
import type { EmbeddingProvider } from "./search/embedding/provider.js";
import { ErrorCodes, withCode } from "./utils/errors.js";
import { collectSecretStrings, redactString } from "./utils/redact.js";
import { mcpSessionContext } from "./utils/session-context.js";
import { MAX_TIMER_DELAY_MS } from "./utils/timeout.js";
import { GATEWAY_VERSION } from "./version.js";

export { GATEWAY_VERSION };

/** 进程启动时间：health.uptimeSec 按进程计算，而不是按 MCP 会话。 */
const PROCESS_STARTED_AT = Date.now();

/**
 * 当前 HTTP 请求的客户端断开信号。MCP SDK 的 extra.signal 只响应协议级
 * notifications/cancelled；把 Node 层的连接关闭也桥接到正式搜索的取消信号。
 */
const clientRequestSignal = new AsyncLocalStorage<AbortSignal | undefined>();

function toolSignal(protocolSignal: AbortSignal): AbortSignal {
  const httpSignal = clientRequestSignal.getStore();
  return httpSignal ? AbortSignal.any([protocolSignal, httpSignal]) : protocolSignal;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SEARCH_RESULT_FIELDS = [
  "ref",
  "title",
  "url",
  "text",
  "sources",
  "engines",
  "score",
  "published_at",
  "range",
  "version",
  "key",
  "image_url",
  "thumbnail_url",
  "resolution",
  "image_format",
  "image_source",
] as const;

const SEARCH_LIST_EXAMPLES = { engines: "exa", categories: "general" } as const;

function searchListSchema(label: "engines" | "categories") {
  const item = z
    .string(`${label} 的每一项必须是字符串`)
    .refine((value) => value.trim().length > 0, `${label} 的每一项不能为空`)
    .refine((value) => !value.includes(","), `${label} 的每一项不能包含逗号`);
  return z
    .array(item, `${label} 必须是字符串数组，例如 ["${SEARCH_LIST_EXAMPLES[label]}"]`)
    .min(1, `${label} 至少包含一项`);
}

function searchInputError(issue: { code: string; keys?: readonly string[] }): string | undefined {
  if (issue.code !== "unrecognized_keys" || !issue.keys?.includes("num_results")) {
    return undefined;
  }
  return 'num_results 已更名为 limit，请改用 {"limit": 5}';
}

const searchInputSchema = z.strictObject(
  {
    query: z
      .string()
      .optional()
      .describe("搜索关键词；翻页时填搜索 ID。以图搜图时可直接给图片 URL（http/https）或 file@ 引用，与 image_path 二选一"),
    page: z.number().int().positive().optional()
      .describe("从 1 开始的页码。翻页只传 query（搜索 ID）和 page（可另传 fields），沿用首次搜索的每页条数，不重新请求来源。"),
    timeout_ms: z
      .number()
      .int()
      .positive()
      .max(MAX_TIMER_DELAY_MS)
      .optional()
      .describe("本次搜索的总时间预算（毫秒），默认使用网关配置。超时后返回已完成的结果。"),
    image_path: z
      .string()
      .optional()
      .describe("以图搜图：网关可读取的本地图片路径，无需预先调用 publish()，与 query 里的图片 URL / file@ 引用二选一；需配合 search_capabilities（tool=\"search\"）中无需关键词的以图搜图类别；仅 publish 启用且实际选中需要公网图床的源时发布"),
    language: z.string().optional().describe("语言代码，如 en/zh-CN，省略时使用源默认值"),
    safesearch: z.enum(["0", "1", "2"]).optional().describe("安全搜索：0 无/1 中/2 严"),
    categories: searchListSchema("categories")
      .optional()
      .describe("搜索类别数组，使用 search_capabilities 返回的 capability.category 或“源标识:类别”"),
    engines: searchListSchema("engines")
      .optional()
      .describe("显式源标识数组，使用 search_capabilities 返回的 sourceId（支持具名子源）"),
    scope: searchScopeSchema
      .optional()
      .describe("限定在该对象内搜索；依赖已加载且该类型声明 searchable:true 的对象插件，不支持、版本不符或选源冲突时拒绝且不回退全局搜索"),
    match: z.enum(["fuzzy"]).optional().describe("可选匹配模式：fuzzy 按能力目录近似匹配 engines/categories 并自动生成安全的查询变体；省略时保持精确"),
    variants: z.array(z.string().refine((v) => v.trim().length > 0, "不能为空")).max(3).optional().describe("可选额外查询变体（最多 3 个非空字符串），与原 query 去重后真实多次检索并统一融合/计费/limit"),
    min_score: z.number().min(0).max(1).optional().describe("最低相关度分数 0-1"),
    limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("每页条数，超过 search.max_results_cap 时截断；翻页沿用首次页宽"),
    recall_limit: z.number().int().min(1).max(1000).optional()
      .describe("单个搜索源的召回目标，省略时使用源默认行为；是否可调及实际数量取决于源能力"),
    fanout: z
      .number()
      .int()
      .min(1)
      .max(4)
      .optional()
      .describe("轮换批次宽度：每批同时查询的 rotating 源数量（默认 1；无结果/不可用时自动静默降级换下一批，不影响常驻/兜底）"),
    fields: z
      .array(z.enum(SEARCH_RESULT_FIELDS))
      .min(1)
      .optional()
      .describe(
        "可选非空字段列表，仅用于最终展示，不发送给来源/上游，不影响排序、去重与分页快照；未传时保持默认 Markdown。可选字段：" +
        SEARCH_RESULT_FIELDS.join(","),
      ),
  },
  { error: searchInputError },
);

/** 按字段展示成功页：只用公开投影行渲染，附加分页页尾与结构化警告。 */
function selectedFieldsText<Result extends SearchResultCandidate>(
  result: SearchOutcome<Result>,
  fields: readonly string[],
): string {
  const { pagination } = result;
  const offset = pagination ? (pagination.page - 1) * pagination.page_size : 0;
  const rows = (result.results ?? []).map((row) => ({ ...publicCandidate(row) }));
  const selected = [...new Set(fields)];
  const sections: string[] = [];
  const body = renderSelectedResults(rows, selected, offset);
  if (body) sections.push(body);
  const warnings = result.warnings ?? [];
  if (warnings.length > 0) sections.push(warnings.map((note) => `> ${note}`).join("\n>\n"));
  if (pagination) sections.push(paginationFooter(pagination));
  return sections.join("\n\n");
}

/** 日志脱敏：擦除密钥值、常见凭据形态与本地绝对路径前缀。 */
function sanitizeLogText(text: string, secretValues: readonly string[], root: string): string {
  const out = redactString(text, secretValues);
  return root.length > 1 && out.includes(root) ? out.split(root).join(".") : out;
}

/** 对外/向上抛出的脱敏错误：消息与 stack 均擦除密钥值与宿主根路径。 */
function sanitizedError(
  error: unknown,
  secretValues: readonly string[],
  root: string,
  prefix = "",
): Error {
  const safe = new Error(`${prefix}${sanitizeLogText(errorText(error), secretValues, root)}`);
  if (safe.stack) safe.stack = sanitizeLogText(safe.stack, secretValues, root);
  return safe;
}

/**
 * 去掉终端转义序列（playwright / locator 报错里常带 \u001b[2m 等着色码），
 * 避免把 ANSI 污染写进 agent 上下文。仅用于 browser_* 返回值包装。
 */
export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

const searchCapabilitySchema = z
  .object({
    category: z.string(),
    requiresQuery: z.boolean(),
    description: z.string().optional(),
    aliases: z.array(z.string()).optional(),
    examples: z.array(z.string()).optional(),
  })
  .strict();

const fetchCapabilitySchema = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    aliases: z.array(z.string()).optional(),
    examples: z.array(z.string()).optional(),
  })
  .strict();

const objectCapabilitySchema = z
  .object({
    type: z.string(),
    searchable: z.boolean(),
    aliases: z.array(z.string()).optional(),
    description: z.string().optional(),
    refSyntax: z.string().optional(),
    examples: z.array(z.string()).optional(),
  })
  .strict();

const capabilityResultSchema = z.union([
  z
    .object({
      tool: z.literal("search"),
      sourceId: z.string(),
      displayName: z.string(),
      description: z.string().optional(),
      available: z.boolean(),
      capability: searchCapabilitySchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("fetch"),
      sourceId: z.string(),
      displayName: z.string(),
      description: z.string().optional(),
      available: z.boolean(),
      capability: fetchCapabilitySchema,
    })
    .strict(),
  z
    .object({
      tool: z.literal("object"),
      sourceId: z.string(),
      displayName: z.string(),
      description: z.string().optional(),
      available: z.boolean(),
      capability: objectCapabilitySchema,
    })
    .strict(),
]);

const capabilityOutputSchema = z
  .object({
    page: z.number().int().min(1),
    page_size: z.number().int().min(1).max(50),
    total: z.number().int().nonnegative(),
    total_pages: z.number().int().min(1),
    results: z.array(capabilityResultSchema),
  })
  .strict();

// 浏览器池全局单例（跨 MCP 会话共享，避免每个 session 各开浏览器进程）
let sharedBrowserPool: BrowserPool | null = null;

function getBrowserPool(settings: Settings, secrets: Secrets, logger: Logger): BrowserPool {
  if (!sharedBrowserPool) {
    sharedBrowserPool = createBrowserPool(settings, secrets, logger);
  }
  return sharedBrowserPool;
}

// FlareSolverr 客户端全局单例：其信号量保护的是进程内的 FlareSolverr/Chromium。
// 必须跨 MCP 会话共享，否则聚合并发会变成 N × max_concurrent，Chromium 内存线性放大。
let sharedFlareSolverrClient: FlareSolverrClient | null = null;

function getFlareSolverrClient(settings: Settings): FlareSolverrClient {
  if (!sharedFlareSolverrClient) {
    sharedFlareSolverrClient = createFlareSolverrClient({
      flaresolverr: settings.flaresolverr,
      ssrf: ssrfOf(settings.fetch),
    });
  }
  return sharedFlareSolverrClient;
}

// fetch 产物存储全局单例（跨 MCP 会话共享；落盘目录与配额是进程级资源）
let sharedFetchStoreRuntime: FetchStoreRuntime | null = null;

export function getFetchStore(settings: Settings, logger: Logger): FetchStore {
  if (!sharedFetchStoreRuntime) {
    sharedFetchStoreRuntime = createFetchStoreRuntime(settings, logger);
  }
  return sharedFetchStoreRuntime.store;
}

// ---- 第三方扩展：进程级单例 ----
// `createServer` 每个 MCP 会话都会调用；缓存 Promise 避免重复 import 同一插件文件。
interface SharedExtensions {
  registry: FetchProviderRegistry;
  objects: LoadedExtensions["objects"];
  adapters: AdapterRuntime;
}

interface SharedExtensionsRuntime {
  extensions: Promise<SharedExtensions>;
  close: () => void;
}

let sharedExtensionsRuntime: SharedExtensionsRuntime | null = null;

interface ExtensionResources {
  semantic: SemanticRuntime;
  browserPool: BrowserPool;
  fetchStore: FetchStore;
}

function getExtensions(
  settings: Settings,
  secrets: Secrets,
  logger: Logger,
  resources: ExtensionResources,
): Promise<SharedExtensions> {
  if (!sharedExtensionsRuntime) {
    const root = process.cwd();
    const secretValues = collectSecretStrings(secrets);
    const services = createExtensionServices(
      root,
      settings.plugin_cache,
      logger,
      extensionRuntimeResources({
        settings,
        provider: resources.semantic.provider,
        dim: resources.semantic.dim,
        pool: resources.browserPool,
        store: resources.fetchStore,
      }),
    );
    const loader = new ExtensionLoader(root, {
      services,
      reverseImage: settings.search.reverse_image,
      extensionConfig: settings.extensions,
      extensionSecrets: secrets.extensions,
    });
    const runtime: SharedExtensionsRuntime = {
      close: () => services.close(),
      extensions: loader
        .scan()
        .then((loaded) => {
          for (const error of loaded.errors) {
            logger.warn(
              `扩展 ${error.id} 加载失败：${sanitizeLogText(error.error, secretValues, root)}`,
            );
          }
          if (sharedExtensionsRuntime === runtime) setExternalEngineProviders(loaded.engines);
          logger.info(
            `第三方扩展已加载：fetch ${loaded.fetch.length} 个，engine ${loaded.engines.length} 个，对象 ${loaded.objects.size} 个`,
          );
          const registry = createFetchProviderRegistry(loaded.fetch);
          return {
            registry,
            objects: loaded.objects,
            adapters: createAdapterRuntime({ root, loader, fetchRegistry: registry }),
          };
        })
        .catch((err) => {
          // 扩展整体加载失败：清理本轮服务与外部 overlay，重置单例以便下一次重试。
          const failure = sanitizedError(err, secretValues, root, "第三方扩展加载失败：");
          if (sharedExtensionsRuntime === runtime) {
            sharedExtensionsRuntime = null;
            setExternalEngineProviders([]);
            services.close();
          }
          logger.warn(failure.message);
          throw failure;
        }),
    };
    sharedExtensionsRuntime = runtime;
  }
  return sharedExtensionsRuntime.extensions;
}

// ---- 广告过滤器 / adlist 调度器：进程级单例 ----
// 调度器只能有一个；过滤器由所有会话共享，刷新时只替换引用、不重建 searchService。
let sharedDomainFilter: DomainFilter | null = null;
let adListInit: Promise<void> | null = null;
let stopAdListScheduler: (() => void) | null = null;

function rebuildDomainFilter(adFilter: Settings["ad_filter"], logger: Logger): DomainFilter {
  sharedDomainFilter = buildDomainFilter(
    adFilter.enabled,
    adFilter.level,
    adFilter.extra_domains,
    adFilter.hosts_file,
    adFilter.allowlist,
  );
  if (sharedDomainFilter.enabled) {
    logger.info(`广告过滤已启用: level=${adFilter.level} 域名数=${sharedDomainFilter.count}`);
  } else {
    logger.info("广告过滤未启用 (off 或 hosts 文件缺失)");
  }
  return sharedDomainFilter;
}

/**
 * 进程级 adlist 运行时：立即用磁盘上已有的 hosts 构建过滤器并启动定期刷新；
 * 过期/缺失时的下载放到后台，**绝不阻塞 MCP 会话初始化**。
 * （慢网下 2.3MB hosts 下载曾把 initialize 拖到 30–60s，触发客户端连接超时。）
 * 由 createServer 的首次调用触发；后续会话复用同一份调度器与过滤器。
 */
function startAdListRuntime(adFilter: Settings["ad_filter"], logger: Logger): void {
  // 先用现有文件（可能为空）建过滤器，保证首个会话能立刻搜索。
  getDomainFilter(adFilter, logger);

  if (!stopAdListScheduler) {
    stopAdListScheduler = startAdListScheduler(adFilter, logger, () => {
      rebuildDomainFilter(adFilter, logger);
    });
  }

  if (adListInit) return;
  if (!adFilter.auto_update || !adFilter.enabled || adFilter.level === "off") return;
  if (!isAdListStale(adFilter)) return;

  adListInit = fetchAdList(adFilter)
    .then((ok) => {
      if (ok) {
        logger.info(`adlist 已更新: ${basename(adFilter.hosts_file)}`);
        rebuildDomainFilter(adFilter, logger);
      } else {
        logger.warn("adlist 拉取失败，使用本地/空列表");
      }
    })
    .catch((err) => {
      adListInit = null; // 异常才允许下一次会话重试；失败（返回 false）不重试，避免反复阻塞
      logger.warn(`adlist 拉取异常: ${sanitizeLogText(errorText(err), [], process.cwd())}`);
    });
}

/** 每次搜索时现取当前过滤器：adlist 刷新后所有会话立即看到新值。 */
function getDomainFilter(adFilter: Settings["ad_filter"], logger: Logger): DomainFilter {
  return sharedDomainFilter ?? rebuildDomainFilter(adFilter, logger);
}

/**
 * 进程退出时统一释放进程级资源。由 index.ts 的 shutdown 调用；
 * MCP 会话内不再各自注册 SIGTERM/SIGINT 或启动调度器。
 */
function closeExtensionsRuntime(): void {
  const runtime = sharedExtensionsRuntime;
  sharedExtensionsRuntime = null;
  setExternalEngineProviders([]);
  runtime?.close();
}

function closeSharedFetchStore(): void {
  const runtime = sharedFetchStoreRuntime;
  sharedFetchStoreRuntime = null;
  runtime?.close();
}

const pageStores = new Map<string, SearchPageStore>();

function sharedPageStore(root: string): SearchPageStore {
  let store = pageStores.get(root);
  if (!store) {
    store = createSearchPageStore(root);
    pageStores.set(root, store);
  }
  return store;
}

export async function closeGatewayRuntime(): Promise<void> {
  if (stopAdListScheduler) {
    stopAdListScheduler();
    stopAdListScheduler = null;
  }
  adListInit = null;
  sharedDomainFilter = null;
  closeSharedSourceState();
  for (const store of pageStores.values()) store.close();
  pageStores.clear();
  closeExtensionsRuntime();
  sharedSemantic = null;
  closeSharedFetchStore();
  sharedFlareSolverrClient = null;
  const pool = sharedBrowserPool;
  sharedBrowserPool = null;
  if (pool) await pool.closeAll();
}

// 向量计算客户端跨 MCP 会话共享；开启重排不需要打开历史语料库。
interface SemanticRuntime {
  provider: EmbeddingProvider | null;
  dim: number;
}

/**
 * 语义层健康快照：MCP `health` 与 HTTP `/health` 共用同一口径，
 * 避免两个入口对 embedding 状态给出相反结论。
 */
export function semanticHealthSnapshot(
  settings: Settings,
  semantic: SemanticRuntime | null,
): SemanticHealth | undefined {
  if (!semantic) return undefined;
  return {
    embeddingUp: semantic.provider !== null,
    model: settings.embedding.model || undefined,
    dim: semantic.dim || undefined,
  };
}

let sharedSemantic: Promise<SemanticRuntime> | null = null;

async function createEmbeddingRuntime(
  embedding: Settings["embedding"],
  apiKey: string,
  logger: Logger,
): Promise<SemanticRuntime> {
  // 无论是否配置 dim，都做一次真实探针：验证可达性 + 维度一致
  const probed = await probeEmbeddingProvider(embedding, apiKey, logger);
  if (probed.dim <= 0) throw new Error(probed.probe.detail ?? "embedding 探针失败");
  logger.info(`embedding 已启用: ${embedding.provider}:${embedding.model} (dim=${probed.dim})`);
  return { provider: probed.provider, dim: probed.dim };
}

async function initSemantic(settings: Settings, secrets: Secrets, logger: Logger): Promise<SemanticRuntime> {
  const embedding = settings.embedding;
  if (!embedding.enabled || !embedding.model) return { provider: null, dim: 0 };
  try {
    return await createEmbeddingRuntime(embedding, secrets.embedding.api_key, logger);
  } catch (err) {
    const detail = sanitizeLogText(errorText(err), collectSecretStrings(secrets), process.cwd());
    logger.warn(`embedding 探针失败，已禁用语义重排: ${detail}`);
    return { provider: null, dim: 0 };
  }
}

function getSemanticRuntime(settings: Settings, secrets: Secrets, logger: Logger): Promise<SemanticRuntime> {
  if (!sharedSemantic) sharedSemantic = initSemantic(settings, secrets, logger);
  return sharedSemantic;
}

/** 网关运行期服务装配：server 与本地 Python 宿主共用同一份装配逻辑。 */
export async function createGatewayServices(
  settings: Settings,
  secrets: Secrets,
  logger: Logger,
) {
  // 进程级资源：只初始化一次，所有 MCP 会话共享。
  // adlist 过滤器同步就绪、下载在后台进行，不让慢网阻塞会话初始化（见 startAdListRuntime）。
  startAdListRuntime(settings.ad_filter, logger);
  const semantic = await getSemanticRuntime(settings, secrets, logger);
  const browserPool = getBrowserPool(settings, secrets, logger);
  const fetchStore = getFetchStore(settings, logger);
  const flareSolverr = getFlareSolverrClient(settings);
  const extensions = await getExtensions(settings, secrets, logger, { semantic, browserPool, fetchStore });
  // 来源状态按安装根共享：HTTP /mcp、本地 Python 宿主与搜索/抓取服务看到同一份配额与游标。
  const sourceState = sharedSourceState(settings, process.cwd());

  // searchService / fetchService 仍按会话持有；
  // 但广告过滤器通过进程级 getter 现取，fetch 共享进程级 FlareSolverr 闸门。
  const searchOptions = {
    pageStore: sharedPageStore(process.cwd()),
    domainFilter: () => getDomainFilter(settings.ad_filter, logger),
    embeddingProvider: semantic.provider,
    objectPlugins: extensions.objects,
    files: createReverseImageFiles(fetchStore, settings.search.reverse_image.local_max_bytes),
    sourceState,
  };
  const searchService = createRuntimeSearchService(settings, secrets, logger, searchOptions);
  const fetchDeps = {
    fetch: settings.fetch,
    flaresolverr: settings.flaresolverr,
    browser: settings.browser,
    files_base_url: filesBaseUrl(settings.gateway),
    plugins: { registry: extensions.registry, objects: extensions.objects },
    native: { settings, secrets, state: sourceState },
  };
  const fetchService = createFetchService(
    fetchDeps,
    logger,
    browserPool,
    fetchStore,
    flareSolverr,
  );
  return { semantic, browserPool, fetchStore, extensions, searchService, fetchService, sourceState };
}

/** 仅 MCP 文本在还有下一段/实际来源时附元信息；正文本身保持纯切片。 */
export function fetchContinuationText(result: {
  ok: boolean;
  text: string;
  source?: string;
  next_offset?: number | null;
  truncated?: boolean;
}): string {
  if (!result.ok) return result.text;
  const notes: string[] = [];
  if (typeof result.source === "string" && result.source.length > 0) {
    notes.push(`来源：${result.source}`);
  }
  if (typeof result.next_offset === "number") {
    notes.push(`…（内容已截断，下一段 offset=${result.next_offset}）`);
  }
  return notes.length === 0 ? result.text : `${result.text}\n\n${notes.join("\n\n")}`;
}

const OBJECT_FETCH_PARAMS = ["offset", "max_chars", "render", "source"] as const;

type FetchFailureResult = {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
};

function fetchFailureResult(code: string, message: string): FetchFailureResult {
  return { content: [{ type: "text" as const, text: withCode(code, message) }], isError: true };
}

function invalidFetchTargetMessage(
  failure: Extract<ReturnType<typeof classifyFetchTarget>, { ok: false }>,
): string {
  if (failure.reason === "empty") return "target 不能为空：需要 http/https URL 或对象引用";
  if (failure.reason === "unsupported-protocol") {
    return `仅支持 http/https URL 或对象引用（不支持协议：${failure.protocol ?? "未知"}）`;
  }
  return "target 不是合法 http/https URL 或对象引用";
}

function objectParamConflictMessage(
  target: string,
  args: Partial<Record<(typeof OBJECT_FETCH_PARAMS)[number], unknown>>,
): string | undefined {
  const names = OBJECT_FETCH_PARAMS.filter((name) => args[name] !== undefined);
  if (names.length === 0) return undefined;
  const parsed = parseRef(target);
  if (!parsed) return undefined;
  if (parsed.pluginId === "web") {
    const blocked = names.filter((name) => name === "source" || name === "render");
    if (blocked.length === 0) return undefined;
    return `对象引用只支持读取，不接受 URL 抓取参数：${blocked.join("、")}；web@ 始终使用内置 Web 抓取，不能指定 source/render`;
  }
  return `对象引用只支持读取，不接受 URL 抓取参数：${names.join("、")}`;
}

function formatResolvedFetchText(outcome: FetchResolveOutcome): string {
  const body = outcome.ok ? formatFetchObjectText(outcome) : outcome.text;
  return fetchContinuationText({ ...outcome, text: body });
}

function resolveFetchParams(
  target: string,
  args: { offset?: number; max_chars?: number },
  signal: AbortSignal,
): FetchResolveParams {
  if (parseRef(target)?.pluginId !== "web") return { signal };
  const params: FetchResolveParams = { signal };
  if (args.offset !== undefined) params.offset = args.offset;
  if (args.max_chars !== undefined) params.maxChars = args.max_chars;
  return params;
}

function urlFetchParams(
  target: string,
  args: {
    offset?: number;
    max_chars?: number;
    render?: "auto" | "always" | "never";
    source?: string;
  },
  signal: AbortSignal,
): FetchParams {
  const params: FetchParams = {
    signal,
    url: target,
    maxChars: args.max_chars,
    render: args.render,
    source: args.source,
  };
  if (args.offset !== undefined) params.offset = args.offset;
  return params;
}

function fetchResultContent(result: FetchOutcome): FetchFailureResult {
  const content: Array<{ type: "text"; text: string }> = [
    { type: "text", text: fetchContinuationText(result) },
  ];
  if (result.errorCounts) {
    const summary = Object.entries(result.errorCounts).map(([code, count]) => `${code} × ${count}`);
    content.push({ type: "text", text: `抓取回退成功：${summary.join("、")}` });
  }
  return { content, isError: !result.ok };
}

export async function createServer(settings: Settings, secrets: Secrets, logger: Logger): Promise<McpServer> {
  const server = new McpServer(
    {
      name: "agent-search-gateway",
      version: GATEWAY_VERSION,
    },
    {
      capabilities: { tools: {} },
    },
  );

  const services = await createGatewayServices(settings, secrets, logger);
  const { semantic, browserPool, extensions, searchService, fetchService, sourceState } = services;
  const root = process.cwd();
  const pythonSession = createPythonSession(root, root, (cwd) =>
    createGatewayPythonBridge({ settings, secrets, logger, services, cwd }),
  );
  server.server.onclose = () => {
    void pythonSession.close().catch(() => undefined);
  };

  const browserTools = new BrowserTools(browserPool, {
    browser: settings.browser,
    ssrf: ssrfOf(settings.fetch),
  });

  server.registerTool(
    "health",
    {
      description:
        "检查网关和已配置后端的连通性，返回包含状态、延迟和错误信息的 JSON。无参数。",
    },
    async () => {
      const report = await getHealth(
        {
          search: settings.search,
          flaresolverr: settings.flaresolverr,
          embedding: settings.embedding,
        },
        PROCESS_STARTED_AT,
        semanticHealthSnapshot(settings, semantic),
      );
      logger.debug(
        `health probe: searxng=${report.searxng?.status ?? "unconfigured"} flaresolverr=${report.flaresolverr.status}`,
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(report, null, 2) }] };
    },
  );

  server.registerTool(
    "search_capabilities",
    {
      description: `查询本地搜索源、抓取能力和对象类型，支持模糊、精确和正则匹配。返回匹配总数 total 和当前页 results，每条含 sourceId、available 和 capability。

示例：{"query":"图片","tool":"search"}

关键词搜索图片使用 images 类别；使用已有图片查找相似内容或出处时，查询“以图搜图”，使用 search_by_image 类别。object 仅列当前宿主已加载插件声明的对象类型（不扫描未加载插件）；web@ / file@ 引用不依赖对象目录，可直接用 fetch 读取。`,
      inputSchema: {
        query: z
          .string()
          .max(256)
          .optional()
          .describe("查询词，留空时列出目录中的能力"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("每页条数，1-50，默认 10"),
        page: z
          .number()
          .int()
          .min(1)
          .default(1)
          .describe("从 1 开始的页码；省略为第 1 页，先筛选匹配排序去重后分页，空目录第 1 页可读，越界报错"),
        tool: z
          .enum(["search", "fetch", "object"])
          .optional()
          .describe("限定能力目录：search 搜索源，fetch 抓取源与通用抓取能力，object 只列本地已加载插件声明的对象类型（web@ / file@ 可直接 fetch；仓库发现与安装由 Python 的 discover(repository=True) 和 install(record) 提供）；省略时全部检索"),
        match: z
          .enum(["regex", "exact", "fuzzy"])
          .optional()
          .describe("匹配方式：fuzzy 模糊（默认，可用业务别名和自然语言，支持可选向量服务）、exact 精确、regex 正则"),
      },
      outputSchema: capabilityOutputSchema,
      annotations: {
        title: "查询能力目录",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: !!settings.embedding.discovery && !!semantic.provider,
      },
    },
    async (args, { signal }) => {
      try {
        const { structuredContent, text } = await searchCapabilityCatalog({
          embeddingProvider: settings.embedding.discovery ? semantic.provider : null,
          signal: toolSignal(signal),
          settings,
          secrets,
          logger,
          fetchProviders: extensions.registry.list(),
          objectPlugins: extensions.objects,
          sourceState,
          query: args.query,
          limit: args.limit,
          page: args.page,
          tool: args.tool,
          match: args.match,
        });
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { ...structuredContent },
        };
      } catch (error) {
        return {
          content: [{ type: "text" as const, text: capabilityErrorMessage(error) }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "search",
    {
      description:
        `搜索网页及其他资源。普通搜索直接传 query，网关自动选择搜索来源。

示例：{"query":"Python 教程"}

翻页：将返回的搜索 ID 填入 query，例如 {"query":"上次返回的搜索 ID","page":2}。结果保留 7 天，不传 page 始终执行新搜索。

按需字段展示：传 fields（非空数组，可选项见参数说明），例如 {"query":"Python 教程","fields":["ref","title","url"]}；仅影响最终展示，可与 page 组合，不传时保持默认 Markdown。

需要指定来源或类别时，先查 search_capabilities，将 sourceId 填入 engines 数组、capability.category 填入 categories 数组。`,
      inputSchema: searchInputSchema,
    },
    async (args, { signal }) => {
      const result = await searchService.search({
        signal: toolSignal(signal),
        query: args.query ?? "",
        page: args.page,
        ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
        imagePath: args.image_path,
        language: args.language,
        safeSearch: args.safesearch,
        categories: args.categories?.join(","),
        engines: args.engines?.join(","),
        scope: args.scope,
        match: args.match,
        variants: args.variants,
        fanout: args.fanout,
        minScore: args.min_score,
        numResults: args.limit,
        recallLimit: args.recall_limit,
      });
      const text = result.ok && args.fields
        ? selectedFieldsText(result, args.fields)
        : result.text;
      return {
        content: [{ type: "text" as const, text }],
        isError: !result.ok,
      };
    },
  );

  server.registerTool(
    "fetch",
    {
      description:
        "读取网页正文、接口数据或文件。默认自动匹配抓取来源，必要时自动渲染 JavaScript 页面。\n\n" +
        '示例：{"target":"https://example.com"}\n\n' +
        "target 也可传搜索结果返回的对象引用（如 web@https://…、file@… 或适配器 ref）；web@ 始终使用内置 Web 抓取，不接受 source/render 覆盖，并支持 max_chars 与 offset。\n\n" +
        "续读长文：首段结果末尾会给出下一段 offset，例如 " +
        '{"target":"https://example.com","max_chars":650,"offset":650}。' +
        "offset 从 0 起按 Unicode 码点定位当次 URL 返回文本；页面更新可能移动位置，不保存游标或分页状态。\n\n" +
        "成功结果标明实际使用的来源；普通 URL 与 web@ 支持 max_chars/offset，其余对象引用不接受续读参数。\n\n" +
        "HTML 转为 Markdown，PDF 提取正文，纯文本及 JSON 等直接返回，二进制文件返回本地路径和下载链接。\n\n" +
        '指定 source="builtin:web" 可绕过插件，强制使用内置抓取。',
      inputSchema: z.strictObject({
        target: z
          .string()
          .describe("要读取的 http/https URL，或搜索结果返回的对象引用（web@…、file@…、适配器 ref）"),
        offset: z
          .number()
          .int()
          .min(0)
          .max(Number.MAX_SAFE_INTEGER)
          .optional()
          .describe(
            "普通 URL 与 web@ 从 0 开始的 Unicode 码点偏移，用于续读同一 URL 的返回文本；省略为 0。示例：{\"offset\":650}。页面更新可能移动位置",
          ),
        max_chars: z
          .number()
          .int()
          .positive()
          .max(200000)
          .optional()
          .describe("普通 URL 与 web@ 输出 markdown 最大字符数（上限 200000）；续读时配合 offset 使用；其余对象引用不接受此参数"),
        render: z
          .enum(["auto", "always", "never"])
          .optional()
          .describe(
            "普通 URL 的浏览器渲染策略：auto（默认，正文为空/疑似 JS 时自动升级）、always（强制渲染）、never（不渲染）；对象引用不接受此参数",
          ),
        source: z
          .string()
          .refine((value) => value.trim().length > 0, "不能为空")
          .optional()
          .describe(
            "仅普通 URL 可用的优先 sourceId；未知、禁用或不匹配时报 FETCH_SOURCE_INVALID。指定 builtin:web 则只用内置抓取；对象引用不接受 source，web@ 始终使用内置 Web 抓取。",
          ),
      }),
    },
    async (args, { signal }) => {
      const classified = classifyFetchTarget(args.target);
      if (!classified.ok) {
        return fetchFailureResult(ErrorCodes.FETCH_INVALID_URL, invalidFetchTargetMessage(classified));
      }
      if (classified.kind === "ref") {
        const conflict = objectParamConflictMessage(classified.target, args);
        if (conflict !== undefined) {
          return fetchFailureResult(ErrorCodes.FETCH_PARAM_INVALID, conflict);
        }
        const resolved: FetchResolveOutcome = await fetchService.resolve(
          classified.target,
          resolveFetchParams(classified.target, args, signal),
        );
        return {
          content: [{
            type: "text" as const,
            text: formatResolvedFetchText(resolved),
          }],
          isError: !resolved.ok,
        };
      }
      const result: FetchOutcome = await fetchService.fetch(
        urlFetchParams(classified.target, args, signal),
      );
      return fetchResultContent(result);
    },
  );

  // ---- browser_* 工具（agent 交互，透明转发到内嵌 playwright） ----
  const browserResultContent = (r: Awaited<ReturnType<BrowserTools["snapshot"]>>) => {
    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
    if (r.screenshot) {
      content.push({ type: "image", data: r.screenshot.base64, mimeType: r.screenshot.mimeType });
    }
    if (r.error) {
      content.push({ type: "text" as const, text: `错误：${stripAnsi(r.error)}` });
      return { content, isError: true };
    }
    if (r.text) {
      content.push({ type: "text" as const, text: stripAnsi(r.text) });
    }
    return { content };
  };

  if (browserPool.enabled) {
    server.registerTool(
      "browser_navigate",
      {
        description: '打开网页，返回页面无障碍树快照。\n参数示例：{ url: "https://example.com" }',
        inputSchema: { url: z.string().url().describe("要打开的 URL") },
      },
      async (args) => browserResultContent(await browserTools.navigate(args.url)),
    );

    server.registerTool(
      "browser_snapshot",
      {
        description: '返回当前页面或指定区域的无障碍树快照。\n参数示例（? 表示可选）：{ target?: "main" }',
        inputSchema: { target: z.string().optional().describe("CSS 选择器，限定快照范围") },
      },
      async (args) => browserResultContent(await browserTools.snapshot(args.target)),
    );

    server.registerTool(
      "browser_take_screenshot",
      {
        description: "截取当前页面，返回 Base64 编码的图片。无参数。",
        inputSchema: {},
      },
      async () => browserResultContent(await browserTools.takeScreenshot()),
    );

    server.registerTool(
      "browser_click",
      {
        description: '点击页面元素，返回点击后的无障碍树快照。\n参数示例：{ target: "button[type=submit]" }',
        inputSchema: { target: z.string().describe("要点击的元素 CSS 选择器") },
      },
      async (args) => browserResultContent(await browserTools.click(args.target)),
    );

    server.registerTool(
      "browser_type",
      {
        description: '填写输入框，返回输入后的无障碍树快照。\n参数示例：{ target: "input[name=q]", text: "Python" }',
        inputSchema: {
          target: z.string().describe("输入框 CSS 选择器"),
          text: z.string().describe("要输入的文本"),
        },
      },
      async (args) => browserResultContent(await browserTools.type(args.target, args.text)),
    );

    server.registerTool(
      "browser_scroll",
      {
        description: '滚动页面，返回滚动后的无障碍树快照。\n参数示例：{ direction: "down" }',
        inputSchema: { direction: z.enum(["up", "down", "top", "bottom"]).describe("滚动方向") },
      },
      async (args) => browserResultContent(await browserTools.scroll(args.direction)),
    );

    server.registerTool(
      "browser_find",
      {
        description: '在当前页面的无障碍树中查找文本，返回匹配片段。\n参数示例：{ text: "安装说明" }',
        inputSchema: { text: z.string().describe("要搜索的文本") },
      },
      async (args) => browserResultContent(await browserTools.find(args.text)),
    );

    server.registerTool(
      "browser_close",
      {
        description: "关闭当前浏览器会话页面。无参数。",
        inputSchema: {},
      },
      async () => browserResultContent(await browserTools.close()),
    );
  }

  registerPythonTool(server, pythonSession, toolSignal);
  return server;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastSeenAt: number;
  /**
   * 打开中的 GET /mcp SSE 流数量（SDK 每会话只允许一条，实际是 0/1）。
   * 客户端不调工具时唯一的存活信号就是这条长连接，>0 时不能参与空闲清扫。
   */
  openStreams: number;
}

/**
 * session 空闲过期：客户端崩溃/断连不发 DELETE 时回收 transport +
 * 浏览器上下文，防 sessions Map 无限增长。客户端正常重连会重新
 * initialize，不受影响。
 *
 * 注意「活动」包括 GET /mcp 的 SSE 长连接：客户端可能挂流一整小时
 * 不发任何 POST，只按 lastSeenAt 判断会把它当成殭尸会话删掉。
 */
const SESSION_IDLE_TTL_MS = 60 * 60 * 1000; // 1 小时无活动
const SESSION_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 每 5 分钟扫一次

function isInitializeRequest(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    "method" in body &&
    (body as { method?: unknown }).method === "initialize"
  );
}

/** POST body 上限（MCP 请求都很小，1MB 足够；防超大 body 打满内存） */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * readJsonBody 的失败原因：调用方据此选择 HTTP 状态码与 JSON-RPC 错误码。
 * 内部类型，不对外暴露（startHttpServer / createServer 签名不变）。
 */
type BodyReadErrorKind = "invalid_json" | "too_large" | "read_error";

class BodyReadError extends Error {
  readonly kind: BodyReadErrorKind;

  constructor(kind: BodyReadErrorKind, message: string) {
    super(message);
    this.name = "BodyReadError";
    this.kind = kind;
  }
}

function readJsonBody(req: import("node:http").IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    // 'end' 之后 'close' 也会触发，用它区分「已被读取失败」与「客户端中途断开」。
    let settled = false;

    const fail = (err: BodyReadError): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (c) => {
      if (settled) return;
      received += (c as Buffer).byteLength;
      if (received > MAX_BODY_BYTES) {
        // 不再累积；暂停读取，让调用方先回 413 再结束连接（直接 destroy 会让响应写不出去）。
        req.pause();
        fail(new BodyReadError("too_large", `request body exceeds ${MAX_BODY_BYTES} bytes`));
        return;
      }
      chunks.push(c as Buffer);
    });
    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf-8");
      if (!raw) {
        settled = true;
        resolve(undefined);
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        settled = true;
        resolve(parsed);
      } catch {
        fail(new BodyReadError("invalid_json", "invalid JSON body"));
      }
    });
    req.on("error", (err) => {
      fail(new BodyReadError("read_error", err instanceof Error ? err.message : String(err)));
    });
    // 客户端未发完 body 就断开（典型：Content-Length 大于实际发送量）时不会再触发 end，
    // 必须在这里收尾，否则 Promise 永不落定、请求悬挂。
    req.on("aborted", () => {
      fail(new BodyReadError("read_error", "request aborted before body end"));
    });
    req.on("close", () => {
      if (!settled && !req.complete) {
        fail(new BodyReadError("read_error", "request closed before body end"));
      }
    });
  });
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

interface HttpRuntime {
  settings: Settings;
  secrets: Secrets;
  logger: Logger;
  createMcpServer: (settings: Settings, secrets: Secrets, logger: Logger) => Promise<McpServer>;
  sessions: Map<string, Session>;
  releaseBrowserSession: (sessionId: string) => void;
}

function parseRequestUrl(req: IncomingMessage): URL {
  return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
}

function isHealthRequest(req: IncomingMessage, url: URL): boolean {
  return req.method === "GET" && url.pathname === "/health";
}

function isFilesRequest(req: IncomingMessage, url: URL, settings: Settings): boolean {
  return settings.fetch.files_route && req.method === "GET" && url.pathname.startsWith("/files/");
}

function isUnauthorized(req: IncomingMessage, secrets: Secrets): boolean {
  return Boolean(secrets.gateway.token) && req.headers.authorization !== `Bearer ${secrets.gateway.token}`;
}

async function handleHealthRequest(runtime: HttpRuntime, res: ServerResponse): Promise<void> {
  const { settings, secrets, logger } = runtime;
  // 语义层是进程级单例：首次 /health 会触发一次探针，之后直接复用结果。
  // 这样探针与 MCP health 看到同一份 embedding 状态，不会一边 up 一边 down。
  const semantic = await getSemanticRuntime(settings, secrets, logger);
  const report = await getHealth(
    { search: settings.search, flaresolverr: settings.flaresolverr, embedding: settings.embedding },
    PROCESS_STARTED_AT,
    semanticHealthSnapshot(settings, semantic),
  );
  writeJson(res, 200, report);
}

const ACTIVE_FILE_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/xml",
  "text/xml",
  "text/javascript",
  "application/javascript",
]);

function isActiveFileType(contentType: string): boolean {
  const base = contentType.split(";", 1)[0]!.trim().toLowerCase();
  return ACTIVE_FILE_TYPES.has(base) || base.endsWith("+xml") || base.endsWith("+html");
}

function fileDisposition(contentType: string, filename: string): string {
  const kind = isActiveFileType(contentType) ? "attachment" : "inline";
  return `${kind}; filename="${filename}"`;
}

function fileIdOf(url: URL): string | undefined {
  try {
    return decodeURIComponent(url.pathname.slice("/files/".length));
  } catch {
    return undefined;
  }
}

function errorCodeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "EIO";
}

function writeFileHeaders(res: ServerResponse, ref: StoredFileRef): void {
  res.writeHead(200, {
    "Content-Type": ref.contentType,
    "Content-Length": String(ref.size),
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Content-Disposition": fileDisposition(ref.contentType, `${ref.id}${ref.ext}`),
  });
}

function handleFilesRequest(url: URL, res: ServerResponse, runtime: HttpRuntime): void {
  const { settings, logger } = runtime;
  const id = fileIdOf(url);
  const store = getFetchStore(settings, logger);
  const ref = id ? store.get(id) : undefined;
  if (!id || !ref) {
    writeJson(res, 404, { error: "not found" });
    return;
  }
  let stream: ReturnType<FetchStore["openReadStream"]>;
  try {
    stream = store.openReadStream(id);
  } catch (err) {
    logger.warn(`/files 读取失败: ${id} (${errorCodeOf(err)})`);
    writeJson(res, 500, { error: "read error" });
    return;
  }
  if (!stream) {
    writeJson(res, 404, { error: "not found" });
    return;
  }
  writeFileHeaders(res, ref);
  res.once("close", () => {
    if (!res.writableEnded) stream.destroy();
  });
  stream.on("error", (err) => {
    logger.warn(`/files 读取失败: ${id} (${errorCodeOf(err)})`);
    stream.destroy();
    if (!res.headersSent) writeJson(res, 500, { error: "read error" });
    else res.end();
  });
  stream.pipe(res);
}

function handleBodyReadError(
  req: IncomingMessage,
  res: ServerResponse,
  logger: Logger,
  err: unknown,
): void {
  const kind = err instanceof BodyReadError ? err.kind : "read_error";
  if (kind === "too_large") {
    writeJson(
      res,
      413,
      { jsonrpc: "2.0", error: { code: -32600, message: "Request body too large" }, id: null },
      { Connection: "close" },
    );
    // 继续读出并丢弃剩余数据：直接把 socket 掐掉会让客户端在读到 413 前遇到 RST。
    // 不累积到内存，仅排空；卡住的连接由 requestTimeout 兜底。
    req.resume();
    return;
  }
  if (kind === "invalid_json") {
    writeJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error" },
      id: null,
    });
    return;
  }
  logger.warn(`read request body failed: ${err instanceof Error ? err.message : String(err)}`);
  writeJson(res, 400, {
    jsonrpc: "2.0",
    error: { code: -32600, message: "Bad Request: cannot read request body" },
    id: null,
  });
}

async function readPostBody(
  req: IncomingMessage,
  res: ServerResponse,
  logger: Logger,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  // 读取失败必须就地回错误并结束：rejection 若继续向上冒泡会被进程级
  // unhandledRejection 吞掉，请求永不返回、socket 泄漏。
  try {
    return { ok: true, body: await readJsonBody(req) };
  } catch (err) {
    handleBodyReadError(req, res, logger, err);
    return { ok: false };
  }
}

function getReusableSession(
  sessions: Map<string, Session>,
  sessionId: string | undefined,
  logger: Logger,
): Session | undefined {
  if (!sessionId) return undefined;
  const session = sessions.get(sessionId);
  if (!session) return undefined;
  session.lastSeenAt = Date.now();
  logger.debug(`reusing session: ${sessionId}`);
  return session;
}

async function createPostSession(runtime: HttpRuntime): Promise<StreamableHTTPServerTransport> {
  const { settings, secrets, logger, sessions, releaseBrowserSession } = runtime;
  const mcpServer = await runtime.createMcpServer(settings, secrets, logger);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (sid) => {
      sessions.set(sid, {
        transport,
        server: mcpServer,
        lastSeenAt: Date.now(),
        openStreams: 0,
      });
      logger.debug(`session initialized: ${sid}`);
    },
  });
  transport.onclose = () => {
    if (transport.sessionId) {
      sessions.delete(transport.sessionId);
      releaseBrowserSession(transport.sessionId);
    }
  };
  await mcpServer.connect(transport);
  return transport;
}

function writeMissingPostSession(res: ServerResponse, sessionId: string | undefined): void {
  // 无有效 session 且非 initialize
  writeJson(res, sessionId ? 404 : 400, {
    jsonrpc: "2.0",
    error: { code: -32000, message: "Bad Request: missing or invalid session" },
    id: null,
  });
}

async function forwardToTransport(
  req: IncomingMessage,
  res: ServerResponse,
  logger: Logger,
  transport: StreamableHTTPServerTransport,
  body: unknown,
  sessionId: string | undefined,
  errorPrefix: string,
): Promise<void> {
  const abort = new AbortController();
  const abortOnClose = (): void => {
    if (!res.writableEnded && !abort.signal.aborted) abort.abort();
  };
  const onResClose = (): void => {
    abortOnClose();
    cleanup();
  };
  const cleanup = (): void => {
    res.off("close", onResClose);
    req.off("aborted", abortOnClose);
  };
  res.once("close", onResClose);
  req.once("aborted", abortOnClose);
  try {
    // 注入 sessionId 到 AsyncLocalStorage：browser_* 工具据此隔离上下文
    await mcpSessionContext.run(sessionId ?? undefined, () =>
      clientRequestSignal.run(abort.signal, () => transport.handleRequest(req, res, body)),
    );
  } catch (err) {
    logger.error(`${errorPrefix}${String(err)}`);
    if (!res.headersSent) {
      writeJson(res, 500, { error: "internal error" });
    }
  }
}

async function handleMcpPost(req: IncomingMessage, res: ServerResponse, runtime: HttpRuntime): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  const parsed = await readPostBody(req, res, runtime.logger);
  if (!parsed.ok) return;
  const reusable = getReusableSession(runtime.sessions, sessionId, runtime.logger);
  let transport: StreamableHTTPServerTransport;
  if (reusable) {
    transport = reusable.transport;
  } else if (isInitializeRequest(parsed.body)) {
    try {
      transport = await createPostSession(runtime);
    } catch (err) {
      const failure = sanitizedError(err, collectSecretStrings(runtime.secrets), process.cwd());
      runtime.logger.error(`创建 MCP 会话失败：${failure.message}`);
      if (!res.headersSent) writeJson(res, 500, { error: "internal error" });
      else if (!res.writableEnded) res.end();
      return;
    }
  } else {
    writeMissingPostSession(res, sessionId);
    return;
  }
  await forwardToTransport(
    req,
    res,
    runtime.logger,
    transport,
    parsed.body,
    sessionId,
    "transport handleRequest failed: ",
  );
}

async function handleMcpGet(req: IncomingMessage, res: ServerResponse, runtime: HttpRuntime): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  const session = sessionId ? runtime.sessions.get(sessionId) : undefined;
  if (!session) {
    // 带 id 但不认识 → 404（会话已失效，规范要求 404）；完全没 id → 400
    writeJson(res, sessionId ? 404 : 400, { error: "invalid or missing session id" });
    return;
  }
  // GET /mcp 就是客户端的长活心跳：开流即视为活动，关流后再给一个
  // 完整 TTL。openStreams > 0 的会话不参与空闲清扫（见下方 sweep）。
  session.lastSeenAt = Date.now();
  session.openStreams += 1;
  res.once("close", () => {
    session.openStreams = Math.max(0, session.openStreams - 1);
    session.lastSeenAt = Date.now();
  });
  await forwardToTransport(
    req,
    res,
    runtime.logger,
    session.transport,
    undefined,
    sessionId,
    "GET /mcp failed: ",
  );
}

async function handleMcpDelete(req: IncomingMessage, res: ServerResponse, runtime: HttpRuntime): Promise<void> {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId) {
    writeJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: missing session id" },
      id: null,
    });
    return;
  }
  const session = runtime.sessions.get(sessionId);
  if (!session) {
    writeJson(res, 404, { error: "session not found" });
    return;
  }
  runtime.sessions.delete(sessionId);
  runtime.releaseBrowserSession(sessionId);
  try {
    await session.transport.close();
  } catch (err) {
    runtime.logger.warn(`error closing session transport: ${String(err)}`);
  }
  runtime.logger.debug(`session deleted: ${sessionId}`);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleMcpRequest(req: IncomingMessage, res: ServerResponse, runtime: HttpRuntime): Promise<void> {
  const method = req.method ?? "GET";
  if (method === "POST") {
    await handleMcpPost(req, res, runtime);
    return;
  }
  if (method === "GET") {
    await handleMcpGet(req, res, runtime);
    return;
  }
  if (method === "DELETE") {
    await handleMcpDelete(req, res, runtime);
    return;
  }
  writeJson(res, 405, { error: "method not allowed" }, { Allow: "GET, POST, DELETE" });
}

function hostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export async function startHttpServer(
  deps: {
    settings: Settings;
    secrets: Secrets;
    logger: Logger;
    /** 测试用：覆盖空闲 TTL / 清扫间隔，默认沿用常量。 */
    sessionIdleTtlMs?: number;
    sessionSweepIntervalMs?: number;
  },
  createMcpServer: (settings: Settings, secrets: Secrets, logger: Logger) => Promise<McpServer>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const { settings, secrets, logger } = deps;
  const idleTtlMs = deps.sessionIdleTtlMs ?? SESSION_IDLE_TTL_MS;
  const sweepIntervalMs = deps.sessionSweepIntervalMs ?? SESSION_SWEEP_INTERVAL_MS;
  const { createServer: createHttp } = await import("node:http");

  const sessions = new Map<string, Session>();
  // session 结束时同步清理对应的浏览器上下文（context/page），防泄漏
  const releaseBrowserSession = (sessionId: string) => {
    const pool = sharedBrowserPool;
    if (!pool) return;
    void mcpSessionContext.run(sessionId, () => pool.closeSession()).catch(() => {});
  };

  const runtime: HttpRuntime = {
    settings,
    secrets,
    logger,
    createMcpServer,
    sessions,
    releaseBrowserSession,
  };

  const httpServer = createHttp(async (req, res) => {
    const url = parseRequestUrl(req);

    // 健康检查端点（不经 MCP）
    if (isHealthRequest(req, url)) {
      await handleHealthRequest(runtime, res);
      return;
    }

    // 产物下载端点（公开：id 是内容 sha256，不可猜；见 ADR-0009）
    if (isFilesRequest(req, url, settings)) {
      handleFilesRequest(url, res, runtime);
      return;
    }

    if (url.pathname !== "/mcp") {
      writeJson(res, 404, { error: "not found" });
      return;
    }

    // 可选 Bearer token 认证
    if (isUnauthorized(req, secrets)) {
      writeJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return;
    }

    await handleMcpRequest(req, res, runtime);
  });

  // 读取超时：requestTimeout 限制「收完整个请求」的时长，headersTimeout 限制头部到达；
  // 这样 Content-Length 大于实际 body / 半开连接不会无限占用 socket。
  // 注意：二者只作用于请求接收阶段，不影响 GET /mcp 的 SSE 长响应。
  httpServer.requestTimeout = 30_000;
  httpServer.headersTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(settings.gateway.port, settings.gateway.host, () => resolve());
  });

  // 空闲 session 清扫：只回收「没有活的 SSE 流」且空闲超过 TTL 的会话。
  // 注意不要在这里 transport.close()：它会把客户端流优雅结束、触发客户端
  // 重连 churn；真正要回收的只是 sessions 这条强引用（以及显式释放的浏览器
  // 上下文），transport/server 图脱离了 Map 就会被 GC。
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [sid, s] of sessions) {
      if (s.openStreams > 0) continue;
      if (now - s.lastSeenAt <= idleTtlMs) continue;
      sessions.delete(sid);
      releaseBrowserSession(sid);
      logger.info(`session expired (idle ${Math.round((now - s.lastSeenAt) / 1000)}s): ${sid}`);
    }
  }, sweepIntervalMs);
  sweep.unref?.();

  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : settings.gateway.port;
  const host = hostForUrl(settings.gateway.host);
  logger.info(`gateway listening on http://${host}:${port}/mcp`);

  return {
    url: `http://${host}:${port}/mcp`,
    close: async () => {
      clearInterval(sweep);
      const closed = new Promise<void>((resolve) => httpServer.close(() => resolve()));
      for (const [, s] of sessions) {
        try {
          await s.transport.close();
        } catch {
          /* ignore */
        }
      }
      sessions.clear();
      httpServer.closeIdleConnections();
      await closed;
    },
  };
}
