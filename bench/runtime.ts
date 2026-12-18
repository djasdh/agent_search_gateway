/**
 * 测试设施的正式配置/启动路径复用层。
 *
 * 默认工厂复用正式的 loadSettings、扩展加载与注册、语义层初始化、domain filter
 * 和 createSearchService；测试与主线集成可通过 SearchRuntimeFactory 注入替代实现。
 */

import { loadSettings } from "../src/settings/index.js";
import type { LoadedSettings, LoadSettingsOptions, Secrets, Settings } from "../src/settings/index.js";
import { Logger } from "../src/logger.js";
import { loadExtensions } from "../src/extensions/loader.js";
import type { BrowserPool } from "../src/browser/pool.js";
import {
  createBrowserPool,
  createFetchStoreRuntime,
  createReverseImageFiles,
  extensionRuntimeResources,
  probeEmbeddingProvider,
  type FetchStoreRuntime,
} from "../src/extensions/runtime-resources.js";
import {
  createExtensionServices,
  type ExtensionServices,
} from "../src/extensions/services.js";
import { resetExternalEngineProvidersForTests, setExternalEngineProviders } from "../src/engines/registry.js";
import type { EngineProviderContext } from "../src/engines/provider.js";
import { buildSourceCatalog } from "../src/engines/source-catalog.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";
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

function explicitLoadOptions(options: BenchLoadOptions): LoadSettingsOptions {
  const loadOptions: LoadSettingsOptions = {};
  if (options.configPath !== undefined) loadOptions.configPath = options.configPath;
  if (options.secretsPath !== undefined) loadOptions.secretsPath = options.secretsPath;
  if (options.env !== undefined) loadOptions.env = options.env;
  return loadOptions;
}

/** 复用正式 loadSettings（工作目录、GATEWAY_CONFIG_FILE/SECRETS_FILE、env 覆盖语义一致）。 */
export function loadBenchSettings(options: BenchLoadOptions = {}): LoadedSettings {
  return loadSettings(explicitLoadOptions(options));
}

function applyConcurrencyOverride(
  effective: Settings,
  concurrency: number,
  records: OverrideRecord[],
): void {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error(`并发槽必须为 1..16 的整数，收到 ${String(concurrency)}`);
  }
  const before = effective.search.max_concurrent;
  effective.search.max_concurrent = concurrency;
  records.push({
    path: "search.max_concurrent",
    requested: String(concurrency),
    applied: true,
    before,
    after: concurrency,
    note: "网关服务并发上限（提交并发量另行记录）",
  });
}

function applyEmbeddingOverride(
  effective: Settings,
  embedding: "enable" | "disable",
  records: OverrideRecord[],
  warnings: string[],
): void {
  const before = effective.embedding.enabled;
  const after = embedding === "enable";
  effective.embedding.enabled = after;
  if (after && effective.embedding.model.trim() === "") {
    warnings.push("显式启用向量但 embedding.model 为空，正式初始化会跳过 embedding。");
  }
  records.push({
    path: "embedding.enabled",
    requested: embedding,
    applied: true,
    before,
    after,
    note: "显式切换向量/语义层开关",
  });
}

function isExplicitEmbedding(value: BenchOverrides["embedding"]): value is "enable" | "disable" {
  return value === "enable" || value === "disable";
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
    applyConcurrencyOverride(effective, overrides.concurrency, records);
  }
  if (isExplicitEmbedding(overrides.embedding)) {
    applyEmbeddingOverride(effective, overrides.embedding, records, warnings);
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

function sourceRouteFields(source: ReturnType<typeof catalogFor>["sources"][number]) {
  const routing = source.capabilities.map((capability) => capability.category);
  return routing.length > 0 ? { routing } : {};
}

function sourceTraitFields(
  source: ReturnType<typeof catalogFor>["sources"][number],
): Partial<SourceDescriptor> {
  const fields: Partial<SourceDescriptor> = {};
  if (source.skipReason) fields.skipReason = source.skipReason;
  if (source.parentId) fields.parentId = source.parentId;
  if (source.acceptsUnknownCategory !== undefined) {
    fields.acceptsUnknownCategory = source.acceptsUnknownCategory;
  }
  if (source.requiresPublicImage !== undefined) {
    fields.requiresPublicImage = source.requiresPublicImage;
  }
  if (source.timeoutMs !== undefined) fields.timeoutMs = source.timeoutMs;
  return fields;
}

function sourceProviderOf(
  source: ReturnType<typeof catalogFor>["sources"][number],
): string {
  return source.provider?.kind ?? source.kind;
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
    ...sourceRouteFields(source),
    provider: sourceProviderOf(source),
    ...sourceTraitFields(source),
  }));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 日志与诊断文本脱敏密钥并去掉本地工作目录前缀。 */
function sanitizeMessage(message: string, secretValues: readonly string[], root: string): string {
  const redacted = redactString(message, secretValues);
  return root.length > 1 ? redacted.split(root).join(".") : redacted;
}

function sanitizeLoadedWarnings(
  warnings: readonly string[],
  loaded: Pick<LoadedSettings, "configPath" | "secretsPath">,
  secretValues: readonly string[],
  root: string,
): string[] {
  const paths: Array<[string, string]> = [
    [loaded.secretsPath, "secrets.yaml"],
    [loaded.configPath, "gateway.yaml"],
  ];
  return warnings.map((warning) => {
    let out = sanitizeMessage(warning, secretValues, root);
    for (const [path, label] of paths) {
      if (path.length > 1 && out.includes(path)) out = out.split(path).join(label);
    }
    return out;
  });
}

type SemanticProbe = { attempted: boolean; ok?: boolean; detail?: string };

interface SemanticRuntimeInit {
  provider: EmbeddingProvider | null;
  dim: number;
  probe: SemanticProbe;
  warnings: string[];
}

function disabledSemantic(warnings: string[] = []): SemanticRuntimeInit {
  return { provider: null, dim: 0, probe: { attempted: false }, warnings };
}

function failedSemantic(probe: SemanticProbe, detail: string, secretValues: readonly string[], root: string): SemanticRuntimeInit {
  const message = `embedding 初始化失败，语义重排已禁用：${sanitizeMessage(detail, secretValues, root)}`;
  return { provider: null, dim: 0, probe, warnings: [message] };
}

function probeDetail(
  detail: string | undefined,
  secretValues: readonly string[],
  root: string,
): string | undefined {
  return detail === undefined ? undefined : sanitizeMessage(detail, secretValues, root);
}

async function initSemanticRuntime(input: RuntimeFactoryInput, root: string): Promise<SemanticRuntimeInit> {
  const { settings, secrets, logger } = input;
  const embedding = settings.embedding;
  if (!embedding.enabled) return disabledSemantic();
  if (!embedding.model) return disabledSemantic(["embedding.enabled=true 但 embedding.model 为空，语义层未启用。"]);
  const secretValues = collectSecretStrings(secrets);
  try {
    const runtime = await probeEmbeddingProvider(embedding, secrets.embedding.api_key, logger);
    const probe: SemanticProbe = {
      attempted: true,
      ok: runtime.probe.ok && Boolean(runtime.probe.dim),
      detail: probeDetail(runtime.probe.detail, secretValues, root),
    };
    if (runtime.dim <= 0) {
      return failedSemantic(probe, runtime.probe.detail ?? "embedding 探针失败", secretValues, root);
    }
    return { provider: runtime.provider, dim: runtime.dim, probe, warnings: [] };
  } catch (error) {
    return failedSemantic({ attempted: true }, errorText(error), secretValues, root);
  }
}

type ExtensionCounts = NonNullable<DependencyStatus["extensions"]>;

interface LoadedRuntimeExtensions {
  objects: ReadonlyMap<string, unknown> | undefined;
  counts: ExtensionCounts;
  warnings: string[];
}

function closeFormalResources(
  storeRuntime: FetchStoreRuntime,
  pool: BrowserPool | undefined,
  services: ExtensionServices | undefined,
): Promise<void> {
  services?.close();
  resetExternalEngineProvidersForTests();
  storeRuntime.close();
  return pool ? pool.closeAll() : Promise.resolve();
}

function extensionCountsOf(
  loadedExtensions: Awaited<ReturnType<typeof loadExtensions>>,
  secretValues: readonly string[],
  root: string,
): ExtensionCounts {
  return {
    loadedFetch: loadedExtensions.fetch.length,
    loadedEngines: loadedExtensions.engines.length,
    errors: loadedExtensions.errors.map((error) => ({
      id: error.id,
      error: sanitizeMessage(error.error, secretValues, root),
    })),
  };
}

async function loadRuntimeExtensions(
  input: RuntimeFactoryInput,
  root: string,
  services: ExtensionServices,
): Promise<LoadedRuntimeExtensions> {
  const { settings, secrets, logger } = input;
  const secretValues = collectSecretStrings(secrets);
  try {
    const loadedExtensions = await loadExtensions(root, {
      services,
      extensionConfig: settings.extensions,
      extensionSecrets: secrets.extensions,
    });
    for (const error of loadedExtensions.errors) {
      logger.warn(`扩展 ${error.id} 加载失败：${sanitizeMessage(error.error, secretValues, root)}`);
    }
    setExternalEngineProviders(loadedExtensions.engines);
    return {
      objects: loadedExtensions.objects,
      counts: extensionCountsOf(loadedExtensions, secretValues, root),
      warnings: [],
    };
  } catch (error) {
    services.close();
    resetExternalEngineProvidersForTests();
    const message = sanitizeMessage(errorText(error), secretValues, root);
    return {
      objects: undefined,
      counts: { loadedFetch: 0, loadedEngines: 0, errors: [{ id: "extensions", error: message }] },
      warnings: [`第三方扩展加载失败，继续使用内置实现：${message}`],
    };
  }
}

function appendCatalogDiagnostics(
  warnings: string[],
  catalog: ReturnType<typeof catalogFor>,
  secretValues: readonly string[],
  root: string,
): void {
  for (const warning of catalog.warnings) warnings.push(sanitizeMessage(warning, secretValues, root));
  for (const conflict of catalog.conflicts) warnings.push(sanitizeMessage(conflict.message, secretValues, root));
}

function embeddingDependency(
  settings: Settings,
  semantic: SemanticRuntimeInit,
): NonNullable<DependencyStatus["embedding"]> {
  return {
    enabledRequested: settings.embedding.enabled,
    enabledActual: semantic.provider !== null,
    ...(settings.embedding.provider ? { provider: settings.embedding.provider } : {}),
    ...(settings.embedding.model ? { model: settings.embedding.model } : {}),
    probed: semantic.probe.attempted,
    ...(semantic.probe.ok !== undefined ? { probeOk: semantic.probe.ok } : {}),
    ...(semantic.probe.detail ? { detail: semantic.probe.detail } : {}),
  };
}

function buildRuntimeDependencies(
  settings: Settings,
  secrets: Secrets,
  semantic: SemanticRuntimeInit,
  extensionCounts: ExtensionCounts,
): DependencyStatus {
  return {
    search: {
      maxResults: settings.search.max_results,
      maxResultsCap: settings.search.max_results_cap,
      maxConcurrent: settings.search.max_concurrent,
      fanoutDefault: settings.search.fanout_default,
    },
    embedding: embeddingDependency(settings, semantic),
    extensions: extensionCounts,
    secretsConfigured: secretsConfiguredList(secrets),
  };
}

async function createFormalRuntime(input: RuntimeFactoryInput): Promise<SearchRuntimeHandle> {
  const { loaded, settings, secrets, logger } = input;
  const secretValues = collectSecretStrings(secrets);
  const root = process.cwd();
  const warnings: string[] = sanitizeLoadedWarnings(loaded.warnings, loaded, secretValues, root);
  const storeRuntime = createFetchStoreRuntime(settings, logger, { sweep: false });
  let pool: BrowserPool | undefined;
  let services: ExtensionServices | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= closeFormalResources(storeRuntime, pool, services);
    return closing;
  };
  try {
    const browserPool = createBrowserPool(settings, secrets, logger);
    pool = browserPool;
    const semantic = await initSemanticRuntime(input, root);
    warnings.push(...semantic.warnings);
    services = createExtensionServices(
      root,
      settings.plugin_cache,
      logger,
      extensionRuntimeResources({
        settings,
        provider: semantic.provider,
        dim: semantic.dim,
        pool: browserPool,
        store: storeRuntime.store,
      }),
    );
    const extensions = await loadRuntimeExtensions(input, root, services);
    warnings.push(...extensions.warnings);

    const service = createRuntimeSearchService(settings, secrets, logger, {
      embeddingProvider: semantic.provider,
      metricsSink: input.metricsSink,
      objectPlugins: extensions.objects,
      files: createReverseImageFiles(storeRuntime.store, settings.search.reverse_image.local_max_bytes),
    });

    const catalog = catalogFor(settings, secrets);
    appendCatalogDiagnostics(warnings, catalog, secretValues, root);
    const status: RuntimeStatus = {
      boundary: "service",
      sources: buildSources(catalog),
      dependencies: buildRuntimeDependencies(settings, secrets, semantic, extensions.counts),
      warnings,
    };

    return {
      status,
      search: (params) => service.search(params),
      single: (request) => service.single(request),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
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
  return { id, create: async (input) => create(input) };
}

export function defaultLogger(): Logger {
  return new Logger("error");
}

export function boundaryOfHandle(handle: SearchRuntimeHandle): MeasurementBoundary {
  return handle.status.boundary;
}
