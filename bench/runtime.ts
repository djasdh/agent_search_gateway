/**
 * 测试设施的正式配置/启动路径复用层。
 *
 * 默认工厂复用正式的 loadSettings、扩展加载与注册、语义层初始化、domain filter
 * 和 createSearchService；测试与主线集成可通过 SearchRuntimeFactory 注入替代实现。
 */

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
} from "../src/engines/source-catalog.js";
import { createEmbeddingProvider, type EmbeddingProvider } from "../src/search/embedding/provider.js";
import { resolveSearxngTimeout, type SearchMetrics } from "../src/search/service.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
import { searchSearxng } from "../src/search/searxng.js";
import { resolveSourceRecall } from "../src/search/recall.js";
import { raceWithAbort } from "../src/search/scheduler.js";
import { parseCategories } from "../src/search/categories.js";
import { isRetiredCommercialSearxngEngine } from "../src/engines/searxng-policy.js";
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
): { settings: Settings; applied: AppliedOverride } {
  const effective = structuredClone(settings) as Settings;
  const records: OverrideRecord[] = [];
  const warnings: string[] = [];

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

  return { settings: effective, applied: { requested: { ...overrides }, records, warnings } };
}

function singleErrorCode(kind: string, status?: number): string {
  if (kind === "timeout") return ErrorCodes.SEARCH_TIMEOUT;
  if (kind === "auth") return ErrorCodes.SEARCH_AUTH_REQUIRED;
  if (kind === "invalid") return ErrorCodes.SEARCH_INVALID;
  if (status === 401 || status === 403) return ErrorCodes.SEARCH_AUTH_REQUIRED;
  return ErrorCodes.SEARCH_UPSTREAM;
}

/** 与正式运行期 SearchService 内部 providerCtx 同形：search 配置切片 + 仅 search 密钥切片。 */
function providerContext(
  settings: Settings,
  secrets: Secrets,
  logger?: Logger,
  request?: { language?: string; safeSearch?: string },
): EngineProviderContext {
  return {
    config: {
      search: settings.search,
      ...(request
        ? { request: { language: request.language, safeSearch: request.safeSearch } }
        : {}),
    },
    secrets: { search: secrets.search },
    ...(logger ? { logger } : {}),
  };
}

function catalogFor(settings: Settings, secrets: Secrets) {
  const ctx = providerContext(settings, secrets);
  return buildSourceCatalog(ctx, {
    reverseCategory: settings.search.reverse_image.category,
  });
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
  probe: { attempted: boolean; ok?: boolean; detail?: string };
  warnings: string[];
}> {
  const { settings, secrets, logger } = input;
  const warnings: string[] = [];
  const secretValues = collectSecretStrings(secrets);
  let provider: EmbeddingProvider | null = null;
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
    } catch (err) {
      provider = null;
      warnings.push(`embedding 初始化失败，语义重排已禁用：${redactString(err instanceof Error ? err.message : String(err), secretValues)}`);
    }
  } else if (embedding.enabled) {
    warnings.push("embedding.enabled=true 但 embedding.model 为空，语义层未启用。");
  }

  return { provider, probe, warnings };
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
      fanoutDefault: settings.search.fanout_default,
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
    const isSearxngTarget = request.sourceId === "searxng" || request.sourceId.startsWith("searxng:");
    const searxngEngine = request.sourceId.startsWith("searxng:")
      ? request.sourceId.slice("searxng:".length).trim()
      : undefined;
    const lookup = lookupSource(catalog, request.sourceId);
    const sourceId = isSearxngTarget
      ? (searxngEngine ? `searxng:${searxngEngine}` : request.sourceId)
      : lookup.ok
        ? lookup.source.id
        : request.sourceId;
    const sourceGroup = isSearxngTarget
      ? "searxng"
      : lookup.ok
        ? lookup.source.group
        : undefined;
    if (request.signal?.aborted) {
      return {
        sourceId,
        ...(sourceGroup ? { sourceGroup } : {}),
        called: false,
        ok: false,
        resultsCount: 0,
        latencyMs: 0,
        errorKind: "cancelled",
        skipReason: "cancelled",
        errorMessage: "请求已取消",
        cancelled: true,
      };
    }
    const totalBudgetMs = request.timeoutMs ?? settings.search.request_timeout_ms;
    const budget = new RequestBudget(totalBudgetMs, request.signal);

    const cancelledResult = (recallLimit?: number): SingleSourceResult => ({
      sourceId,
      ...(sourceGroup ? { sourceGroup } : {}),
      called: true,
      ok: false,
      resultsCount: 0,
      latencyMs: performance.now() - started,
      errorKind: "cancelled",
      errorMessage: "请求已取消",
      cancelled: true,
      ...(recallLimit !== undefined ? { recallLimit } : {}),
    });

    const invalidResult = (message: string): SingleSourceResult => ({
      sourceId,
      ...(sourceGroup ? { sourceGroup } : {}),
      called: false,
      ok: false,
      resultsCount: 0,
      latencyMs: performance.now() - started,
      code: ErrorCodes.SEARCH_INVALID,
      errorKind: "invalid",
      skipReason: "invalid",
      errorMessage: message,
    });

    try {
      const parsed = parseCategories(request.categories, catalog.sources.map((item) => item.id));
      const requestedCategories = parsed.normalized;
      if (parsed.ambiguousSources.length > 0 || parsed.sourceFilters.length > 1) {
        return invalidResult(`限定类别同时指向多个源：${parsed.sourceFilters.join(", ")}`);
      }
      for (const token of parsed.tokens) {
        if (token.sourceId && !token.category) {
          return invalidResult(`限定类别缺少类别 ${token.raw}`);
        }
        if (
          (!token.sourceId && /^gateway\.[^:]+:/i.test(token.raw)) ||
          (token.sourceId && token.category.includes(":"))
        ) {
          return invalidResult(`限定类别指向未知源 ${token.raw}`);
        }
      }
      const sourceFilterError = (allowedSourceIds: readonly string[]): string | undefined => {
        if (parsed.sourceFilters.length === 0) return undefined;
        const filter = parsed.sourceFilters[0]!;
        if (allowedSourceIds.includes(filter)) return undefined;
        return `限定类别的源 ${filter} 与单源请求 ${request.sourceId} 不一致`;
      };
      const ownedCategoryError = (sourceId: string, categories: readonly string[]): string | undefined => {
        for (const category of categories) {
          const entry = catalog.categoryByName.get(category);
          if (entry?.kind === "owned" && entry.owner !== sourceId) {
            return `源 ${sourceId} 不能请求自有类别 ${category}（归属 ${entry.owner ?? "其他源"}）`;
          }
        }
        const owned = categories.filter((category) => catalog.categoryByName.get(category)?.kind === "owned");
        if (owned.length > 0 && categories.length > 1) {
          return `自有类别 ${owned.join(", ")} 不能与其它类别组合请求`;
        }
        return undefined;
      };

      // SearXNG 单源诊断：直接调用正式 searchSearxng（保留外部取消信号与类别超时）。
      if (isSearxngTarget) {
        const engine = searxngEngine;
        if (request.sourceId.startsWith("searxng:") && !engine) {
          return invalidResult(`显式指定了未知源 ${request.sourceId}`);
        }
        if (engine !== undefined && isRetiredCommercialSearxngEngine(engine)) {
          return invalidResult("商业引擎已退出 SearXNG，请改用网关原生搜索源");
        }
        const filterError = sourceFilterError(engine === undefined ? ["searxng"] : [sourceId, "searxng"]);
        if (filterError) return invalidResult(filterError);
        const ownedError = ownedCategoryError(sourceId, requestedCategories);
        if (ownedError) return invalidResult(ownedError);
        const recallLimit = resolveSourceRecall({ mode: "page" }, request.recallLimit, settings.search.recall_limit);
        const forwardedCategories = engine !== undefined
          ? undefined
          : parsed.sourceFilters.length === 0
            ? request.categories
            : parsed.tokens
                .filter((token) => !token.sourceId || token.sourceId === "searxng")
                .map((token) =>
                  token.sourceId === "searxng" ? token.raw.slice(token.sourceId.length + 1) : token.raw,
                )
                .join(",") || undefined;
        const timeoutCategories = requestedCategories.length > 0 ? requestedCategories : ["general"];
        const configuredTimeout = resolveSearxngTimeout(
          {
            query: request.query,
            ...(request.language !== undefined ? { language: request.language } : {}),
            categories: timeoutCategories.join(","),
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
              recallLimit,
              ...(request.language !== undefined ? { language: request.language } : {}),
              ...(request.safeSearch !== undefined ? { safeSearch: request.safeSearch } : {}),
              ...(engine !== undefined
                ? { engines: engine }
                : forwardedCategories !== undefined
                  ? { categories: forwardedCategories }
                  : {}),
            },
            child.signal,
          );
          const latencyMs = performance.now() - started;
          if (result.ok) {
            return {
              sourceId,
              sourceGroup: sourceGroup!,
              called: true,
              ok: true,
              resultsCount: result.data.results.length,
              ...(recallLimit !== undefined ? { recallLimit } : {}),
              rawCount: result.data.results.length,
              latencyMs,
            };
          }
          if (budget.canceled) return cancelledResult(recallLimit);
          return {
            sourceId,
            sourceGroup: sourceGroup!,
            called: true,
            ok: false,
            resultsCount: 0,
            latencyMs,
            code: singleErrorCode(result.error.kind, result.error.status),
            errorKind: result.error.kind,
            ...(recallLimit !== undefined ? { recallLimit } : {}),
            ...(result.error.status !== undefined ? { errorStatus: result.error.status } : {}),
            errorMessage: redactString(result.error.message, secretValues),
          };
        } finally {
          child.dispose();
        }
      }

      // 网关 provider 单源诊断：经正式来源目录解析启用/可用/能力与凭据。
      if (!lookup.ok) {
        const detail = lookup.reason === "ambiguous" ? `源标识有歧义：${lookup.matches.join(", ")}` : `未找到可用源：${request.sourceId}`;
        return invalidResult(detail);
      }
      const source = lookup.source;
      const filterFailure = sourceFilterError([source.id]);
      if (filterFailure) return invalidResult(filterFailure);
      const ownedFailure = ownedCategoryError(source.id, requestedCategories);
      if (ownedFailure) return invalidResult(ownedFailure);
      if (!source.enabled || !source.available || !source.provider?.runtime) {
        const skipReason = source.skipReason ?? (source.enabled ? "unavailable" : "disabled");
        return {
          sourceId,
          sourceGroup: sourceGroup!,
          called: false,
          ok: false,
          resultsCount: 0,
          latencyMs: performance.now() - started,
          code: skipReason === "missing_credentials" ? ErrorCodes.SEARCH_AUTH_REQUIRED : ErrorCodes.SEARCH_UPSTREAM,
          errorKind: skipReason,
          skipReason,
          errorMessage: `源 ${source.id} 不可用（${skipReason}）`,
        };
      }
      const provider = source.provider;
      const runtime = source.provider.runtime;
      const effectiveCategories = requestedCategories.length > 0
        ? requestedCategories
        : source.capabilities.slice(0, 1).map((cap) => cap.category);
      if (!sourceSupportsCategories(source, effectiveCategories)) {
        return invalidResult(`源 ${source.id} 不支持类别 ${requestedCategories.join(",")}`);
      }
      const recallLimit = resolveSourceRecall(
        source.capabilities.find((cap) => cap.category === effectiveCategories[0])?.recall,
        request.recallLimit,
        settings.search.recall_limit,
      );
      const requestCtx = providerContext(settings, secrets, logger, {
        language: request.language,
        safeSearch: request.safeSearch,
      });
      const configuredTimeout = provider.timeoutMs?.(requestCtx) ?? settings.search.request_timeout_ms;
      const timeoutMs = Math.max(1, Math.min(configuredTimeout, budget.remainingMs()));
      const child = budget.child(timeoutMs);
      let results: GatewaySearchResult;
      try {
        const callPromise = runtime.search(
          request.query,
          {
            categories: effectiveCategories,
            ...(recallLimit !== undefined ? { recallLimit } : {}),
            signal: child.signal,
          },
          requestCtx,
        );
        results = await raceWithAbort(
          callPromise,
          child.signal,
          () => budget.timedOut || child.timedOut(),
        );
      } catch (err) {
        if (budget.canceled && !budget.timedOut) {
          return cancelledResult(recallLimit);
        }
        const timedOut =
          budget.timedOut ||
          child.timedOut() ||
          (err instanceof Error &&
            (err.name === "TimeoutError" || (err.name === "AbortError" && !budget.canceled)));
        if (timedOut) {
          return {
            sourceId,
            sourceGroup: sourceGroup!,
            called: true,
            ok: false,
            resultsCount: 0,
            latencyMs: performance.now() - started,
            code: ErrorCodes.SEARCH_TIMEOUT,
            errorKind: "timeout",
            ...(recallLimit !== undefined ? { recallLimit } : {}),
            errorMessage: `源 ${source.id} 请求超时（>${timeoutMs}ms）`,
          };
        }
        const message = redactString(err instanceof Error ? err.message : String(err), secretValues);
        return {
          sourceId,
          sourceGroup: sourceGroup!,
          called: true,
          ok: false,
          resultsCount: 0,
          latencyMs: performance.now() - started,
          code: ErrorCodes.SEARCH_UPSTREAM,
          errorKind: "network",
          ...(recallLimit !== undefined ? { recallLimit } : {}),
          errorMessage: message,
        };
      } finally {
        child.dispose();
      }
      const latencyMs = performance.now() - started;
      if (budget.canceled && !results.ok) return cancelledResult(recallLimit);
      if (results.ok) {
        return {
          sourceId,
          sourceGroup: sourceGroup!,
          called: true,
          ok: true,
          resultsCount: results.results.length,
          ...(recallLimit !== undefined ? { recallLimit } : {}),
          rawCount: results.results.length,
          latencyMs,
        };
      }
      return {
        sourceId,
        sourceGroup: sourceGroup!,
        called: true,
        ok: false,
        resultsCount: 0,
        latencyMs,
        code: singleErrorCode(results.error.kind, results.error.status),
        errorKind: results.error.kind,
        ...(recallLimit !== undefined ? { recallLimit } : {}),
        ...(results.error.status !== undefined ? { errorStatus: results.error.status } : {}),
        ...(results.error.retryAfterMs !== undefined ? { retryAfterMs: results.error.retryAfterMs } : {}),
        ...(results.error.upstreamCode !== undefined ? { upstreamCode: results.error.upstreamCode } : {}),
        ...(results.error.retryable !== undefined ? { retryable: results.error.retryable } : {}),
        ...(results.error.quotaExhausted !== undefined ? { quotaExhausted: results.error.quotaExhausted } : {}),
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
