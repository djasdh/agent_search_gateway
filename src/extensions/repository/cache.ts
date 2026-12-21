/** 仓库索引缓存：按归一化 origin + 有效 ref 隔离，严格校验，原子写入并保留旧有效版本。 */

import { createHash } from "node:crypto";
import path from "node:path";
import { withWriteLock } from "../write-lock.js";
import { atomicWriteFile } from "./atomic.js";
import {
  GITHUB_REVISION_RE,
  MAX_REPOSITORY_CACHE_BYTES,
} from "./constants.js";
import {
  AdapterError,
  assertActive,
  assertAllowedKeys,
  errorMessage,
  failInvalid,
  failIntegrity,
  failUnavailable,
  isCancellation,
  isRecord,
  REPOSITORY_INVALID,
  safeWarn,
} from "./errors.js";
import { normalizeOrigin, originKey } from "./origin.js";
import { readStrictFileUnder } from "./safe-fs.js";
import type { CatalogEntry, Repository } from "./types.js";
import { parseCatalogEntries, parseJsonBytes } from "./validate.js";

const CACHE_DIR = "repository-cache";
const CACHE_KEYS = ["schemaVersion", "origin", "ref", "revision", "entries"] as const;

export interface RepositoryCacheData {
  entries: CatalogEntry[];
  revision?: string;
}

function effectiveRef(repository: Repository): string | null {
  if (repository.origin.type !== "github") return null;
  return repository.ref ?? "HEAD";
}

function cacheKeyOf(repository: Repository): string {
  const canonical = JSON.stringify([
    1,
    originKey(repository.origin),
    effectiveRef(repository),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

function cacheFilePath(root: string, key: string): string {
  return path.join(root, "data", CACHE_DIR, `${key}.json`);
}

function parseCachedRevision(raw: unknown, repository: Repository): string | null {
  if (repository.origin.type === "github") {
    if (typeof raw !== "string" || !GITHUB_REVISION_RE.test(raw)) {
      failInvalid("仓库缓存 revision 不是合法的 40 位提交 SHA");
    }
    return raw;
  }
  if (raw !== null) failInvalid("仓库缓存 revision 必须为空");
  return null;
}

function parseCachedOrigin(raw: unknown, repository: Repository, root: string): void {
  const origin = normalizeOrigin(raw, "仓库缓存.origin", root);
  if (originKey(origin) !== originKey(repository.origin)) {
    failInvalid("仓库缓存 origin 与请求来源不一致");
  }
}

function parseCacheRecord(raw: unknown, repository: Repository, root: string): RepositoryCacheData {
  if (!isRecord(raw)) failInvalid("仓库缓存顶层必须是对象");
  assertAllowedKeys(raw, CACHE_KEYS, "仓库缓存");
  if (raw.schemaVersion !== 1) failInvalid("仓库缓存 schemaVersion 只支持 1");
  parseCachedOrigin(raw.origin, repository, root);
  if (raw.ref !== effectiveRef(repository)) {
    failInvalid("仓库缓存 ref 与请求引用不一致");
  }
  const revision = parseCachedRevision(raw.revision, repository);
  const entries = parseCatalogEntries(raw.entries, "仓库缓存.entries");
  const data: RepositoryCacheData = { entries };
  if (revision !== null) data.revision = revision;
  return data;
}

function cacheReadFailure(kind: string): undefined {
  if (kind === "missing" || kind === "missing_root") return undefined;
  if (kind === "io") failUnavailable("无法读取仓库缓存");
  return failInvalid("仓库缓存损坏、路径不安全或超过大小上限");
}

/** 读取并校验仓库缓存；缺失返回 undefined，结构损坏抛 REPOSITORY_INVALID。 */
export async function readRepositoryCache(
  root: string,
  repository: Repository,
): Promise<RepositoryCacheData | undefined> {
  const key = cacheKeyOf(repository);
  const fileSegments = ["data", CACHE_DIR, `${key}.json`];
  const result = await readStrictFileUnder(root, fileSegments, MAX_REPOSITORY_CACHE_BYTES);
  if (!result.ok) return cacheReadFailure(result.kind);
  let raw: unknown;
  try {
    raw = parseJsonBytes(result.bytes, "仓库缓存");
  } catch (error) {
    if (error instanceof AdapterError && error.code === REPOSITORY_INVALID) throw error;
    return failInvalid("仓库缓存不是合法 JSON");
  }
  return parseCacheRecord(raw, repository, root);
}

function buildCacheRecord(repository: Repository, data: RepositoryCacheData): string {
  const revision = repository.origin.type === "github" ? data.revision : null;
  if (repository.origin.type === "github") {
    if (typeof revision !== "string" || !GITHUB_REVISION_RE.test(revision)) {
      failIntegrity("GitHub 仓库快照缺少合法的锁定提交 SHA");
    }
  }
  return JSON.stringify({
    schemaVersion: 1,
    origin: { ...repository.origin },
    ref: effectiveRef(repository),
    revision,
    entries: data.entries,
  });
}

/** 原子写入有效缓存；缓存写失败降级为告警，不影响本次读取结果。 */
export async function saveRepositoryCache(
  root: string,
  repository: Repository,
  data: RepositoryCacheData,
  warn?: (message: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const key = cacheKeyOf(repository);
  const payload = buildCacheRecord(repository, data);
  try {
    await withWriteLock(
      root,
      `repository:cache:${key}`,
      async () => {
        assertActive(signal);
        await atomicWriteFile(cacheFilePath(root, key), payload, { rejectSymlink: false });
      },
      signal,
    );
  } catch (error) {
    if (isCancellation(error)) throw error;
    safeWarn(warn, `仓库缓存写入失败：${errorMessage(error)}`);
  }
}
