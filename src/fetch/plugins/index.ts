/**
 * 取件 provider 注册表入口。
 *
 * 平台能力由 `data/extensions` 下的外部扩展提供，启动时注入合并后的注册表；
 * provider 仅由 FetchService 在缓存前选择。
 */
export type {
  FetchCapability,
  FetchProvider,
  FetchProviderContext,
  FetchProviderRequirement,
  FetchProviderResult,
} from "./types.js";
export {
  createFetchProviderRegistry,
  FETCH_PROVIDER_SELECTION_ERROR_MESSAGE,
} from "./registry.js";
export type { FetchProviderRegistry } from "./registry.js";
