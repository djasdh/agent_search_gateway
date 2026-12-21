/** 消费端仓库配置 `<root>/repositories.yaml`：严格解析、原子写回与仓库别名管理。 */

import fsp from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { withWriteLock } from "../write-lock.js";
import { atomicWriteFile } from "./atomic.js";
import {
  AdapterError,
  assertAllowedKeys,
  errorMessage,
  fail,
  failInvalid,
  failUnavailable,
  hasOwn,
  isRecord,
  REPOSITORY_NOT_FOUND,
} from "./errors.js";
import {
  cloneRepository,
  isValidGitHubRepo,
  isValidRepositoryName,
  normalizeOrigin,
  OFFICIAL_REPO,
  validateGitRef,
} from "./origin.js";
import { readStrictFileUnder } from "./safe-fs.js";
import type { Origin, Repository } from "./types.js";

const CONFIG_FILE = "repositories.yaml";
const CONFIG_LOCK_KEY = "repository:config";
const MAX_CONFIG_BYTES = 1024 * 1024;
const CONFIG_KEYS = ["version", "repositories"] as const;
const TYPE_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ["github", ["type", "repo", "ref", "enabled"]],
  ["https", ["type", "url", "enabled"]],
  ["local", ["type", "path", "enabled"]],
]);

function repositoryRecord(
  name: string,
  origin: Origin,
  enabled: boolean,
  ref?: string,
): Repository {
  return ref === undefined ? { name, origin, enabled } : { name, origin, enabled, ref };
}

function defaultOfficial(): Repository {
  return repositoryRecord(
    "official",
    { type: "github", repo: OFFICIAL_REPO },
    true,
    "main",
  );
}

function buildConfiguredRepository(
  name: string,
  origin: Origin,
  ref: string | undefined,
  enabled: boolean,
  label: string,
): Repository {
  if (name !== "official") return repositoryRecord(name, origin, enabled, ref);
  const fixed = origin.type === "github" && origin.repo === OFFICIAL_REPO;
  if (!fixed || (ref !== undefined && ref !== "main")) {
    failInvalid(`${label} 仓库来源固定为 github:${OFFICIAL_REPO} @ main`);
  }
  return repositoryRecord(name, origin, enabled, "main");
}

function assertConfigEntryObject(raw: unknown, label: string): asserts raw is Record<string, unknown> {
  if (!isRecord(raw)) failInvalid(`${label} 必须是对象`);
}

function configEntryType(raw: Record<string, unknown>, label: string): string {
  if (typeof raw.type !== "string") failInvalid(`${label}.type 缺失或不是字符串`);
  const allowed = TYPE_KEYS.get(raw.type);
  if (!allowed) failInvalid(`${label}.type 必须是 github / https / local`);
  assertAllowedKeys(raw, allowed, label);
  return raw.type;
}

function configEntryEnabled(raw: Record<string, unknown>, label: string): boolean {
  if (!hasOwn(raw, "enabled")) return true;
  if (typeof raw.enabled !== "boolean") failInvalid(`${label}.enabled 必须是布尔值`);
  return raw.enabled;
}

function configEntryRef(
  raw: Record<string, unknown>,
  origin: Origin,
  label: string,
): string | undefined {
  if (!hasOwn(raw, "ref")) return undefined;
  if (origin.type !== "github") failInvalid(`${label}.ref 仅适用于 github 来源`);
  return validateGitRef(raw.ref, `${label}.ref`);
}

function parseConfigEntry(root: string, name: string, raw: unknown): Repository {
  const label = `repositories.yaml.repositories.${name}`;
  if (!isValidRepositoryName(name)) {
    failInvalid(`repositories.yaml 仓库名不合法：${name}`);
  }
  assertConfigEntryObject(raw, label);
  configEntryType(raw, label);
  const enabled = configEntryEnabled(raw, label);
  const origin = normalizeOrigin(raw, `${label}.origin`, root, ["enabled", "ref"]);
  const ref = configEntryRef(raw, origin, label);
  return buildConfiguredRepository(name, origin, ref, enabled, label);
}

function configRepositories(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) failInvalid("repositories.yaml 顶层必须是对象");
  assertAllowedKeys(raw, CONFIG_KEYS, "repositories.yaml");
  if (raw.version !== 1) failInvalid("repositories.yaml.version 只支持 1");
  if (!isRecord(raw.repositories)) failInvalid("repositories.yaml.repositories 必须是对象");
  return raw.repositories;
}

function parseEntriesMap(
  root: string,
  entries: Record<string, unknown>,
): Map<string, Repository> {
  const parsed = new Map<string, Repository>();
  for (const [name, entry] of Object.entries(entries)) {
    parsed.set(name, parseConfigEntry(root, name, entry));
  }
  return parsed;
}

function orderConfigRepositories(parsed: Map<string, Repository>): Map<string, Repository> {
  const ordered = new Map<string, Repository>();
  ordered.set("official", parsed.get("official") ?? defaultOfficial());
  for (const [name, repository] of parsed) {
    if (name !== "official") ordered.set(name, repository);
  }
  return ordered;
}

function parseConfigDocument(root: string, raw: unknown): Map<string, Repository> {
  const entries = configRepositories(raw);
  return orderConfigRepositories(parseEntriesMap(root, entries));
}

function parseConfigText(root: string, text: string): Map<string, Repository> {
  let raw: unknown;
  try {
    raw = YAML.parse(text, { uniqueKeys: true });
  } catch (error) {
    return failInvalid(`repositories.yaml 不是合法 YAML：${errorMessage(error)}`);
  }
  return parseConfigDocument(root, raw);
}

function configPath(root: string): string {
  return path.join(root, CONFIG_FILE);
}

async function readConfigMap(root: string): Promise<Map<string, Repository>> {
  const result = await readStrictFileUnder(root, [CONFIG_FILE], MAX_CONFIG_BYTES);
  if (!result.ok) {
    if (result.kind === "missing" || result.kind === "missing_root") {
      return new Map([["official", defaultOfficial()]]);
    }
    if (result.kind === "io") failUnavailable("无法读取 repositories.yaml");
    return failInvalid("repositories.yaml 路径不安全或超过大小上限");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(result.bytes);
  } catch {
    return failInvalid("repositories.yaml 不是合法 UTF-8 文本");
  }
  return parseConfigText(root, text);
}

function serializeConfig(repositories: Map<string, Repository>): string {
  const entries: Record<string, Record<string, unknown>> = {};
  for (const repository of repositories.values()) {
    const origin = repository.origin;
    const entry: Record<string, unknown> = { type: origin.type };
    if (origin.type === "github") {
      entry.repo = origin.repo;
      if (repository.ref !== undefined) entry.ref = repository.ref;
    } else if (origin.type === "https") {
      entry.url = origin.url;
    } else {
      entry.path = origin.path;
    }
    entry.enabled = repository.enabled;
    entries[repository.name] = entry;
  }
  const text = YAML.stringify({ version: 1, repositories: entries }, { lineWidth: 0 });
  return text.endsWith("\n") ? text : `${text}\n`;
}

async function writeConfigMap(root: string, repositories: Map<string, Repository>): Promise<void> {
  try {
    await atomicWriteFile(configPath(root), serializeConfig(repositories));
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    if (errorMessage(error).includes("符号链接")) {
      failInvalid("repositories.yaml 不能是符号链接");
    }
    failUnavailable(`无法写入 repositories.yaml：${errorMessage(error)}`);
  }
}

async function mutateConfig<T>(
  root: string,
  fn: (repositories: Map<string, Repository>) => T,
): Promise<T> {
  try {
    return await withWriteLock(root, CONFIG_LOCK_KEY, async () => {
      const repositories = await readConfigMap(root);
      const value = fn(repositories);
      await writeConfigMap(root, repositories);
      return value;
    });
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    failUnavailable(`无法锁定或写入仓库配置：${errorMessage(error)}`);
  }
}

/** 列出全部仓库（含官方默认项与已禁用项）；配置损坏抛 REPOSITORY_INVALID。 */
export async function listRepositories(root: string): Promise<Repository[]> {
  const repositories = await readConfigMap(root);
  return [...repositories.values()].map(cloneRepository);
}

/** 读取显式指定且已启用的仓库；未配置或已禁用抛 REPOSITORY_NOT_FOUND。 */
export async function getRepository(root: string, name: string): Promise<Repository> {
  const repositories = await readConfigMap(root);
  if (!isValidRepositoryName(name)) {
    fail(REPOSITORY_NOT_FOUND, `仓库不存在：${String(name)}`);
  }
  const repository = repositories.get(name);
  if (!repository || !repository.enabled) {
    fail(REPOSITORY_NOT_FOUND, `仓库不存在或未启用：${name}`);
  }
  return cloneRepository(repository);
}

async function existingDirectory(target: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

function sourceLooksLocal(source: string): boolean {
  return (
    source.startsWith("/") ||
    source.startsWith("./") ||
    source.startsWith("../") ||
    source === "." ||
    source === ".."
  );
}

function rejectUnsupportedScheme(source: string): void {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(source) && !/^https:\/\//iu.test(source)) {
    failInvalid("仓库来源仅支持 owner/repo、https:// URL 或本地目录");
  }
}

function assertAddSourceInput(source: unknown): asserts source is string {
  if (typeof source !== "string" || source.length === 0 || source !== source.trim()) {
    failInvalid("仓库来源不能为空或包含首尾空白");
  }
  if (/[\u0000-\u001f\u007f]/u.test(source)) {
    failInvalid("仓库来源不能包含控制字符");
  }
}

async function parseLocalSource(source: string, ref: string | undefined): Promise<Origin> {
  if (ref !== undefined) failInvalid("本地仓库来源不支持 ref");
  const absolute = path.resolve(source);
  if (!(await existingDirectory(absolute))) {
    failInvalid(`本地仓库目录不存在或不是目录：${source}`);
  }
  return normalizeOrigin({ type: "local", path: absolute }, "source");
}

function parseHttpsSource(source: string, ref: string | undefined): { origin: Origin } {
  if (ref !== undefined) failInvalid("HTTPS 仓库来源不支持 ref");
  return { origin: normalizeOrigin({ type: "https", url: source }, "source") };
}

function parseGithubSource(
  source: string,
  ref: string | undefined,
): { origin: Origin; ref?: string } {
  const validatedRef = ref === undefined ? undefined : validateGitRef(ref, "ref");
  const origin = normalizeOrigin({ type: "github", repo: source }, "source");
  return { origin, ...(validatedRef === undefined ? {} : { ref: validatedRef }) };
}

async function parseNonLocalSource(
  source: string,
  ref: string | undefined,
): Promise<{ origin: Origin; ref?: string }> {
  const maybeLocal = path.resolve(source);
  if (isValidGitHubRepo(source) && !(await existingDirectory(maybeLocal))) {
    return parseGithubSource(source, ref);
  }
  return { origin: await parseLocalSource(source, ref) };
}

async function parseAddSource(
  source: string,
  ref: string | undefined,
): Promise<{ origin: Origin; ref?: string }> {
  assertAddSourceInput(source);
  rejectUnsupportedScheme(source);
  if (/^https:\/\//iu.test(source)) return parseHttpsSource(source, ref);
  if (sourceLooksLocal(source)) return { origin: await parseLocalSource(source, ref) };
  return parseNonLocalSource(source, ref);
}

function upsertRepository(
  repositories: Map<string, Repository>,
  name: string,
  parsed: { origin: Origin; ref?: string },
): Repository {
  const existing = repositories.get(name);
  const enabled = existing === undefined ? true : existing.enabled;
  const repository = buildConfiguredRepository(
    name,
    parsed.origin,
    parsed.ref,
    enabled,
    "official",
  );
  repositories.set(name, repository);
  return cloneRepository(repository);
}

/** 新增或更新仓库定义；返回写入后的仓库记录。 */
export async function addRepository(
  root: string,
  name: string,
  source: string,
  ref?: string,
): Promise<Repository> {
  if (!isValidRepositoryName(name)) failInvalid(`仓库名不合法：${String(name)}`);
  const parsed = await parseAddSource(source, ref);
  return mutateConfig(root, (repositories) => upsertRepository(repositories, name, parsed));
}

/** 删除非内置仓库定义；official 不可删除。 */
export async function removeRepository(root: string, name: string): Promise<void> {
  if (name === "official") failInvalid("official 是内置仓库，不能删除；可禁用");
  await mutateConfig(root, (repositories) => {
    if (!isValidRepositoryName(name) || !repositories.has(name)) {
      fail(REPOSITORY_NOT_FOUND, `仓库不存在：${String(name)}`);
    }
    repositories.delete(name);
  });
}

/** 启用或禁用仓库（含显式禁用内置 official）。 */
export async function setRepositoryEnabled(
  root: string,
  name: string,
  enabled: boolean,
): Promise<void> {
  if (typeof enabled !== "boolean") failInvalid("enabled 必须是布尔值");
  await mutateConfig(root, (repositories) => {
    if (!isValidRepositoryName(name)) {
      fail(REPOSITORY_NOT_FOUND, `仓库不存在：${String(name)}`);
    }
    const repository = repositories.get(name);
    if (!repository) fail(REPOSITORY_NOT_FOUND, `仓库不存在：${name}`);
    repository.enabled = enabled;
  });
}

/** 配置写锁键；与适配器 ID 命名空间隔离，供其他模块复用时沿用。 */
export const REPOSITORY_CONFIG_LOCK_KEY = CONFIG_LOCK_KEY;
