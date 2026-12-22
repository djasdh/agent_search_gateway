/** 静态仓库远端/本地元数据与包文件的受控读取入口。 */

import { GATEWAY_VERSION } from "../../version.js";
import {
  GITHUB_REVISION_RE,
  MAX_PACKAGE_FILE_BYTES,
  MAX_REPOSITORY_DOCUMENT_BYTES,
} from "./constants.js";
import {
  AdapterError,
  assertActive,
  errorMessage,
  failIntegrity,
  failInvalid,
  failUnavailable,
  isCancellation,
  isRecord,
} from "./errors.js";
import { readStrictFileUnder } from "./safe-fs.js";
import { fetchHttpsBytes, TransportError } from "./transport.js";
import type { CatalogEntry, Repository } from "./types.js";
import { parseCatalogBytes, parseRepositoryDocumentBytes } from "./validate.js";

const USER_AGENT = `asg/${GATEWAY_VERSION}`;

function baseHeaders(accept: string): Headers {
  const headers = new Headers();
  headers.set("User-Agent", USER_AGENT);
  headers.set("Accept", accept);
  headers.set("Accept-Encoding", "identity");
  return headers;
}

function githubToken(): string | undefined {
  const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
  if (!token) return undefined;
  if (/[\u0000-\u001f\u007f]/u.test(token)) {
    failUnavailable("GitHub 访问令牌格式不合法");
  }
  return token;
}

function githubCommitHeaders(): Headers {
  // GitHub 官方提交 SHA 媒体类型：响应仅 40 位 SHA；解析仍兼容 JSON 响应。
  const headers = baseHeaders("application/vnd.github.sha");
  headers.set("X-GitHub-Api-Version", "2022-11-28");
  const token = githubToken();
  if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

function packageHeaders(): Headers {
  return baseHeaders("application/octet-stream");
}

/** 在已归一化的仓库根 URL 后拼接固定相对路径片段。 */
export function joinHttpsPath(baseUrl: string, segments: readonly string[]): string {
  const url = new URL(baseUrl);
  const suffix = segments.map((segment) => encodeURIComponent(segment)).join("/");
  const prefix = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${prefix}/${suffix}`;
}

export function githubRawFileUrl(
  repo: string,
  revision: string,
  segments: readonly string[],
): string {
  return joinHttpsPath(`https://raw.githubusercontent.com/${repo}/${revision}`, segments);
}

function metadataStatusFailure(status: number, label: string): never {
  if (status === 404 || status === 410) failInvalid(`${label} 不存在`);
  return failUnavailable(`${label} 读取失败（HTTP ${status}）`);
}

function retryOptions(
  error: TransportError,
  stage: string,
  file: string,
): {
  retryable: boolean;
  stage: string;
  file: string;
  timeoutMs?: number;
  elapsedMs?: number;
} {
  return {
    retryable: error.kind === "network" || error.kind === "timeout",
    stage,
    file,
    ...(error.timeoutMs !== undefined ? { timeoutMs: error.timeoutMs } : {}),
    ...(error.elapsedMs !== undefined ? { elapsedMs: error.elapsedMs } : {}),
  };
}

function metadataTransportFailure(error: unknown, label: string): never {
  if (isCancellation(error)) throw error;
  if (error instanceof AdapterError) throw error;
  if (error instanceof TransportError) {
    failUnavailable(
      `${label} 读取失败：${error.message}`,
      retryOptions(error, "读取仓库元数据", label),
    );
  }
  return failUnavailable(`${label} 读取失败：${errorMessage(error)}`);
}

async function fetchMetadataBytes(
  url: string,
  label: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  try {
    const result = await fetchHttpsBytes(url, {
      headers: baseHeaders("application/json"),
      signal,
      limit: MAX_REPOSITORY_DOCUMENT_BYTES,
    });
    if (result.status >= 200 && result.status < 300) return result.bytes;
    return metadataStatusFailure(result.status, label);
  } catch (error) {
    return metadataTransportFailure(error, label);
  }
}

function commitTransportFailure(error: unknown): never {
  if (isCancellation(error)) throw error;
  if (error instanceof AdapterError) throw error;
  if (error instanceof TransportError) {
    failUnavailable(
      `GitHub 提交解析失败：${error.message}`,
      retryOptions(error, "解析仓库提交", "GitHub 提交"),
    );
  }
  return failUnavailable("GitHub 提交解析失败");
}

async function requestGitHubCommit(url: string, signal?: AbortSignal): Promise<Buffer> {
  try {
    const result = await fetchHttpsBytes(url, {
      headers: githubCommitHeaders(),
      signal,
      limit: MAX_REPOSITORY_DOCUMENT_BYTES,
    });
    if (result.status >= 200 && result.status < 300) return result.bytes;
    return failUnavailable(`GitHub 提交解析失败（HTTP ${result.status}）`);
  } catch (error) {
    return commitTransportFailure(error);
  }
}

function isCommitRecord(raw: unknown): raw is { sha: string } {
  if (!isRecord(raw) || typeof raw.sha !== "string") return false;
  return GITHUB_REVISION_RE.test(raw.sha);
}

function parseGitHubCommitBytes(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  } catch {
    return failUnavailable("GitHub 提交响应不是合法 UTF-8");
  }
  if (GITHUB_REVISION_RE.test(text)) return text;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return failUnavailable("GitHub 提交响应既不是提交 SHA 也不是合法 JSON");
  }
  if (!isCommitRecord(raw)) {
    failUnavailable("GitHub 提交响应缺少合法的 40 位提交 SHA");
  }
  return raw.sha;
}

/** 解析 GitHub ref 为单个锁定提交 SHA；仅访问 api.github.com 携带令牌。 */
export async function resolveGitHubCommit(
  repo: string,
  ref: string,
  signal?: AbortSignal,
): Promise<string> {
  const encodedRef = encodeURIComponent(ref);
  const url = `https://api.github.com/repos/${repo}/commits/${encodedRef}`;
  const bytes = await requestGitHubCommit(url, signal);
  return parseGitHubCommitBytes(bytes);
}

function metadataReadFailure(kind: string, label: string): never {
  if (kind === "missing_root" || kind === "io") {
    failUnavailable(`本地仓库不可访问，无法读取 ${label}`);
  }
  if (kind === "too_large") failInvalid(`${label} 超过大小上限`);
  if (kind === "unsafe") failInvalid(`${label} 路径不安全（禁止符号链接）`);
  return failInvalid(`${label} 不存在`);
}

/** 本地仓库元数据严格读取：仅普通文件、根目录内固定路径。 */
export async function readLocalDocumentBytes(
  originPath: string,
  segments: readonly string[],
  label: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  assertActive(signal);
  const result = await readStrictFileUnder(originPath, segments, MAX_REPOSITORY_DOCUMENT_BYTES);
  assertActive(signal);
  if (result.ok) return result.bytes;
  return metadataReadFailure(result.kind, label);
}

function packageLocalFailure(kind: string, file: string): never {
  if (kind === "missing_root" || kind === "io") {
    failUnavailable(`本地仓库不可访问，无法读取包文件：${file}`);
  }
  if (kind === "missing") failIntegrity(`包文件不存在：${file}`);
  if (kind === "too_large") failIntegrity(`包文件超过大小上限：${file}`);
  return failIntegrity(`包文件路径不安全（禁止符号链接）：${file}`);
}

/** 本地包文件严格读取：调用方限定文件名，拒绝符号链接与超长文件。 */
export async function readLocalPackageBytes(
  originPath: string,
  id: string,
  file: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  assertActive(signal);
  const result = await readStrictFileUnder(
    originPath,
    ["adapters", id, file],
    MAX_PACKAGE_FILE_BYTES,
  );
  assertActive(signal);
  if (result.ok) return result.bytes;
  return packageLocalFailure(result.kind, file);
}

function packageTransportFailure(error: unknown, file: string): never {
  if (isCancellation(error)) throw error;
  if (error instanceof AdapterError) throw error;
  if (error instanceof TransportError) {
    if (error.kind === "network" || error.kind === "timeout") {
      failUnavailable(
        `读取包文件失败：${error.message}`,
        retryOptions(error, "读取包文件", file),
      );
    }
    return failIntegrity(
      `包文件读取被拒绝：${error.message}`,
      { stage: "读取包文件", file },
    );
  }
  return failUnavailable(`读取包文件失败：${errorMessage(error)}`, {
    stage: "读取包文件",
    file,
  });
}

function packageStatusFailure(status: number, file: string): never {
  if (status === 404 || status === 410) failIntegrity(`包文件不存在：${file}`);
  return failUnavailable(`读取包文件失败（HTTP ${status}）`);
}

/** HTTPS 包文件读取：无认证头、有界读取，拒绝不安全重定向。 */
export async function fetchHttpsPackageBytes(
  url: string,
  file: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  try {
    const result = await fetchHttpsBytes(url, {
      headers: packageHeaders(),
      signal,
      limit: MAX_PACKAGE_FILE_BYTES,
    });
    if (result.status >= 200 && result.status < 300) return result.bytes;
    return packageStatusFailure(result.status, file);
  } catch (error) {
    return packageTransportFailure(error, file);
  }
}

async function fetchRemoteDocs(baseUrl: string, signal?: AbortSignal): Promise<CatalogEntry[]> {
  const repoDocBytes = await fetchMetadataBytes(
    joinHttpsPath(baseUrl, ["repository.json"]),
    "repository.json",
    signal,
  );
  parseRepositoryDocumentBytes(repoDocBytes);
  const indexBytes = await fetchMetadataBytes(
    joinHttpsPath(baseUrl, ["catalog", "index.json"]),
    "catalog/index.json",
    signal,
  );
  return parseCatalogBytes(indexBytes, "catalog/index.json");
}

async function fetchLocalDocs(
  originPath: string,
  signal?: AbortSignal,
): Promise<CatalogEntry[]> {
  const repoDocBytes = await readLocalDocumentBytes(
    originPath,
    ["repository.json"],
    "repository.json",
    signal,
  );
  parseRepositoryDocumentBytes(repoDocBytes);
  const indexBytes = await readLocalDocumentBytes(
    originPath,
    ["catalog", "index.json"],
    "catalog/index.json",
    signal,
  );
  return parseCatalogBytes(indexBytes, "catalog/index.json");
}

async function fetchGithubDocs(
  repo: string,
  revision: string,
  signal?: AbortSignal,
): Promise<CatalogEntry[]> {
  const base = `https://raw.githubusercontent.com/${repo}/${revision}`;
  return fetchRemoteDocs(base, signal);
}

/** 按来源读取最新声明与索引；GitHub 先解析 ref 为提交再固定该提交读取两个文件。 */
export async function fetchFreshRepository(
  repository: Repository,
  signal?: AbortSignal,
): Promise<{ entries: CatalogEntry[]; revision?: string }> {
  const origin = repository.origin;
  if (origin.type === "local") {
    const entries = await fetchLocalDocs(origin.path, signal);
    return { entries };
  }
  if (origin.type === "https") {
    const entries = await fetchRemoteDocs(origin.url, signal);
    return { entries };
  }
  const ref = repository.ref ?? "HEAD";
  const revision = await resolveGitHubCommit(origin.repo, ref, signal);
  assertActive(signal);
  const entries = await fetchGithubDocs(origin.repo, revision, signal);
  return { entries, revision };
}
