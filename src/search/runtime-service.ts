/**
 * 正式搜索服务工厂（T-05）：复用正式配置解析、凭据解析、源注册、路由、并发与结果处理。
 * bench/ 与运行期都应通过这里创建 SearchService，避免各自复制装配逻辑。
 */

import type { Logger } from "../logger.js";
import type { Secrets, Settings } from "../settings/index.js";
import { buildDomainFilter } from "../filter/domain-filter.js";
import {
  createSearchService,
  type DomainFilterSource,
  type SearchDeps,
  type SearchService,
  type SearchSettingsDeps,
} from "./service.js";

type ExtensionQuota = NonNullable<Settings["extensions"][string]["quota"]>;

/** 只提取扩展的 quota 切片给 sourcePolicy，避免私有 config/bindings 进入搜索运行期。 */
function extensionQuotaSlices(
  extensions: Settings["extensions"],
): Record<string, { quota: ExtensionQuota }> | undefined {
  const slices: Record<string, { quota: ExtensionQuota }> = {};
  for (const [engineId, entry] of Object.entries(extensions)) {
    if (entry.quota !== undefined) slices[engineId] = { quota: entry.quota };
  }
  return Object.keys(slices).length > 0 ? slices : undefined;
}

export function searchServiceDepsFromSettings(
  settings: Settings,
  secrets: Secrets,
): SearchSettingsDeps {
  const extensions = extensionQuotaSlices(settings.extensions);
  return {
    search: settings.search,
    rerank: settings.rerank,
    secrets: { search: secrets.search },
    fetch: settings.fetch,
    ...(extensions === undefined ? {} : { extensions }),
  };
}

export interface RuntimeSearchServiceOptions extends SearchDeps {
  domainFilter?: DomainFilterSource;
}

/**
 * 从正式 Settings/Secrets 创建搜索服务；默认按本次配置构建一份域名过滤器，
 * 显式传入的 domainFilter（包括服务端动态函数）原样复用。
 */
export function createRuntimeSearchService(
  settings: Settings,
  secrets: Secrets,
  logger: Logger,
  options: RuntimeSearchServiceOptions = {},
): SearchService {
  const domainFilter: DomainFilterSource = options.domainFilter ?? buildDomainFilter(
    settings.ad_filter.enabled,
    settings.ad_filter.level,
    settings.ad_filter.extra_domains,
    settings.ad_filter.hosts_file,
    settings.ad_filter.allowlist,
  );
  return createSearchService(
    searchServiceDepsFromSettings(settings, secrets),
    domainFilter,
    logger,
    options,
  );
}
