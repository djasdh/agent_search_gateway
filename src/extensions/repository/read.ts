/** 仓库快照与包文件原始字节读取。 */

import {
  saveRepositoryCache,
  readRepositoryCache,
  type RepositoryCacheData,
} from "./cache.js";
import { GITHUB_REVISION_RE } from "./constants.js";
import {
  ADAPTER_NOT_FOUND,
  AdapterError,
  assertActive,
  errorMessage,
  fail,
  failIntegrity,
  isCancellation,
  isRecord,
  REPOSITORY_INVALID,
  safeWarn,
} from "./errors.js";
import {
  cloneRepository,
  isValidAdapterId,
  normalizeRepository,
} from "./origin.js";
import {
  fetchFreshRepository,
  fetchHttpsPackageBytes,
  githubRawFileUrl,
  joinHttpsPath,
  readLocalPackageBytes,
} from "./remote.js";
import type { CatalogEntry, Repository, RepositorySnapshot } from "./types.js";

export interface ReadRepositoryOptions {
  /** true 时强制访问来源刷新；失败时若有上一份有效缓存则回退并告警。 */
  refresh?: boolean;
  signal?: AbortSignal;
  warn?: (message: string) => void;
}

const PACKAGE_FILES = new Set([
  "adapter.json",
  "asg-extension.json",
  "index.mjs",
  "gateway.yaml",
]);

function snapshotOf(
  repository: Repository,
  data: RepositoryCacheData,
): RepositorySnapshot {
  if (repository.origin.type === "github" && typeof data.revision !== "string") {
    failIntegrity("GitHub 仓库快照缺少锁定提交 revision");
  }
  const snapshot: RepositorySnapshot = {
    repository: cloneRepository(repository),
    entries: data.entries,
  };
  if (data.revision !== undefined) snapshot.revision = data.revision;
  return snapshot;
}

async function loadReadCache(
  root: string,
  repository: Repository,
  options: ReadRepositoryOptions,
): Promise<RepositoryCacheData | undefined> {
  try {
    return await readRepositoryCache(root, repository);
  } catch (error) {
    const corrupt = error instanceof AdapterError && error.code === REPOSITORY_INVALID;
    if (!corrupt || options.refresh !== true) throw error;
    safeWarn(options.warn, `仓库缓存损坏，已忽略并重新拉取：${errorMessage(error)}`);
    return undefined;
  }
}

async function fetchAndCacheSnapshot(
  root: string,
  repository: Repository,
  options: ReadRepositoryOptions,
): Promise<RepositorySnapshot> {
  const fresh = await fetchFreshRepository(repository, options.signal);
  assertActive(options.signal);
  await saveRepositoryCache(root, repository, fresh, options.warn, options.signal);
  assertActive(options.signal);
  return snapshotOf(repository, fresh);
}

/** 读取单个仓库的声明与索引快照；按需拉取并缓存，失败可回退上一份有效缓存。 */
export async function readRepository(
  root: string,
  repo: Repository,
  options: ReadRepositoryOptions = {},
): Promise<RepositorySnapshot> {
  assertActive(options.signal);
  const repository = normalizeRepository(repo, "repository", root);
  const cached = await loadReadCache(root, repository, options);
  assertActive(options.signal);
  if (cached && options.refresh !== true) return snapshotOf(repository, cached);
  try {
    return await fetchAndCacheSnapshot(root, repository, options);
  } catch (error) {
    if (isCancellation(error)) throw error;
    if (!cached) throw error;
    safeWarn(
      options.warn,
      `刷新失败，使用上一份有效缓存：${errorMessage(error)}`,
    );
    const snapshot = snapshotOf(repository, cached);
    snapshot.fallback = true;
    return snapshot;
  }
}

function hasAdapterEntry(
  entries: readonly CatalogEntry[],
  id: string,
): boolean {
  return entries.some(
    (entry) => isRecord(entry) && entry.adapterId === id,
  );
}

function assertSnapshotShape(snapshot: unknown): asserts snapshot is RepositorySnapshot {
  if (!isRecord(snapshot) || !isRecord(snapshot.repository) || !Array.isArray(snapshot.entries)) {
    failIntegrity("仓库快照结构不合法");
  }
}

function assertIdParam(id: unknown): asserts id is string {
  if (typeof id !== "string" || !isValidAdapterId(id)) {
    failIntegrity(`适配器 id 不合法：${String(id)}`);
  }
}

function assertFileParam(file: unknown): asserts file is string {
  if (typeof file !== "string" || !PACKAGE_FILES.has(file)) {
    failIntegrity(`不允许读取包文件：${String(file)}`);
  }
}

function assertPackageTarget(
  snapshot: unknown,
  id: string,
  file: string,
): RepositorySnapshot {
  assertSnapshotShape(snapshot);
  assertIdParam(id);
  assertFileParam(file);
  if (!hasAdapterEntry(snapshot.entries, id)) {
    fail(ADAPTER_NOT_FOUND, `仓库索引中不存在适配器：${id}`);
  }
  return snapshot;
}

async function readPackageBytes(
  repository: Repository,
  snapshot: RepositorySnapshot,
  id: string,
  file: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  const origin = repository.origin;
  if (origin.type === "local") {
    return readLocalPackageBytes(origin.path, id, file, signal);
  }
  if (origin.type === "https") {
    const url = joinHttpsPath(origin.url, ["adapters", id, file]);
    return fetchHttpsPackageBytes(url, file, signal);
  }
  if (typeof snapshot.revision !== "string" || !GITHUB_REVISION_RE.test(snapshot.revision)) {
    return failIntegrity("GitHub 快照缺少合法的 40 位提交 revision");
  }
  const url = githubRawFileUrl(origin.repo, snapshot.revision, [
    "adapters", id, file,
  ]);
  return fetchHttpsPackageBytes(url, file, signal);
}

/** 按白名单读取单个包文件的原始字节；只允许精确路径，校验 URL/重定向/大小/符号链接。 */
export async function readPackageFile(
  snapshot: RepositorySnapshot,
  id: string,
  file: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  assertActive(signal);
  const normalized = assertPackageTarget(snapshot, id, file);
  const repository = normalizeRepository(
    normalized.repository as unknown,
    "snapshot.repository",
  );
  return readPackageBytes(repository, normalized, id, file, signal);
}
