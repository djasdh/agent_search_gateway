/**
 * 正式运行期（server 与 bench）共用的扩展基础设施装配。
 *
 * 职责边界：
 * - 只创建/释放运行期资源与扩展服务第四参，不持有 server 的进程级单例；
 * - 反图文件读取按请求授权由 request-plan 包装，这里只提供存储视图；
 * - BrowserPool 自身懒启动，构造不拉起 Chromium；
 * - 所有计时器/浏览器资源必须显式 close，初始化失败路径也走同一释放逻辑。
 */

import { resolve } from "node:path";
import { BrowserPool } from "../browser/pool.js";
import type { EngineProviderContext } from "../engines/provider.js";
import { FetchStore } from "../fetch/store.js";
import type { Logger } from "../logger.js";
import type { GatewaySettings, Secrets, Settings } from "../settings/index.js";
import { ssrfOf } from "../settings/index.js";
import {
  createEmbeddingProvider,
  type EmbeddingProvider,
  type EmbeddingProviderOptions,
} from "../search/embedding/provider.js";

/** 反图文件读取视图：只暴露元信息与只读流，不暴露宿主路径。 */
export type ReverseImageFiles = NonNullable<EngineProviderContext["files"]>;

/** 根据存储入口与单文件大小上限构造反图请求文件视图。 */
export function createReverseImageFiles(store: FetchStore, maxBytes: number): ReverseImageFiles {
  const get = (ref: string) => {
    const file = ref.startsWith("file@") && store.get(ref.slice(5));
    if (!file || !file.contentType.startsWith("image/") || file.size > maxBytes) {
      return undefined;
    }
    return { ref, name: file.id + file.ext, contentType: file.contentType, size: file.size };
  };
  return {
    get,
    openReadStream(ref) {
      return get(ref) ? store.openReadStream(ref.slice(5)) : undefined;
    },
  };
}

function urlHost(host: string): string {
  const resolved = host === "0.0.0.0" || host === "::" || host === "" ? "127.0.0.1" : host;
  return resolved.includes(":") && !resolved.startsWith("[") ? `[${resolved}]` : resolved;
}

/** fetch 产物下载基地址；监听通配地址时回落到本机回环地址，IPv6 地址按 URL 规范加方括号。 */
export function filesBaseUrl(gateway: GatewaySettings): string {
  return `http://${urlHost(gateway.host)}:${gateway.port}`;
}

/** 构造浏览器池；Chromium 仍在首次实际渲染时惰性启动。 */
export function createBrowserPool(settings: Settings, secrets: Secrets, logger: Logger): BrowserPool {
  return new BrowserPool(
    {
      browser: settings.browser,
      ssrf: ssrfOf(settings.fetch),
      proxy_password: secrets.browser.proxy_password,
    },
    logger,
  );
}

/** 与 server / bench 共用的 embedding 客户端参数。 */
export function embeddingProviderOptions(
  embedding: Settings["embedding"],
  apiKey: string,
): EmbeddingProviderOptions {
  return {
    provider: embedding.provider,
    baseUrl: embedding.base_url,
    apiKey,
    model: embedding.model,
    dim: embedding.dim,
    timeoutMs: embedding.timeout_ms,
    batchSize: embedding.batch_size,
    concurrency: embedding.concurrency,
    maxInputChars: embedding.max_input_chars,
    queryPrefix: embedding.query_prefix,
    passagePrefix: embedding.passage_prefix,
  };
}

export interface EmbeddingProviderProbe {
  provider: EmbeddingProvider;
  probe: Awaited<ReturnType<EmbeddingProvider["probe"]>>;
  /** 本次真实探针得到的实际维度；失败或非法时为 0。 */
  dim: number;
}

/** 创建 provider 并执行一次真实探针；探针异常或失败由调用方决定降级策略。 */
export async function probeEmbeddingProvider(
  embedding: Settings["embedding"],
  apiKey: string,
  logger?: Logger,
): Promise<EmbeddingProviderProbe> {
  const provider = createEmbeddingProvider(embeddingProviderOptions(embedding, apiKey), logger);
  const probe = await provider.probe();
  const dim = probe.ok && typeof probe.dim === "number" && probe.dim > 0 ? probe.dim : 0;
  return { provider, probe, dim };
}

const FETCH_STORE_SWEEP_INTERVAL_MS = 3_600_000;

export interface FetchStoreRuntime {
  store: FetchStore;
  close(): void;
}

function startFetchStoreSweep(store: FetchStore, logger: Logger): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    try {
      store.gc(Date.now());
    } catch (err) {
      logger.warn(`fetch 产物清扫失败: ${err instanceof Error ? err.name : "unknown"}`);
    }
  }, FETCH_STORE_SWEEP_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

/**
 * 构造 fetch 产物存储。
 *
 * `sweep` 默认按 server 的进程级长驻语义启动周期清扫；bench 单次运行可关闭，
 * 避免短生命周期运行引入额外后台计时器，资源仍由 close 统一释放。
 */
export function createFetchStoreRuntime(
  settings: Pick<Settings, "fetch">,
  logger: Logger,
  options: { sweep?: boolean } = {},
): FetchStoreRuntime {
  const fetch = settings.fetch;
  const dir = resolve(fetch.download_dir);
  const store = new FetchStore(dir, fetch.download_ttl_ms, fetch.download_max_total_bytes, logger);
  let timer: ReturnType<typeof setInterval> | null =
    options.sweep === false ? null : startFetchStoreSweep(store, logger);
  logger.info(
    `fetch 产物存储已就绪 (TTL ${Math.round(fetch.download_ttl_ms / 86400000)}d, 配额 ${Math.round(fetch.download_max_total_bytes / 1024 / 1024)}MB)`,
  );
  return {
    store,
    close() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}

/** createExtensionServices 第四参：server 与 bench 传入同一结构与同一份资源。 */
export interface ExtensionRuntimeResources {
  settings: Settings;
  provider: EmbeddingProvider | null;
  dim: number;
  pool?: BrowserPool;
  store?: FetchStore;
  filesBaseUrl: string;
}

type ExtensionRuntimeResourceInput = Omit<ExtensionRuntimeResources, "filesBaseUrl" | "pool" | "store"> & {
  pool: BrowserPool;
  store: FetchStore;
};

export function extensionRuntimeResources(input: ExtensionRuntimeResourceInput): ExtensionRuntimeResources {
  return { ...input, filesBaseUrl: filesBaseUrl(input.settings.gateway) };
}
