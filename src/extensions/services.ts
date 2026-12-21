import { createHash } from "node:crypto";
import { join } from "node:path";
import type { FetchStore } from "../fetch/store.js";
import { Logger } from "../logger.js";
import { indexStoreAvailable } from "../search/embedding/store.js";
import type { PluginCacheSettings } from "../settings/index.js";
import { abortError, refreshDeadline, registerDeadlineCheck } from "../utils/timeout.js";
import { createCacheRuntime, type CacheRuntime, type PluginCache } from "./cache.js";
import { cacheStoreAvailable, createCacheStore } from "./cache-store.js";
import { storageAccountSchema } from "./config.js";
import { bindFileReader, bindFiles, type PluginFileReader, type PluginFiles } from "./files.js";
import { bindHttp, type PluginHttp } from "./http.js";
import { createMcpService, type McpServiceHost, type PluginMcp } from "./mcp.js";
import type { ExtensionManifest, ExtensionService } from "./manifest.js";
import { bindBrowser, bindFetch, type PageDependencies, type PluginBrowser, type PluginFetch } from "./pages.js";
import type { PluginBackends } from "./paths.js";
import type { ExtensionRuntimeResources } from "./runtime-resources.js";
import type { ServiceSignal } from "./service-signal.js";
import { createIndexRuntime, type IndexRuntime, type PluginIndex } from "./vector-index.js";

/** 三种入口共用的静态私有字段，按 manifest.id 解析；元数据钩子也可以读取。 */
export interface PluginPrivateContext {
  pluginConfig?: Readonly<Record<string, unknown>>;
  pluginSecrets?: Record<string, string>;
  pluginBackends?: PluginBackends;
}

/** 只有这些请求级句柄可以交给插件。 */
export interface PluginServices {
  readonly cache?: PluginCache;
  readonly index?: PluginIndex;
  readonly http?: PluginHttp;
  readonly fetch?: PluginFetch;
  readonly browser?: PluginBrowser;
  readonly files?: PluginFiles;
  readonly mcp?: PluginMcp;
}

export type PluginContext = PluginPrivateContext & PluginServices;

/** 宿主持有的进程级服务，负责绑定作用域和关闭资源。 */
export interface ExtensionServices {
  readonly cache?: Pick<CacheRuntime, "run">;
  readonly index?: Pick<IndexRuntime, "bind">;
  readonly network?: PageDependencies;
  readonly files?: { store: FetchStore; fetch: PageDependencies["fetch"]; filesBaseUrl: string };
  readonly mcp?: McpServiceHost;
  readonly shutdown?: AbortSignal;
  close(): void;
}

function createCacheService(
  root: string,
  settings: PluginCacheSettings,
  logger?: Logger,
): Pick<CacheRuntime, "run" | "close"> | undefined {
  if (!settings.enabled) return;
  let sweep: ReturnType<typeof setInterval> | undefined;
  const cache = createCacheRuntime(() => {
    const store = createCacheStore({
      path: join(root, "data", "plugin-cache.sqlite"),
      maxBytes: settings.max_bytes,
      maxEntries: settings.max_entries,
    });
    const clean = () => {
      try {
        store.gc(Date.now());
      } catch {
        logger?.warn("插件缓存清理失败");
      }
    };
    clean();
    sweep = setInterval(clean, 3_600_000);
    sweep.unref();
    return store;
  });
  return {
    run: cache.run,
    close() {
      clearInterval(sweep);
      try {
        cache.close();
      } catch {
        logger?.warn("插件缓存关闭失败");
      }
    },
  };
}

function optionalIndex(
  root: string,
  { settings, provider, dim }: ExtensionRuntimeResources,
  logger?: Logger,
): IndexRuntime | undefined {
  if (!settings.plugin_index.enabled || !settings.embedding.enabled || !provider) return;
  try {
    if (!indexStoreAvailable(dim)) return;
    return createIndexRuntime({
      path: join(root, "data", "plugin-index.sqlite"),
      provider, dim, embedding: settings.embedding,
    });
  } catch {
    logger?.warn("插件向量索引不可用");
    return undefined;
  }
}

/** 装配借用的网络、浏览器与文件资源。缓存和索引独立开关，均在首次实际操作时开库。 */
export function createExtensionServices(
  root: string,
  settings: PluginCacheSettings,
  logger?: Logger,
  resources?: ExtensionRuntimeResources,
): ExtensionServices {
  const cache = createCacheService(root, settings, logger);
  const shutdown = new AbortController();
  let index: IndexRuntime | undefined;
  let indexProbed = false;
  const network = resources && {
    fetch: resources.settings.fetch, browser: resources.settings.browser,
    pool: resources.pool, logger: logger ?? new Logger("error"),
  };
  const mcp = resources && createMcpService(resources.settings);
  return {
    // 插件声明服务时才检查 SQLite；真正读写时才开库、启动清扫。
    get cache() { return cache && cacheStoreAvailable() ? cache : undefined; },
    get index() {
      if (!resources || shutdown.signal.aborted) return undefined;
      // 每个运行期无论可用与否只探测一次，避免重复加载原生扩展。
      if (!indexProbed) {
        indexProbed = true;
        index = optionalIndex(root, resources, logger);
      }
      return index;
    },
    network,
    files: resources?.store && {
      store: resources.store, fetch: resources.settings.fetch, filesBaseUrl: resources.filesBaseUrl,
    },
    mcp,
    shutdown: shutdown.signal,
    close() {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      cache?.close();
      try {
        index?.close();
      } catch {
        logger?.warn("插件向量索引关闭失败");
      }
    },
  };
}

interface PluginBinding {
  manifest: ExtensionManifest;
  services?: ExtensionServices;
  storageAccount: unknown;
  context: PluginPrivateContext;
  objectPlugins: ReadonlyMap<string, unknown>;
  mcpSources?: readonly string[];
  /** 适配器私有 MCP 来源服务；缺省沿用宿主共享服务。 */
  mcpHost?: McpServiceHost;
}

/** 账户由宿主绑定。没有显式别名时，按生效配置和已解析凭据隔离，落库只用摘要。 */
function storageScope({ manifest, storageAccount, context }: PluginBinding): string {
  const identity = storageAccount === undefined
    ? [manifest.id, "config", context.pluginConfig ?? {}, context.pluginSecrets ?? {}]
    : [manifest.id, "account", storageAccountSchema.parse(storageAccount)];
  const canonical = JSON.stringify(identity, (_, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("无效的配置数值");
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export type PluginInvoker = <T>(
  signal: AbortSignal | undefined,
  run: (services: PluginServices, reader?: PluginFileReader) => T | Promise<T>,
  files?: PluginFileReader,
) => Promise<T>;

/** 合并调用方信号与本次调用生命周期，并让派生信号继承父信号的惰性期限探针。 */
function requestSignal(lifetime: AbortController, parent?: AbortSignal, shutdown?: AbortSignal): AbortSignal {
  const sources = [lifetime.signal];
  if (shutdown) sources.push(shutdown);
  if (parent) sources.push(parent);
  const signal = AbortSignal.any(sources);
  if (parent) registerDeadlineCheck(signal, () => refreshDeadline(parent));
  return signal;
}

function bindNetwork(
  deps: PageDependencies | undefined,
  declared: ReadonlySet<ExtensionService>,
  signal: ServiceSignal,
): PluginServices {
  if (!deps) return {};
  return {
    ...(declared.has("http") && { http: bindHttp(deps.fetch, signal) }),
    ...(declared.has("fetch") && { fetch: bindFetch(deps, signal) }),
    ...(declared.has("browser") && deps.pool?.enabled && { browser: bindBrowser(deps, signal) }),
  };
}

function grantedStorage(host: ExtensionServices | undefined, declared: ReadonlySet<ExtensionService>) {
  return {
    cache: declared.has("cache") ? host?.cache : undefined,
    index: declared.has("index") ? host?.index : undefined,
    files: declared.has("files") ? host?.files : undefined,
  };
}

function grantedMcp(
  host: McpServiceHost | undefined,
  declared: ReadonlySet<ExtensionService>,
  sources?: readonly string[],
): { service: McpServiceHost; allowed: ReadonlySet<string> } | undefined {
  if (!declared.has("mcp") || !host) return undefined;
  return { service: host, allowed: new Set(sources ?? []) };
}

/** 在加载时确定授权，在每次实际调用时绑定取消信号；正常返回也会收回句柄。 */
export function createPluginInvoker(binding: PluginBinding): PluginInvoker {
  const { services, manifest, objectPlugins } = binding;
  const declared = new Set(manifest.services);
  const { cache, index, files } = grantedStorage(services, declared);
  const mcp = grantedMcp(binding.mcpHost ?? services?.mcp, declared, binding.mcpSources);
  const scope = cache || index || files ? storageScope(binding) : "";
  return async (parent, run, input) => {
    const lifetime = new AbortController();
    const signal = requestSignal(lifetime, parent, services?.shutdown);
    refreshDeadline(signal);
    if (signal.aborted) throw abortError();
    // 反图授权只在当前请求内有效，不能随共享加载延长或取得通用文件写权限。
    const reader = input && bindFileReader(input, signal);
    const invoke = (handle?: PluginCache, current: ServiceSignal = signal) => run({
      ...bindNetwork(services?.network, declared, current),
      ...(handle && { cache: handle }),
      ...(index && { index: index.bind(scope, current, objectPlugins) }),
      ...(files && { files: bindFiles(files, scope, current, reader) }),
      ...(mcp && { mcp: mcp.service.bind(mcp.allowed, current) }),
    }, reader);
    try {
      return await (cache ? cache.run(scope, signal, invoke) : invoke());
    } finally {
      lifetime.abort();
    }
  };
}
