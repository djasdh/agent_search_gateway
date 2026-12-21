/** 仓库名、来源与 GitHub 仓库标识的统一校验/归一化。 */

import path from "node:path";
import { isValidExtensionId } from "../manifest.js";
import {
  assertAllowedKeys,
  failInvalid,
  hasOwn,
  isRecord,
} from "./errors.js";
import type { Origin, Repository } from "./types.js";

export const REPOSITORY_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;
const RESERVED_ADAPTER_IDS = new Set(["web", "file"]);
export const OFFICIAL_REPO = "djasdh/asg-adapters";

export function isValidRepositoryName(value: unknown): value is string {
  return typeof value === "string" && REPOSITORY_NAME_RE.test(value);
}

export function isValidGitHubRepo(value: unknown): value is string {
  if (typeof value !== "string" || !GITHUB_REPO_RE.test(value)) return false;
  const parts = value.split("/");
  const name = parts[1];
  return name !== undefined && name !== "." && name !== "..";
}

/** 适配器 ID：网关 V2 ID 规则并排除保留命名空间 web/file。 */
export function isValidAdapterId(value: unknown): value is string {
  return typeof value === "string" && isValidExtensionId(value) && !RESERVED_ADAPTER_IDS.has(value);
}

function assertHttpsInput(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    failInvalid(`${label}.url 必须是非空 HTTPS 地址`);
  }
  if (/[\u0000-\u001f\u007f\s]/u.test(value)) {
    failInvalid(`${label}.url 不能包含空白或控制字符`);
  }
  if (value.includes("?") || value.includes("#")) {
    failInvalid(`${label}.url 不能包含查询参数或片段`);
  }
}

function parseHttpsUrl(value: string, label: string): URL {
  try {
    return new URL(value);
  } catch {
    return failInvalid(`${label}.url 不是合法 URL`);
  }
}

function assertHttpsAuthority(url: URL, label: string): void {
  if (url.protocol !== "https:") failInvalid(`${label}.url 只允许 https`);
  if (url.username !== "" || url.password !== "") {
    failInvalid(`${label}.url 不允许包含用户名或密码`);
  }
  if (!url.hostname) failInvalid(`${label}.url 缺少主机名`);
  if (/%2e%2e|%2f|%5c/i.test(url.pathname)) {
    failInvalid(`${label}.url 路径包含不允许的转义序列`);
  }
}

function assertHttpsLocation(url: URL, label: string): void {
  if (url.search !== "" || url.hash !== "") {
    failInvalid(`${label}.url 不能包含查询参数或片段`);
  }
}

function normalizeHttpsUrl(value: unknown, label: string): string {
  assertHttpsInput(value, label);
  const url = parseHttpsUrl(value, label);
  assertHttpsAuthority(url, label);
  assertHttpsLocation(url, label);
  const pathname = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${pathname}`;
}

function normalizeLocalPath(value: unknown, label: string, baseRoot?: string): string {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) {
    failInvalid(`${label}.path 必须是非空本地目录路径`);
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    failInvalid(`${label}.path 不能包含控制字符`);
  }
  if (path.isAbsolute(value)) return path.normalize(value);
  return path.resolve(baseRoot ?? process.cwd(), value);
}

function gitRefSyntaxInvalid(value: string): boolean {
  if (/[~^:?*\\[]/u.test(value)) return true;
  if (value.includes("..") || value.includes("@{") || value.includes("//")) return true;
  return value === "@" || value.startsWith("/") || value.endsWith("/");
}

export function validateGitRef(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    failInvalid(`${label} 必须是 1-256 个字符的 Git 引用`);
  }
  if (value !== value.trim() || /[\u0000-\u0020\u007f]/u.test(value)) {
    failInvalid(`${label} 不能包含空白或控制字符`);
  }
  if (gitRefSyntaxInvalid(value)) {
    failInvalid(`${label} 不是合法的 Git 分支、标签或提交引用`);
  }
  return value;
}

export function normalizeOrigin(
  raw: unknown,
  label: string,
  baseRoot?: string,
  extraKeys: readonly string[] = [],
): Origin {
  if (!isRecord(raw)) failInvalid(`${label} 必须是对象`);
  if (raw.type === "github") {
    assertAllowedKeys(raw, ["type", "repo", ...extraKeys], label);
    if (!isValidGitHubRepo(raw.repo)) failInvalid(`${label}.repo 必须为 owner/name`);
    return { type: "github", repo: raw.repo.toLowerCase() };
  }
  if (raw.type === "https") {
    assertAllowedKeys(raw, ["type", "url", ...extraKeys], label);
    return { type: "https", url: normalizeHttpsUrl(raw.url, label) };
  }
  if (raw.type === "local") {
    assertAllowedKeys(raw, ["type", "path", ...extraKeys], label);
    return { type: "local", path: normalizeLocalPath(raw.path, label, baseRoot) };
  }
  return failInvalid(`${label}.type 必须是 github / https / local`);
}

function normalizedRepositoryRef(
  raw: Record<string, unknown>,
  origin: Origin,
  label: string,
): string | undefined {
  if (!hasOwn(raw, "ref") || raw.ref === undefined) return undefined;
  if (origin.type !== "github") failInvalid(`${label}.ref 仅适用于 github 来源`);
  return validateGitRef(raw.ref, `${label}.ref`);
}

export function normalizeRepository(
  raw: unknown,
  label: string,
  baseRoot?: string,
): Repository {
  if (!isRecord(raw)) failInvalid(`${label} 必须是对象`);
  assertAllowedKeys(raw, ["name", "origin", "enabled", "ref"], label);
  if (!isValidRepositoryName(raw.name)) {
    failInvalid(`${label}.name 必须匹配 ^[a-z][a-z0-9_-]{0,31}$`);
  }
  if (typeof raw.enabled !== "boolean") failInvalid(`${label}.enabled 必须是布尔值`);
  const origin = normalizeOrigin(raw.origin, `${label}.origin`, baseRoot);
  const ref = normalizedRepositoryRef(raw, origin, label);
  const out: Repository = { name: raw.name, origin, enabled: raw.enabled };
  if (ref !== undefined) out.ref = ref;
  return out;
}

export function cloneRepository(repository: Repository): Repository {
  return structuredClone(repository);
}

/** 稳定来源键：用于缓存隔离与收据来源比对，不包含仓库别名。 */
export function originKey(origin: Origin): string {
  if (origin.type === "github") return JSON.stringify(["github", origin.repo]);
  if (origin.type === "https") return JSON.stringify(["https", origin.url]);
  return JSON.stringify(["local", origin.path]);
}
