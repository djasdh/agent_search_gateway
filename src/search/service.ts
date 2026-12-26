import type { Logger } from "../logger.js";
import { createSourceState } from "../sources/state.js";
import { Semaphore } from "../utils/semaphore.js";
import { runSearchRequest, runSingleSourceRequest } from "./search-runner.js";
import { readSearchPage } from "./pagination.js";
import type {
  DomainFilterSource,
  SearchDeps,
  SearchOutcome,
  SearchParams,
  SearchRuntime,
  SearchService,
  SearchSettingsDeps,
} from "./service-types.js";
import type { PublicSearchCandidate } from "./clean.js";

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
  const { search: searchSettings, rerank } = deps;
  const sem = new Semaphore(searchSettings.max_concurrent);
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
  function search(params: SearchParams & { page: number }): Promise<SearchOutcome<PublicSearchCandidate>>;
  function search(params: SearchParams): Promise<SearchOutcome>;
  async function search(params: SearchParams): Promise<SearchOutcome | SearchOutcome<PublicSearchCandidate>> {
    if (params.page === undefined) return runSearchRequest(runtime, params);
    return readSearchPage(searchDeps.pageStore, params);
  }
  return {
    search,
    single: (request) => runSingleSourceRequest(runtime, request),
  };
}
