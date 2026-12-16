/**
 * 测试设施的正式配置/启动路径复用层。
 *
 * 默认工厂复用正式的 loadSettings、扩展加载与注册、语义层初始化、domain filter
 * 和 createSearchService；测试与主线集成可通过 SearchRuntimeFactory 注入替代实现。
 */

import { resolve } from "node:path";
import { loadSettings } from "../src/settings/index.js";
import type { LoadedSettings, Secrets, Settings } from "../src/settings/index.js";
import { Logger } from "../src/logger.js";
import { loadExtensions } from "../src/extensions/loader.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import type { EngineProviderContext, GatewaySearchResult } from "../src/engines/provider.js";
import {
  buildSourceCatalog,
  lookupSource,
  sourceSupportsCategories,
  withLegacySearxngSources,
} from "../src/engines/source-catalog.js";
import { createEmbeddingProvider, type EmbeddingProvider } from "../src/search/embedding/provider.js";
import { createCorpusStore, type CorpusStore } from "../src/search/embedding/store.js";
import { resolveSearxngTimeout, type SearchMetrics } from "../src/search/service.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import { searchSearxng } from "../src/search/searxng.js";
import { parseCategories } from "../src/search/categories.js";
import { RequestBudget } from "../src/search/budget.js";
import { ErrorCodes } from "../src/utils/errors.js";
import { collectSecretStrings, redactString, secretsConfiguredList } from "./redact.js";
import type {
  AppliedOverride,
  BenchOverrides,
  DependencyStatus,
  MeasurementBoundary,
  OverrideRecord,
  RuntimeFactoryInput,
  RuntimeStatus,
  SearchRuntimeFactory,
  SearchRuntimeHandle,
  SingleSourceRequest,
  SingleSourceResult,
  SourceDescriptor,
} from "./types.js";

export interface BenchLoadOptions {
  configPath?: string;
  secretsPath?: string;
  env?: NodeJS.ProcessEnv;
}

/** 复用正式 loadSettings（工作目录、GATEWAY_CONFIG_FILE/SECRETS_FILE、env 覆盖语义一致）。 */
export function loadBenchSettings(options: BenchLoadOptions = {}): LoadedSettings {
  const hasExplicit = options.configPath !== undefined || options.secretsPath !== undefined;
  const loadOptions: { configPath?: string; secretsPath?: string; env?: NodeJS.ProcessEnv } = {};
  if (options.configPath !== undefined) loadOptions.configPath = options.configPath;
  if (options.secretsPath !== undefined) loadOptions.secretsPath = options.secretsPath;
  if (options.env !== undefined) loadOptions.env = options.env;
  return hasExplicit || options.env !== undefined ? loadSettings(loadOptions) : loadSettings();
}

/** 显式覆盖项（只修改本次测试运行的副本，不写回配置）。 */
export function applyOverrides(
  settings: Settings,
  overrides: BenchOverrides,
  options: { runDir?: string } = {},
): { settings: Settings; applied: AppliedOverride } {
  const effective = structuredClone(settings) as Settings;
  const records: OverrideRecord[] = [];
  const warnings: string[] = [];

  if (overrides.cache === "disable") {
    const before = effective.search.cache_ttl_ms;
    effective.search.cache_ttl_ms = -1;
    records.push({
      path: "search.cache_ttl_ms",
      requested: "disable",
      applied: true,
      before,
      after: -1,
      note: "结果缓存禁用（TTL=-1，每次查询按未命中执行）",
    });
  }

  if (overrides.concurrency !== undefined) {
    if (!Number.isSafeInteger(overrides.concurrency) || overrides.concurrency < 1 || overrides.concurrency > 16) {
      throw new Error(`并发槽必须为 1..16 的整数，收到 ${String(overrides.concurrency)}`);
    }
    const before = effective.search.max_concurrent;
    effective.search.max_concurrent = overrides.concurrency;
    records.push({
      path: "search.max_concurrent",
      requested: String(overrides.concurrency),
      applied: true,
      before,
      after: overrides.concurrency,
      note: "网关服务并发上限（提交并发量另行记录）",
    });
  }

  if (overrides.embedding === "enable" || overrides.embedding === "disable") {
    const before = effective.embedding.enabled;
    const after = overrides.embedding === "enable";
    effective.embedding.enabled = after;
    if (after && effective.embedding.model.trim() === "") {
      warnings.push("显式启用向量但 embedding.model 为空，正式初始化会跳过 embedding。");
    }
    records.push({
      path: "embedding.enabled",
      requested: overrides.embedding,
      applied: true,
      before,
      after,
      note: "显式切换向量/语义层开关",
    });
  }

  if (overrides.corpus !== undefined && overrides.corpus !== "inherit") {
    const beforePath = effective.corpus.store_path;
    const beforeEnabled = effective.corpus.enabled;
    if (overrides.corpus === "temp") {
      const dir = options.runDir ? resolve(options.runDir, ".tmp", "corpus") : resolve(".tmp", "bench-corpus");
      const path = resolve(dir, "corpus.db");
      effective.corpus.store_path = path;
      records.push({
        path: "corpus.store_path",
        requested: "temp",
        applied: true,
        before: beforePath,
        after: path,
        note: "替换为本次运行隔离的临时语料库，不读写线上 data/corpus",
      });
    } else if (overrides.corpus === "disable") {
      effective.corpus.enabled = false;
      records.push({
        path: "corpus.enabled",
        requested: "disable",
        applied: true,
        before: beforeEnabled,
        after: false,
        note: "显式关闭语料库",
      });
    } else {
      const path = resolve(overrides.corpus.path);
      effective.corpus.store_path = path;
      records.push({
        path: "corpus.store_path",
        requested: `path:${path}`,
        applied: true,
        before: beforePath,
        after: path,
        note: "显式替换语料库路径；启用状态沿用配置",
      });
    }
  }

  return { settings: effective, applied: { requested: { ...overrides }, records, warnings } };
}

function singleErrorCode(kind: string, status?: number): string {
  if (kind === "timeout") return ErrorCodes.SEARCH_TIMEOUT;
  if (kind === "auth") return ErrorCodes.SEARCH_AUTH_REQUIRED;
  if (kind === "invalid") return ErrorCodes.SEARCH_INVALID;
  if (status === 401 || status === 403) return ErrorCodes.SEARCH_AUTH_REQUIRED;
  return ErrorCodes.SEARCH_UPSTREAM;
}

/** 与调度器一致：即使 provider 忽略 AbortSignal，也要按时释放单源诊断并返回终态。 */
async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    const err = new Error("This operation was aborted");
    err.name = "AbortError";
    throw err;
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      const err = new Error("This operation was aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** 与正式运行期 SearchService 内部 providerCtx 同形：search 配置切片 + 已解析完整 secrets。 */
function providerContext(settings: Settings, secrets: Secrets, logger?: Logger): EngineProviderContext {
  return {
    config: { search: settings.search },
    secrets: Object.fromEntries(Object.entries(secrets)),
    ...(logger ? { logger } : {}),
  };
}

function catalogFor(settings: Settings, secrets: Secrets) {
  const ctx = providerContext(settings, secrets);
  const catalog = buildSourceCatalog(ctx, {
    reverseCategory: settings.search.reverse_image.category,
  });
  const refs = new Set<string>([
    ...(settings.search.engines.resident ?? []),
    ...(settings.search.engines.rotating ?? []),
  ]);
  return withLegacySearxngSources(catalog, refs);
}

function buildSources(catalog: ReturnType<typeof catalogFor>): SourceDescriptor[] {
  return catalog.sources.map((source) => ({
    id: source.id,
    group: source.group,
    name: source.name,
    displayName: source.displayName,
    ...(source.pluginId ? { pluginId: source.pluginId } : {}),
    enabled: source.enabled,
    available: source.available,
    ...(source.capabilities.length > 0
      ? { routing: source.capabilities.map((capability) => capability.category) }
      : {}),
    origin: source.isSearxng ? "configured-searxng" : "provider",
    ...(source.isSearxng ? { notes: ["SearXNG 聚合源；清单采集不主动探测 /config"] } : {}),
  }));
}

function embeddingProbeDetail(detail: string | undefined, secretValues: readonly string[]): string | undefined {
  return detail === undefined ? undefined : redactString(detail, secretValues);
}

async function initSemanticRuntime(input: RuntimeFactoryInput): Promise<{
  provider: EmbeddingProvider | null;
  corpus: CorpusStore | null;
  probe: { attempted: boolean; ok?: boolean; detail?: string };
  warnings: string[];
}> {
  const { settings, secrets, logger } = input;
  const warnings: string[] = [];
  const secretValues = collectSecretStrings(secrets);
  let provider: EmbeddingProvider | null = null;
  let dim = 0;
  let probe: { attempted: boolean; ok?: boolean; detail?: string } = { attempted: false };
  const embedding = settings.embedding;
  if (embedding.enabled && embedding.model) {
    try {
      provider = createEmbeddingProvider(
        {
          provider: embedding.provider,
          baseUrl: embedding.base_url,
          apiKey: secrets.embedding.api_key,
          model: embedding.model,
          dim: embedding.dim,
          timeoutMs: embedding.timeout_ms,
          batchSize: embedding.batch_size,
          concurrency: embedding.concurrency,
          maxInputChars: embedding.max_input_chars,
          queryPrefix: embedding.query_prefix,
          passagePrefix: embedding.passage_prefix,
        },
        logger,
      );
      probe = { attempted: true };
      const result = await provider.probe();
      probe = { attempted: true, ok: result.ok && Boolean(result.dim), detail: embeddingProbeDetail(result.detail, secretValues) };
      if (!probe.ok || !result.dim || result.dim <= 0) {
        throw new Error(result.detail ?? "embedding 探针失败");
      }
      dim = result.dim;
    } catch (err) {
      provider = null;
      warnings.push(`embedding 初始化失败，语义召回已禁用：${redactString(err instanceof Error ? err.message : String(err), secretValues)}`);
    }
  } else if (embedding.enabled) {
    warnings.push("embedding.enabled=true 但 embedding.model 为空，语义层未启用。");
  }

  let corpus: CorpusStore | null = null;
  if (provider && settings.corpus.enabled) {
    try {
      const namespace = `${provider.name}:${provider.model}@${dim}`;
      corpus = createCorpusStore(
        { path: settings.corpus.store_path, namespace, dim, ttlMs: settings.corpus.ttl_ms },
        logger,
      );
    } catch (err) {
      corpus = null;
      warnings.push(`语料库初始化失败，已禁用：${redactString(err instanceof Error ? err.message : String(err), secretValues)}`);
    }
  }
  return { provider, corpus, probe, warnings };
}

async function createFormalRuntime(input: RuntimeFactoryInput): Promise<SearchRuntimeHandle> {
  const { loaded, settings, secrets, logger } = input;
  const secretValues = collectSecretStrings(secrets);
  const warnings: string[] = [...loaded.warnings];

  let loadedExtensionCounts = { loadedFetch: 0, loadedEngines: 0, errors: [] as Array<{ id: string; error: string }> };
  try {
    const loadedExtensions = await loadExtensions(process.cwd(), {
      logger,
      extensionConfig: settings.extensions,
      extensionSecrets: secrets.extensions,
    });
    for (const error of loadedExtensions.errors) {
      logger.warn(`扩展 ${error.id} 加载失败：${error.error}`);
    }
    setExternalEngineProviders(loadedExtensions.engines);
    loadedExtensionCounts = {
      loadedFetch: loadedExtensions.fetch.length,
      loadedEngines: loadedExtensions.engines.length,
      errors: loadedExtensions.errors.map((error) => ({
        id: error.id,
        error: redactString(error.error, secretValues),
      })),
    };
  } catch (err) {
    setExternalEngineProviders([]);
    const message = redactString(err instanceof Error ? err.message : String(err), secretValues);
    warnings.push(`第三方扩展加载失败，继续使用内置实现：${message}`);
    loadedExtensionCounts = { loadedFetch: 0, loadedEngines: 0, errors: [{ id: "extensions", error: message }] };
  }

  const semantic = await initSemanticRuntime(input);
  warnings.push(...semantic.warnings);

  const service = createRuntimeSearchService(settings, secrets, logger, {
    embeddingProvider: semantic.provider,
    corpus: semantic.corpus,
    recallK: settings.corpus.recall_k,
    metricsSink: input.metricsSink,
  });

  const ctx = providerContext(settings, secrets, logger);
  const catalog = catalogFor(settings, secrets);
  for (const warning of catalog.warnings) warnings.push(redactString(warning, secretValues));
  for (const conflict of catalog.conflicts) warnings.push(redactString(conflict.message, secretValues));
  const dependencies: DependencyStatus = {
    searxng: {
      url: settings.searxng.url,
      timeoutMs: settings.searxng.timeout_ms,
      configured: settings.searxng.url.trim().length > 0,
      probed: false,
    },
    search: {
      maxResults: settings.search.max_results,
      maxResultsCap: settings.search.max_results_cap,
      maxConcurrent: settings.search.max_concurrent,
      cacheTtlMs: settings.search.cache_ttl_ms,
      fanoutDefault: settings.search.fanout_default,
      engines: {
        resident: [...(settings.search.engines.resident ?? [])],
        rotating: [...(settings.search.engines.rotating ?? [])],
      },
    },
    embedding: {
      enabledRequested: settings.embedding.enabled,
      enabledActual: semantic.provider !== null,
      ...(settings.embedding.provider ? { provider: settings.embedding.provider } : {}),
      ...(settings.embedding.model ? { model: settings.embedding.model } : {}),
      probed: semantic.probe.attempted,
      ...(semantic.probe.ok !== undefined ? { probeOk: semantic.probe.ok } : {}),
      ...(semantic.probe.detail ? { detail: semantic.probe.detail } : {}),
    },
    corpus: {
      enabledRequested: settings.corpus.enabled,
      enabledActual: semantic.corpus !== null,
      path: settings.corpus.store_path,
      ...(semantic.corpus ? { namespace: semantic.corpus.namespace, entries: semantic.corpus.stats().entries } : {}),
    },
    extensions: loadedExtensionCounts,
    secretsConfigured: secretsConfiguredList(secrets),
  };
  const status: RuntimeStatus = {
    boundary: "service",
    sources: buildSources(catalog),
    dependencies,
    warnings,
  };

  const runSingle = async (request: SingleSourceRequest): Promise<SingleSourceResult> => {
    const started = performance.now();
    if (request.signal?.aborted) {
      return {
        sourceId: request.sourceId,
        ok: false,
        resultsCount: 0,
        latencyMs: 0,
        errorKind: "cancelled",
        errorMessage: "请求已取消",
        cancelled: true,
      };
    }
    const limitRequested = request.numResults ?? settings.search.max_results;
    const limit = Math.min(limitRequested, settings.search.max_results_cap);
    const totalBudgetMs = request.timeoutMs ?? settings.search.request_timeout_ms;
    const budget = new RequestBudget(totalBudgetMs, request.signal);

    const cancelledResult = (): SingleSourceResult => ({
      sourceId: request.sourceId,
      ok: false,
      resultsCount: 0,
      latencyMs: performance.now() - started,
      errorKind: "cancelled",
      errorMessage: "请求已取消",
      cancelled: true,
    });

    try {
      // SearXNG 单源诊断：直接调用正式 searchSearxng（保留外部取消信号与类别超时）。
      if (request.sourceId === "searxng" || request.sourceId.startsWith("searxng:")) {
        const engine = request.sourceId.startsWith("searxng:")
          ? request.sourceId.slice("searxng:".length)
          : undefined;
        const configuredTimeout = resolveSearxngTimeout(
          {
            query: request.query,
            ...(request.language !== undefined ? { language: request.language } : {}),
            ...(request.categories !== undefined ? { categories: request.categories } : {}),
            ...(request.safeSearch !== undefined ? { safeSearch: request.safeSearch } : {}),
          },
          { search: settings.search, searxng: settings.searxng },
        );
        const timeoutMs = Math.max(1, Math.min(configuredTimeout, budget.remainingMs()));
        const child = budget.child(timeoutMs);
        try {
          const result = await searchSearxng(
            settings.searxng.url,
            timeoutMs,
            {
              query: request.query,
              ...(request.language !== undefined ? { language: request.language } : {}),
              ...(request.safeSearch !== undefined ? { safeSearch: request.safeSearch } : {}),
              ...(request.categories !== undefined ? { categories: request.categories } : {}),
              ...(engine ? { engines: engine } : {}),
            },
            child.signal,
          );
          const latencyMs = performance.now() - started;
          if (result.ok) {
            return {
              sourceId: request.sourceId,
              ok: true,
              resultsCount: result.data.results.length,
              rawCount: result.data.results.length,
              latencyMs,
            };
          }
          if (budget.canceled) return cancelledResult();
          return {
            sourceId: request.sourceId,
            ok: false,
            resultsCount: 0,
            latencyMs,
            code: singleErrorCode(result.error.kind, result.error.status),
            errorKind: result.error.kind,
            ...(result.error.status !== undefined ? { errorStatus: result.error.status } : {}),
            errorMessage: redactString(result.error.message, secretValues),
          };
        } finally {
          child.dispose();
        }
      }

      // 网关 provider 单源诊断：经正式来源目录解析启用/可用/能力与凭据。
      const lookup = lookupSource(catalog, request.sourceId);
      if (!lookup.ok) {
        const detail = lookup.reason === "ambiguous" ? `源标识有歧义：${lookup.matches.join(", ")}` : `未找到可用源：${request.sourceId}`;
        return {
          sourceId: request.sourceId,
          ok: false,
          resultsCount: 0,
          latencyMs: performance.now() - started,
          code: ErrorCodes.SEARCH_INVALID,
          errorKind: "invalid",
          errorMessage: detail,
        };
      }
      const source = lookup.source;
      if (!source.enabled || !source.available || !source.provider?.runtime) {
        const skipReason = source.skipReason ?? (source.enabled ? "unavailable" : "disabled");
        return {
          sourceId: source.id,
          ok: false,
          resultsCount: 0,
          latencyMs: performance.now() - started,
          code: skipReason === "missing_credentials" ? ErrorCodes.SEARCH_AUTH_REQUIRED : ErrorCodes.SEARCH_UPSTREAM,
          errorKind: skipReason,
          errorMessage: `源 ${source.id} 不可用（${skipReason}）`,
        };
      }
      const provider = source.provider;
      const runtime = provider.runtime;
      if (!runtime) {
        return {
          sourceId: source.id,
          ok: false,
          resultsCount: 0,
          latencyMs: performance.now() - started,
          code: ErrorCodes.SEARCH_INVALID,
          errorKind: "invalid",
          errorMessage: `源 ${source.id} 没有可用运行时`,
        };
      }
      if (runtime.kind === "reverse_image") {
        return {
          sourceId: source.id,
          ok: false,
          resultsCount: 0,
          latencyMs: performance.now() - started,
          code: ErrorCodes.SEARCH_INVALID,
          errorKind: "invalid",
          errorMessage: "单源诊断暂不支持反向图搜运行时",
        };
      }
      const parsed = parseCategories(
        request.categories,
        catalog.sources.map((item) => item.id),
      );
      const requestedCategories = parsed.normalized;
      const effectiveCategories =
        requestedCategories.length > 0
          ? requestedCategories
          : source.capabilities.length > 0
            ? [source.capabilities[0]!.category]
            : ["general"];
      const category = effectiveCategories[0] ?? "general";
      if (requestedCategories.length > 0 && !sourceSupportsCategories(source, requestedCategories)) {
        return {
          sourceId: source.id,
          ok: false,
          resultsCount: 0,
          latencyMs: performance.now() - started,
          code: ErrorCodes.SEARCH_INVALID,
          errorKind: "invalid",
          errorMessage: `源 ${source.id} 不支持类别 ${requestedCategories.join(",")}`,
        };
      }
      const configuredTimeout = provider.timeoutMs?.(ctx) ?? settings.search.request_timeout_ms;
      const timeoutMs = Math.max(1, Math.min(configuredTimeout, budget.remainingMs()));
      const child = budget.child(timeoutMs);
      let results: GatewaySearchResult;
      try {
        const callPromise = (async (): Promise<GatewaySearchResult | undefined> => {
          if (runtime.kind === "upstream") {
            return await runtime.search(
              request.query,
              {
                limit,
                ...(request.minScore !== undefined ? { minScore: request.minScore } : {}),
                ...(request.language !== undefined ? { language: request.language } : {}),
                ...(request.safeSearch !== undefined ? { safeSearch: request.safeSearch } : {}),
                category,
                signal: child.signal,
                timeoutMs,
              },
              ctx,
            );
          }
          const plan = runtime.plan(effectiveCategories.join(","), ctx);
          if (!plan) return undefined;
          return await runtime.search(
            request.query,
            {
              hot: plan.hot,
              limit,
              category,
              categories: effectiveCategories,
              ...(request.language !== undefined ? { language: request.language } : {}),
              ...(request.safeSearch !== undefined ? { safeSearch: request.safeSearch } : {}),
              signal: child.signal,
              timeoutMs,
            },
            ctx,
          );
        })();
        const value = await raceWithAbort(callPromise, child.signal);
        if (value === undefined) {
          return {
            sourceId: source.id,
            ok: false,
            resultsCount: 0,
            latencyMs: performance.now() - started,
            code: ErrorCodes.SEARCH_INVALID,
            errorKind: "invalid",
            errorMessage: `源 ${source.id} 未命中类别 ${request.categories ?? effectiveCategories.join(",")}`,
          };
        }
        results = value;
      } catch (err) {
        if (budget.canceled && !budget.timedOut) {
          return cancelledResult();
        }
        const timedOut =
          budget.timedOut ||
          child.timedOut() ||
          (err instanceof Error &&
            (err.name === "TimeoutError" || (err.name === "AbortError" && !budget.canceled)));
        if (timedOut) {
          return {
            sourceId: source.id,
            ok: false,
            resultsCount: 0,
            latencyMs: performance.now() - started,
            code: ErrorCodes.SEARCH_TIMEOUT,
            errorKind: "timeout",
            errorMessage: `源 ${source.id} 请求超时（>${timeoutMs}ms）`,
          };
        }
        const message = redactString(err instanceof Error ? err.message : String(err), secretValues);
        return {
          sourceId: source.id,
          ok: false,
          resultsCount: 0,
          latencyMs: performance.now() - started,
          code: ErrorCodes.SEARCH_UPSTREAM,
          errorKind: "network",
          errorMessage: message,
        };
      } finally {
        child.dispose();
      }
      const latencyMs = performance.now() - started;
      if (budget.canceled && !results.ok) return cancelledResult();
      if (results.ok) {
        return {
          sourceId: source.id,
          ok: true,
          resultsCount: results.results.length,
          rawCount: results.results.length,
          latencyMs,
        };
      }
      return {
        sourceId: source.id,
        ok: false,
        resultsCount: 0,
        latencyMs,
        code: singleErrorCode(results.error.kind, results.error.status),
        errorKind: results.error.kind,
        ...(results.error.status !== undefined ? { errorStatus: results.error.status } : {}),
        errorMessage: redactString(results.error.message, secretValues),
      };
    } finally {
      budget.dispose();
    }
  };

  return {
    status,
    search: (params) => service.search(params),
    single: runSingle,
    close: () => {
      try {
        semantic.corpus?.close();
      } catch {
        /* ignore */
      }
      resetExternalEngineProvidersForTests();
    },
  };
}

export function createFormalRuntimeFactory(): SearchRuntimeFactory {
  return {
    id: "formal-service",
    create: createFormalRuntime,
  };
}

/** 测试/主线注入用：包装任意 handle 工厂。 */
export function defineRuntimeFactory(
  id: string,
  create: (input: RuntimeFactoryInput) => Promise<SearchRuntimeHandle> | SearchRuntimeHandle,
): SearchRuntimeFactory {
  return { id, create: async (input) => await create(input) };
}

export function defaultLogger(): Logger {
  return new Logger("error");
}

export function boundaryOfHandle(handle: SearchRuntimeHandle): MeasurementBoundary {
  return handle.status.boundary;
}
