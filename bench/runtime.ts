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
import type { EngineProviderContext } from "../src/engines/provider.js";
import { buildSourceCatalog } from "../src/engines/source-catalog.js";
import { createEmbeddingProvider, type EmbeddingProvider } from "../src/search/embedding/provider.js";
import { createRuntimeSearchService } from "../src/search/runtime-service.js";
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

/** 与正式运行期 SearchService 内部 providerCtx 同形：search 配置切片 + 仅 search 密钥切片。 */
function providerContext(settings: Settings, secrets: Secrets): EngineProviderContext {
  return {
    config: { search: settings.search },
    secrets: { search: secrets.search },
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
  let loadedObjectPlugins: ReadonlyMap<string, unknown> | undefined;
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
    loadedObjectPlugins = loadedExtensions.objects;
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
    objectPlugins: loadedObjectPlugins,
  });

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

  return {
    status,
    search: (params) => service.search(params),
    single: (request) => service.single(request),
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
