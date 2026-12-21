/** 仓库读取的大小上限：元数据、包文件与本地缓存均为有界读取。 */

/** repository.json / catalog/index.json 等元数据单文件上限（字节）。 */
export const MAX_REPOSITORY_DOCUMENT_BYTES = 16 * 1024 * 1024;

/** 单个包文件（adapter.json / asg-extension.json / index.mjs / gateway.yaml）上限（字节）。 */
export const MAX_PACKAGE_FILE_BYTES = 16 * 1024 * 1024;

/** 单个仓库缓存文件上限（字节）。 */
export const MAX_REPOSITORY_CACHE_BYTES = 32 * 1024 * 1024;

/** 每个 HTTPS 资源（含全部重定向与响应体读取）的总期限（毫秒）。 */
export const HTTPS_REQUEST_TIMEOUT_MS = 30_000;

export const GITHUB_REVISION_RE = /^[0-9a-f]{40}$/;
