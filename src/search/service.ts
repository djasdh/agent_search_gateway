import type { Logger } from "../logger.js";
import { createSourceState } from "../sources/state.js";
import { Semaphore } from "../utils/semaphore.js";
import { runSearchRequest, runSingleSourceRequest } from "./search-runner.js";
import { readSearchPage } from "./pagination.js";
import type {
  DomainFilterSource,
  SearchDeps,
  SearchParams,
  SearchRuntime,
  SearchService,
  SearchSettingsDeps,
} from "./service-types.js";

export type {
  DomainFilterSource,
  SearchDeps,
  SearchMetrics,
  SearchOutcome,
  SearchParams,
  SearchService,
  SearchSettingsDeps,
  SingleSourceRequest,
  SingleSourceResult,
} from "./service-types.js";
export {
  canonicalizeCategories,
  isImageQuery,
  isReverseImageQuery,
  selectImageResults,
} from "./service-helpers.js";

export function createSearchService(
  deps: SearchSettingsDeps,
  domainFilter: DomainFilterSource,
  logger: Logger,
  searchDeps: SearchDeps = {},
): SearchService {
  const { search, rerank } = deps;
  const sem = new Semaphore(search.max_concurrent);
  const resolveDomainFilter = typeof domainFilter === "function" ? domainFilter : () => domainFilter;
  const sourceState = searchDeps.sourceState ?? createSourceState();
  const runtime: SearchRuntime = {
    deps,
    searchDeps,
    logger,
    sem,
    resolveDomainFilter,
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
    sourceSemaphores: new Map<string, Semaphore>(),
    loggedCatalogWarnings: new Set<string>(),
    metricsSink: searchDeps.metricsSink,
    sourceState,
  };
  return {
    search: async (params: SearchParams) => params.page === undefined
      ? runSearchRequest(runtime, params)
      : readSearchPage(searchDeps.pageStore, params),
    single: (request) => runSingleSourceRequest(runtime, request),
  };
}
