import type { SearchPage } from "../engines/provider.js";
import type { SourceCatalog } from "../engines/source-catalog.js";
import { isBlocked } from "../filter/domain-filter.js";
import type { SearchSettings } from "../settings/index.js";
import { cleanResults, type CleanResult } from "./clean.js";
import type { EmbeddingProvider } from "./embedding/provider.js";
import type { EmbedResult } from "./embedding/types.js";
import {
  publishImage,
  type LocalImage,
  type PublishResult,
} from "./image-publish.js";
import type { PreparedSearch } from "./request-plan.js";
import {
  executeRoutePlan,
  type SchedulerDeps,
  type SchedulerRequest,
  type ScheduleResult,
} from "./scheduler.js";
import type {
  RequestScope,
  SearchFailure,
} from "./service-types.js";

// ---- 懒启动：仅在确实调度到需要公网图片的源时发布本地图片 ----

interface LazyPublish {
  publicImageUrl?: () => Promise<string | undefined>;
  result(): PublishResult | undefined;
}

function createLazyPublish(
  publishConfig: SearchSettings["reverse_image"]["publish"],
  localImage: LocalImage | undefined,
  budget: RequestScope["budget"],
): LazyPublish {
  let pending: Promise<PublishResult> | undefined;
  let result: PublishResult | undefined;
  let publicImageUrl: (() => Promise<string | undefined>) | undefined;
  if (localImage && publishConfig.enabled) {
    const image = localImage;
    publicImageUrl = async (): Promise<string | undefined> => {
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
  return { publicImageUrl, result: () => result };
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
}

function categoriesForSources(shape: PreparedSearch["shape"]): string[] {
  if (!shape.reverseCategory) return shape.categories;
  const canonical = shape.reverseCategory;
  const lower = canonical.toLowerCase();
  return shape.categories.map((category) =>
    category.trim().toLowerCase() === lower ? canonical : category,
  );
}

function mergeSchedules(
  plan: PreparedSearch["plan"],
  runs: readonly ScheduleResult[],
): ScheduleResult {
  if (runs.length === 1) return runs[0]!;
  return {
    plan,
    outcomes: runs.flatMap((run) => run.outcomes),
    sourceMetrics: runs.flatMap((run) => run.sourceMetrics),
    canceled: runs.some((run) => run.canceled),
    timedOut: runs.some((run) => run.timedOut),
    usable: runs.some((run) => run.usable),
  };
}

async function executeQueries(
  prepared: PreparedSearch,
  schedulerReq: SchedulerRequest,
  deps: SchedulerDeps,
): Promise<ScheduleResult> {
  const runs: ScheduleResult[] = [];
  for (const query of prepared.queries) {
    runs.push(await executeRoutePlan(
      prepared.plan,
      { ...schedulerReq, query },
      deps,
    ));
  }
  return mergeSchedules(prepared.plan, runs);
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
    categories: categoriesForSources(shape),
    language: shape.effParams.language,
    safeSearch: shape.effParams.safeSearch,
    recallLimit: shape.effParams.recallLimit,
    ...(prepared.scope !== undefined ? { scope: prepared.scope } : {}),
    imageNeedsPublish: Boolean(localImage || shape.fileRef),
    ...(publish.publicImageUrl ? { publicImageUrl: publish.publicImageUrl } : {}),
    requestStartMs: metrics.tStart,
  };
  const deps: SchedulerDeps = {
    catalog,
    settings: runtime.deps.search,
    providerCtx,
    objectPlugins: runtime.searchDeps.objectPlugins,
    logger: runtime.logger,
    budget,
    sourceSemaphores: runtime.sourceSemaphores,
    clean: cleaner.clean,
    sourceState: runtime.sourceState,
    settingsDeps: runtime.deps,
  };
  const scheduled = await executeQueries(prepared, schedulerReq, deps);
  return {
    scheduled,
    cleanDurationMs: cleaner.durationMs(),
    queryEmbed,
    skipSemantic,
    publish: publish.result(),
  };
}
