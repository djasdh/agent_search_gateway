import type { Logger } from "../logger.js";
import { Semaphore } from "../utils/semaphore.js";
import { createSearxngConfigLoader } from "./searxng-config.js";
import { runSearchRequest, runSingleSourceRequest } from "./search-runner.js";
import type {
  DomainFilterSource,
  SearchDeps,
  SearchParams,
  SearchRuntime,
  SearchService,
  SearchSettingsDeps,
} from "./service-types.js";
import { SourceRuntimeState } from "./source-state.js";

export type {
  DomainFilterSource,
  SearchDeps,
  SearchMetrics,
  SearchOutcome,
  SearchParams,
  SearchService,
  SearchSettingsDeps,
  SearxngConfigSnapshot,
  SingleSourceRequest,
  SingleSourceResult,
} from "./service-types.js";
export {
  canonicalizeCategories,
  isImageQuery,
  isReverseImageQuery,
  selectImageResults,
} from "./service-helpers.js";
export {
  unknownCategoryNote,
  validateExplicitFilters,
  zeroResultFilterNote,
} from "./searxng-config.js";

export function createSearchService(
  deps: SearchSettingsDeps,
  domainFilter: DomainFilterSource,
  logger: Logger,
  searchDeps: SearchDeps = {},
): SearchService {
  const { search, rerank, searxng } = deps;
  const sem = new Semaphore(search.max_concurrent);
  const resolveDomainFilter = typeof domainFilter === "function" ? domainFilter : () => domainFilter;
  const getSearxngConfig = createSearxngConfigLoader(searxng.url, logger);
  const runtime: SearchRuntime = {
    deps,
    searchDeps,
    logger,
    sem,
    resolveDomainFilter,
    getSearxngConfig,
    provider: searchDeps.embeddingProvider ?? null,
    diversity: {
      enabled: rerank.diversity.enabled,
      mmrLambda: rerank.diversity.mmr_lambda,
      maxPerDomain: rerank.diversity.max_per_domain,
    },
    authority: {
      enabled: rerank.authority.enabled,
      weight: rerank.authority.weight,
    },
    sourceState: new SourceRuntimeState(),
    sourceSemaphores: new Map<string, Semaphore>(),
    loggedCatalogWarnings: new Set<string>(),
    metricsSink: searchDeps.metricsSink,
  };
  return {
    search: (params: SearchParams) => runSearchRequest(runtime, params),
    single: (request) => runSingleSourceRequest(runtime, request),
  };
}
