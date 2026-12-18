import type { SearchPage } from "../engines/provider.js";
import type { SourceCatalog } from "../engines/source-catalog.js";
import { isBlocked } from "../filter/domain-filter.js";
import type { SearchSettings } from "../settings/index.js";
import { raceWithAbort } from "../utils/timeout.js";
import { cleanResults, type CleanResult } from "./clean.js";
import type { EmbeddingProvider } from "./embedding/provider.js";
import type { EmbedResult } from "./embedding/types.js";
import {
  publishImage,
  type LocalImage,
  type PublishResult,
} from "./image-publish.js";
import type { PreparedSearch } from "./request-plan.js";
import { executeRoutePlan, type SchedulerRequest, type ScheduleResult } from "./scheduler.js";
import { validateExplicitFilters } from "./searxng-config.js";
import {
  budgetStopReason,
  canceledOutcome,
} from "./service-helpers.js";
import type {
  RequestScope,
  SearchFailure,
  SearxngConfigSnapshot,
} from "./service-types.js";

// ---- 懒启动：仅在真正需要时发布本地图片 / 探测 SearXNG 配置 ----

interface LazyPublish {
  queryForSearxng?: () => Promise<string | undefined>;
  result(): PublishResult | undefined;
}

function createLazyPublish(
  publishConfig: SearchSettings["reverse_image"]["publish"],
  localImage: LocalImage | undefined,
  budget: RequestScope["budget"],
): LazyPublish {
  let pending: Promise<PublishResult> | undefined;
  let result: PublishResult | undefined;
  let queryForSearxng: (() => Promise<string | undefined>) | undefined;
  if (localImage && publishConfig.enabled) {
    const image = localImage;
    queryForSearxng = async (): Promise<string | undefined> => {
      if (budget.exhausted) return undefined;
      pending ??= publishImage(
        publishConfig.endpoint,
        Math.min(publishConfig.timeout_ms, budget.remainingMs()),
        image,
        budget.signal,
      );
      result = await pending;
      return result.ok ? result.url : undefined;
    };
  }
  return { queryForSearxng, result: () => result };
}

interface LazyConfigProbe {
  probe(): Promise<SearxngConfigSnapshot | undefined>;
  snapshot(): SearxngConfigSnapshot | undefined;
}

function createLazyConfigProbe(
  loadConfig: RequestScope["runtime"]["getSearxngConfig"],
  signal: AbortSignal,
): LazyConfigProbe {
  let snapshot: SearxngConfigSnapshot | undefined;
  let pending: Promise<SearxngConfigSnapshot | undefined> | undefined;
  const probe = (): Promise<SearxngConfigSnapshot | undefined> => {
    pending ??= loadConfig(signal).then((config) => {
      if (config) snapshot = config;
      return config;
    });
    return pending;
  };
  return { probe, snapshot: () => snapshot };
}

function semanticDisabled(
  imageQuery: boolean,
  query: string,
  provider: EmbeddingProvider | null,
): boolean {
  return imageQuery || !query.trim() || !provider;
}

/** 仅为本次文本候选预取查询向量，重排与历史索引独立。 */
function startQueryEmbedding(
  provider: EmbeddingProvider | null,
  query: string,
  skipSemantic: boolean,
  signal: AbortSignal,
): Promise<EmbedResult> | undefined {
  if (skipSemantic || !provider) return undefined;
  const pending = provider.embed([query], "query", signal);
  pending.catch(() => undefined);
  return pending;
}

// ---- 单源清洗器（累计过滤耗时） ----

function createCleanRunner(
  scope: RequestScope,
  catalog: SourceCatalog,
): { clean(sourceId: string, page: SearchPage, engines?: string[][]): CleanResult; durationMs(): number } {
  let cleanDuration = 0;
  const resolveDomainFilter = scope.runtime.resolveDomainFilter;
  const minScore = scope.metrics.params.minScore;
  const clean = (sourceId: string, page: SearchPage, engines?: string[][]): CleanResult => {
    const source = catalog.byId.get(sourceId);
    const filter = resolveDomainFilter();
    const started = performance.now();
    try {
      return cleanResults(sourceId, page, {
        engines,
        sourceName: source?.name,
        minScore,
        shouldBlock: filter.enabled
          ? (host) => isBlocked(host, filter.blocked, filter.allowlist)
          : undefined,
      });
    } finally {
      cleanDuration += performance.now() - started;
    }
  };
  return { clean, durationMs: () => cleanDuration };
}

// ---- 调度阶段 ----

export interface ScheduledExecution {
  scheduled: ScheduleResult;
  cleanDurationMs: number;
  queryEmbed: Promise<EmbedResult> | undefined;
  skipSemantic: boolean;
  publish: PublishResult | undefined;
  searxngConfig: SearxngConfigSnapshot | undefined;
}

async function validateSearxngFilters(
  scope: RequestScope,
  prepared: PreparedSearch,
  probe: LazyConfigProbe,
): Promise<SearchFailure | undefined> {
  const stopped = budgetStopReason(scope.budget);
  if (stopped) return canceledOutcome(stopped, scope.budget.totalMs, scope.metrics.extra);
  let explicitConfig: SearxngConfigSnapshot | undefined;
  try {
    explicitConfig = await raceWithAbort(probe.probe(), scope.budget.signal);
  } catch {
    const reason = scope.budget.canceled ? "cancelled" : "budget";
    return canceledOutcome(reason, scope.budget.totalMs, scope.metrics.extra);
  }
  const plan = prepared.plan;
  return validateExplicitFilters(
    { ...prepared.shape.effParams, engines: plan.searxngEngines!.join(",") },
    explicitConfig,
  );
}

function searxngDisabled(
  localImage: LocalImage | undefined,
  fileRef: string | undefined,
  queryForSearxng: (() => Promise<string | undefined>) | undefined,
): boolean {
  return Boolean((localImage || fileRef) && !queryForSearxng);
}

export async function executeSearchPlan(
  scope: RequestScope,
  prepared: PreparedSearch,
): Promise<ScheduledExecution | SearchFailure> {
  const { runtime, metrics, budget } = scope;
  const { catalog, providerCtx, shape, localImage, query, plan } = prepared;
  const publish = createLazyPublish(
    runtime.deps.search.reverse_image.publish,
    localImage,
    budget,
  );
  const disableSearxng = searxngDisabled(localImage, shape.fileRef, publish.queryForSearxng);
  const probe = createLazyConfigProbe(runtime.getSearxngConfig, budget.signal);
  if (plan.searxngEngines?.length && !disableSearxng) {
    const filterFailure = await validateSearxngFilters(scope, prepared, probe);
    if (filterFailure) return filterFailure;
    const stopped = budgetStopReason(budget);
    if (stopped) return canceledOutcome(stopped, budget.totalMs, metrics.extra);
  }
  const skipSemantic = semanticDisabled(shape.imageQuery, query, runtime.provider);
  const queryEmbed = startQueryEmbedding(
    runtime.provider,
    query,
    skipSemantic,
    budget.signal,
  );
  const cleaner = createCleanRunner(scope, catalog);
  const schedulerReq: SchedulerRequest = {
    query,
    categories: shape.categories,
    language: shape.effParams.language,
    safeSearch: shape.effParams.safeSearch,
    recallLimit: shape.effParams.recallLimit,
    searxngCategories: prepared.searxngCategories,
    searxngEngines: plan.searxngEngines,
    queryForSearxng: publish.queryForSearxng,
    disableSearxng,
    requestStartMs: metrics.tStart,
  };
  const scheduled = await executeRoutePlan(plan, schedulerReq, {
    catalog,
    settings: runtime.deps.search,
    searxng: runtime.deps.searxng,
    providerCtx,
    objectPlugins: runtime.searchDeps.objectPlugins,
    logger: runtime.logger,
    budget,
    state: runtime.sourceState,
    sourceSemaphores: runtime.sourceSemaphores,
    clean: cleaner.clean,
    prepareSearxng: () => probe.probe(),
  });
  return {
    scheduled,
    cleanDurationMs: cleaner.durationMs(),
    queryEmbed,
    skipSemantic,
    publish: publish.result(),
    searxngConfig: probe.snapshot(),
  };
}
