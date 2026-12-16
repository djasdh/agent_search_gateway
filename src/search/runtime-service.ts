/**
 * 正式搜索服务工厂（T-05）：复用正式配置解析、凭据解析、源注册、路由、并发与结果处理。
 * bench/ 与运行期都应通过这里创建 SearchService，避免各自复制装配逻辑。
 */

import type { Logger } from "../logger.js";
import type { Secrets, Settings } from "../settings/index.js";
import { buildDomainFilter, type DomainFilter } from "../filter/domain-filter.js";
import {
  createSearchService,
  type DomainFilterSource,
  type SearchDeps,
  type SearchService,
  type SearchSettingsDeps,
} from "./service.js";
import type { EmbeddingProvider } from "./embedding/provider.js";
import type { CorpusStore } from "./embedding/store.js";

export function searchServiceDepsFromSettings(
  settings: Settings,
  secrets: Secrets,
): SearchSettingsDeps {
  return {
    search: settings.search,
    rerank: settings.rerank,
    searxng: settings.searxng,
    saucenao_api_key: secrets.search.reverse_image.saucenao.api_key,
    deepseek_api_key: secrets.search.deepseek.api_key,
    exa_api_key: secrets.search.exa.api_key,
    tavily_api_key: secrets.search.tavily.api_key,
    firecrawl_api_key: secrets.search.firecrawl.api_key,
    zhihu_api_key: secrets.search.zhihu.api_key,
    secrets: secrets as unknown as Record<string, unknown>,
  };
}

export interface RuntimeSearchServiceOptions {
  domainFilter?: DomainFilterSource;
  embeddingProvider?: EmbeddingProvider | null;
  corpus?: CorpusStore | null;
  recallK?: number;
  metricsSink?: (metrics: Parameters<NonNullable<SearchDeps["metricsSink"]>>[0]) => void;
}

/** 从正式 Settings/Secrets 创建搜索服务；默认使用正式配置构建域名过滤器。 */
export function createRuntimeSearchService(
  settings: Settings,
  secrets: Secrets,
  logger: Logger,
  options: RuntimeSearchServiceOptions = {},
): SearchService {
  const domainFilter: DomainFilterSource =
    options.domainFilter ??
    (() =>
      buildDomainFilter(
        settings.ad_filter.enabled,
        settings.ad_filter.level,
        settings.ad_filter.extra_domains,
        settings.ad_filter.hosts_file,
        settings.ad_filter.allowlist,
      ) as DomainFilter);
  return createSearchService(
    searchServiceDepsFromSettings(settings, secrets),
    domainFilter,
    logger,
    {
      ...(options.embeddingProvider !== undefined ? { embeddingProvider: options.embeddingProvider } : {}),
      ...(options.corpus !== undefined ? { corpus: options.corpus } : {}),
      ...(options.recallK !== undefined ? { recallK: options.recallK } : {}),
      ...(options.metricsSink ? { metricsSink: options.metricsSink } : {}),
    },
  );
}
