/** 静态适配器仓库消费入口：配置、校验、缓存、快照与按文件名精确读取。 */

export { AdapterError } from "./errors.js";
export type { AdapterErrorOptions } from "./errors.js";
export type {
  CatalogCapability,
  CatalogEntry,
  CatalogFetchCapability,
  CatalogObjectCapability,
  CatalogSearchCapability,
  CatalogStatus,
  Origin,
  Repository,
  RepositorySnapshot,
} from "./types.js";
export {
  addRepository,
  getRepository,
  listRepositories,
  removeRepository,
  setRepositoryEnabled,
} from "./config.js";
export { readPackageFile, readRepository } from "./read.js";
export type { ReadRepositoryOptions } from "./read.js";
export {
  HTTPS_REQUEST_TIMEOUT_MS,
  MAX_PACKAGE_FILE_BYTES,
  MAX_REPOSITORY_CACHE_BYTES,
  MAX_REPOSITORY_DOCUMENT_BYTES,
} from "./constants.js";
