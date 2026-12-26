/** V1 适配器仓库包持久化：收据、完整性校验、离线复用、跨进程锁内提交与回滚。
 *
 * 读取安装事实时必须先校验收据与包摘要；无收据的旧目录按兼容路径返回 undefined，
 * 由旧加载逻辑处理；任何损坏都必须抛错而不是当作新包覆盖。
 */

import { randomBytes } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { abortError, isAbortLikeError } from "../utils/timeout.js";
import { extensionsDir } from "./install.js";
import {
  EXTENSION_VERSION_RE,
  isValidExtensionId,
  type ExtensionManifest,
} from "./manifest.js";
import {
  ADAPTER_META_FILE,
  RECEIPT_FILE,
  formatZodIssues,
  isValidSha256,
  readValidatedInstallFiles,
  sha256Schema,
  validateAdapterMetadata,
  validateCatalogIdentity,
  type AdapterMetadata,
  type AdapterRequires,
  type InstallFileContents,
  type InstallFileName,
} from "./package.js";
import { GITHUB_REVISION_RE, MAX_PACKAGE_FILE_BYTES } from "./repository/constants.js";
import {
  isValidAdapterId,
  isValidRepositoryName,
  normalizeOrigin,
  originKey,
} from "./repository/origin.js";
import {
  AdapterError,
  type AdapterErrorOptions,
  getRepository,
  readPackageFile,
  readRepository,
  type CatalogEntry,
  type Origin,
  type Repository,
  type RepositorySnapshot,
} from "./repository/index.js";
import { withWriteLock } from "./write-lock.js";

/** 按稳定的规范化 origin 键比较来源；调用方应传入 normalizeOrigin 后的对象。 */
export function sameOrigin(a: Origin, b: Origin): boolean {
  return originKey(a) === originKey(b);
}

export type InstallTarget =
  | string
  | { repository: string; adapterId: string; packageSha256: string };

export type AdapterReceipt = {
  schemaVersion: 1;
  id: string;
  version: string;
  repository: string;
  origin: Origin;
  revision: string;
  packageSha256: string;
  installedAt: string;
};

export type PersistedAdapter = {
  receipt: AdapterReceipt;
  dir: string;
  manifest: ExtensionManifest;
  requires: AdapterRequires;
  changed: boolean;
};

type PackageFileName = InstallFileName | typeof ADAPTER_META_FILE;

interface TargetSpec {
  repository: string;
  adapterId: string;
  packageSha256?: string;
}

interface PreparedPackage {
  meta: AdapterMetadata;
  manifest: ExtensionManifest;
  metaRaw: Buffer;
  files: InstallFileContents;
  packageSha256: string;
  revision: string;
}

interface InstallTracker {
  started: number;
  stage: string;
  file?: string;
  completedFiles: number;
  totalFiles?: number;
}

interface CommitContext {
  root: string;
  origin: Origin;
  prepared: PreparedPackage;
  receipt: AdapterReceipt;
  staging: string;
  signal?: AbortSignal;
  loaded?: ReadonlyMap<string, AdapterReceipt>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

type WarnFn = (message: string) => void;

function scopedWarn(repository: Repository, warn: WarnFn | undefined): WarnFn | undefined {
  if (!warn) return undefined;
  return (message) => warn(`仓库 ${repository.name}：${message}`);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason as { name?: unknown } | undefined;
  throw abortError(reason?.name === "TimeoutError");
}

function requireIntegrity(condition: boolean, message: string): asserts condition {
  if (!condition) throw new AdapterError("ADAPTER_INTEGRITY_FAILED", message);
}

function requireConflict(condition: boolean, message: string): asserts condition {
  if (!condition) throw new AdapterError("ADAPTER_CONFLICT", message);
}

function rethrowAdapterOrAbort(error: unknown, prefix: string): never {
  if (error instanceof AdapterError) throw error;
  if (isAbortLikeError(error)) throw error;
  throw new AdapterError("ADAPTER_INSTALL_FAILED", `${prefix}：${messageOf(error)}`);
}

/* ------------------------------- origin 与收据 ------------------------------- */

function parseOriginValue(
  value: unknown,
  label: string,
  code: string,
  baseRoot?: string,
): Origin {
  try {
    return normalizeOrigin(value, label, baseRoot);
  } catch (error) {
    if (error instanceof AdapterError) throw new AdapterError(code, error.message);
    throw error;
  }
}

const originInputSchema = z
  .object({ type: z.enum(["github", "https", "local"]) })
  .passthrough();

const receiptSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().refine((value) => isValidAdapterId(value), "id 不合法"),
  version: z.string().regex(EXTENSION_VERSION_RE, "version 不合法"),
  repository: z.string().refine((value) => isValidRepositoryName(value), "repository 不合法"),
  origin: originInputSchema,
  revision: z.string().refine((value) => value.trim().length > 0, "revision 不能为空"),
  packageSha256: sha256Schema,
  installedAt: z
    .string()
    .refine(
      (value) => value.trim().length > 0 && !Number.isNaN(Date.parse(value)),
      "installedAt 不是合法时间",
    ),
});

function validateReceiptRecord(value: unknown, id: string, root: string): AdapterReceipt {
  const parsed = receiptSchema.safeParse(value);
  if (!parsed.success) {
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `安装收据校验失败：${formatZodIssues(parsed.error)}`,
    );
  }
  const data = parsed.data;
  requireIntegrity(data.id === id, `安装收据 id 与目录 ${id} 不一致`);
  const origin = parseOriginValue(
    data.origin,
    "安装收据 origin",
    "ADAPTER_INTEGRITY_FAILED",
    root,
  );
  if (origin.type === "github") {
    requireIntegrity(
      GITHUB_REVISION_RE.test(data.revision),
      "GitHub 收据 revision 必须是 40 位小写提交 SHA",
    );
  }
  return {
    schemaVersion: 1,
    id,
    version: data.version,
    repository: data.repository,
    origin,
    revision: data.revision,
    packageSha256: data.packageSha256,
    installedAt: data.installedAt,
  };
}

function parseReceiptJson(raw: string, id: string, root: string): AdapterReceipt {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `安装收据不是合法 JSON：${messageOf(error)}`,
    );
  }
  return validateReceiptRecord(value, id, root);
}

function isRegularFileStat(stat: Stats): boolean {
  return stat.isFile() && !stat.isSymbolicLink();
}

function isRegularDirent(entry: Dirent): boolean {
  return entry.isFile() && !entry.isSymbolicLink();
}

async function loadReceipt(
  dir: string,
  id: string,
  root: string,
): Promise<AdapterReceipt | undefined> {
  const receiptPath = path.join(dir, RECEIPT_FILE);
  let stat: Stats;
  try {
    stat = await fsp.lstat(receiptPath);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `无法读取安装收据：${messageOf(error)}`,
    );
  }
  requireIntegrity(isRegularFileStat(stat), "安装收据必须是普通文件");
  let raw: string;
  try {
    raw = await fsp.readFile(receiptPath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `无法读取安装收据：${messageOf(error)}`,
    );
  }
  return parseReceiptJson(raw, id, root);
}

async function adapterDirectoryIfPresent(
  root: string,
  id: string,
): Promise<string | undefined> {
  if (!isValidExtensionId(id)) return undefined;
  const dir = path.join(extensionsDir(root), id);
  let stat: Stats;
  try {
    stat = await fsp.lstat(dir);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `无法读取安装目录 ${id}：${messageOf(error)}`,
    );
  }
  requireIntegrity(
    stat.isDirectory() && !stat.isSymbolicLink(),
    `安装路径 ${id} 不是普通目录`,
  );
  return dir;
}

/** 轻量读取安装收据供发现使用；无收据目录返回 undefined，损坏收据抛完整性错误。 */
export async function readAdapterReceipt(
  root: string,
  id: string,
): Promise<AdapterReceipt | undefined> {
  const dir = await adapterDirectoryIfPresent(root, id);
  if (!dir) return undefined;
  return loadReceipt(dir, id, root);
}

/* ------------------------------- 已安装包校验 ------------------------------- */

async function listInstalledEntries(dir: string): Promise<Dirent[]> {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `无法读取安装目录：${messageOf(error)}`,
    );
  }
}

function assertRegularInstalledEntries(entries: readonly Dirent[]): void {
  for (const entry of entries) {
    requireIntegrity(
      isRegularDirent(entry),
      `安装条目必须是普通文件：${entry.name}`,
    );
  }
}

function assertInstalledFileSet(entries: readonly Dirent[], meta: AdapterMetadata): void {
  const expected = new Set<string>([
    ADAPTER_META_FILE,
    RECEIPT_FILE,
    ...Object.keys(meta.files),
  ]);
  const actual = new Set(entries.map((entry) => entry.name));
  const missing = [...expected].filter((name) => !actual.has(name));
  const extra = [...actual].filter((name) => !expected.has(name));
  requireIntegrity(
    missing.length === 0 && extra.length === 0,
    `安装目录文件集合与 adapter.json 声明不一致${
      missing.length > 0 ? `，缺少：${missing.join(", ")}` : ""
    }${extra.length > 0 ? `，多余：${extra.join(", ")}` : ""}`,
  );
}

async function readInstalledFile(dir: string, name: PackageFileName): Promise<Buffer> {
  let data: Buffer;
  try {
    data = await fsp.readFile(path.join(dir, name));
  } catch (error) {
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `无法读取安装文件 ${name}：${messageOf(error)}`,
    );
  }
  if (data.length > MAX_PACKAGE_FILE_BYTES) {
    throw new AdapterError("ADAPTER_INTEGRITY_FAILED", `安装文件超过大小上限：${name}`);
  }
  return data;
}

async function readInstalledAdapterPayload(
  dir: string,
  receipt: AdapterReceipt,
): Promise<{ manifest: ExtensionManifest; requires: AdapterRequires }> {
  const entries = await listInstalledEntries(dir);
  assertRegularInstalledEntries(entries);
  const metaRaw = await readInstalledFile(dir, ADAPTER_META_FILE);
  const meta = validateAdapterMetadata(
    metaRaw,
    receipt.packageSha256,
    receipt.id,
    receipt.version,
  );
  assertInstalledFileSet(entries, meta);
  const { manifest } = await readValidatedInstallFiles(meta, (name) =>
    readInstalledFile(dir, name),
  );
  return { manifest, requires: meta.requires };
}

/**
 * 读取并严格校验已安装的 V1 适配器。
 * 无收据的旧插件或目录不存在返回 undefined；收据/摘要/包损坏抛错。
 */
export async function readInstalledAdapter(
  root: string,
  id: string,
): Promise<PersistedAdapter | undefined> {
  const dir = await adapterDirectoryIfPresent(root, id);
  if (!dir) return undefined;
  const receipt = await loadReceipt(dir, id, root);
  if (!receipt) return undefined;
  const payload = await readInstalledAdapterPayload(dir, receipt);
  return {
    receipt,
    dir,
    manifest: payload.manifest,
    requires: payload.requires,
    changed: false,
  };
}

/* ------------------------------- 目标与依赖解析 ------------------------------- */

function validateTargetRepository(name: string): void {
  if (!isValidRepositoryName(name)) {
    throw new AdapterError("REPOSITORY_NOT_FOUND", `仓库不存在或名称不合法：${name}`);
  }
}

function validateTargetAdapterId(id: string): void {
  if (!isValidAdapterId(id)) {
    throw new AdapterError("ADAPTER_NOT_FOUND", `适配器 ID 不存在或不合法：${id}`);
  }
}

function parseStringTarget(value: string): TargetSpec {
  const parts = value.split(":");
  if (parts.length > 2) {
    throw new AdapterError("ADAPTER_NOT_FOUND", `安装目标格式非法：${value}`);
  }
  const hasRepo = parts.length === 2;
  const repository = hasRepo ? parts[0]! : "official";
  const adapterId = hasRepo ? parts[1]! : parts[0]!;
  validateTargetRepository(repository);
  validateTargetAdapterId(adapterId);
  return { repository, adapterId };
}

function parseObjectTarget(target: unknown): TargetSpec {
  const parsed = z
    .object({
      repository: z.string(),
      adapterId: z.string(),
      packageSha256: z.string(),
    })
    .safeParse(target);
  if (!parsed.success) {
    throw new TypeError("安装目标必须是字符串或包含 repository/adapterId/packageSha256 的对象");
  }
  const { repository, adapterId, packageSha256 } = parsed.data;
  validateTargetRepository(repository);
  validateTargetAdapterId(adapterId);
  return { repository, adapterId, packageSha256 };
}

function parseInstallTarget(target: InstallTarget): TargetSpec {
  if (typeof target === "string") return parseStringTarget(target);
  return parseObjectTarget(target);
}

async function resolveRepository(root: string, name: string): Promise<Repository> {
  const repository = await getRepository(root, name);
  if (repository.enabled === false || repository.name !== name) {
    throw new AdapterError("REPOSITORY_NOT_FOUND", `仓库未启用或不存在：${name}`);
  }
  return repository;
}

function requireEntrySha(entry: CatalogEntry): string {
  if (typeof entry.packageSha256 !== "string" || !isValidSha256(entry.packageSha256)) {
    throw new AdapterError("ADAPTER_INTEGRITY_FAILED", "目录索引 packageSha256 非法");
  }
  return entry.packageSha256;
}

function assertSnapshotSha(recordSha: string, indexSha: string): void {
  if (recordSha !== indexSha) {
    throw new AdapterError(
      "ADAPTER_SNAPSHOT_CHANGED",
      `发现记录 packageSha256 ${recordSha} 与当前索引 ${indexSha} 不一致`,
    );
  }
}

async function findCatalogEntry(
  root: string,
  repository: Repository,
  id: string,
  signal?: AbortSignal,
  warn?: WarnFn,
): Promise<CatalogEntry> {
  const snapshot = await readRepository(root, repository, {
    signal,
    warn: scopedWarn(repository, warn),
  });
  const entry = snapshot.entries.find((item) => item.adapterId === id);
  if (!entry) {
    throw new AdapterError("ADAPTER_NOT_FOUND", `仓库 ${repository.name} 中不存在适配器：${id}`);
  }
  return entry;
}

function checkLoadedConflict(
  loaded: ReadonlyMap<string, AdapterReceipt> | undefined,
  id: string,
  version: string,
  packageSha256: string,
): void {
  const current = loaded?.get(id);
  if (!current) return;
  if (current.version !== version || current.packageSha256 !== packageSha256) {
    throw new AdapterError(
      "ADAPTER_CONFLICT",
      `当前宿主已加载同 ID 的其它版本/摘要：${id}`,
    );
  }
}

/* ------------------------------- 包读取与预检 ------------------------------- */

async function readPackageFileSafely(
  snapshot: RepositorySnapshot,
  id: string,
  name: PackageFileName,
  signal?: AbortSignal,
): Promise<Buffer> {
  try {
    return await readPackageFile(snapshot, id, name, signal);
  } catch (error) {
    if (error instanceof AdapterError || isAbortLikeError(error)) throw error;
    throw new AdapterError(
      "ADAPTER_INTEGRITY_FAILED",
      `读取包文件 ${name} 失败：${messageOf(error)}`,
    );
  }
}

function resolveRevision(
  origin: Origin,
  snapshot: RepositorySnapshot,
  packageSha256: string,
): string {
  const revision = snapshot.revision;
  if (origin.type === "github") {
    if (typeof revision !== "string" || !GITHUB_REVISION_RE.test(revision)) {
      throw new AdapterError(
        "REPOSITORY_INVALID",
        "GitHub 仓库快照缺少 40 位小写提交修订",
      );
    }
    return revision;
  }
  if (typeof revision === "string" && revision.trim().length > 0) return revision;
  return packageSha256;
}

async function preparePackage(
  root: string,
  repository: Repository,
  origin: Origin,
  spec: TargetSpec,
  tracker: InstallTracker,
  signal?: AbortSignal,
  warn?: WarnFn,
): Promise<PreparedPackage> {
  throwIfAborted(signal);
  tracker.stage = "读取仓库索引";
  const snapshot = await readRepository(root, repository, {
    refresh: true,
    signal,
    warn: scopedWarn(repository, warn),
  });
  const entry = snapshot.entries.find((item) => item.adapterId === spec.adapterId);
  if (!entry) {
    throw new AdapterError(
      "ADAPTER_NOT_FOUND",
      `仓库 ${spec.repository} 中不存在适配器：${spec.adapterId}`,
    );
  }
  const packageSha256 = requireEntrySha(entry);
  if (spec.packageSha256 !== undefined) assertSnapshotSha(spec.packageSha256, packageSha256);
  tracker.stage = "读取包文件";
  tracker.file = ADAPTER_META_FILE;
  const metaRaw = await readPackageFileSafely(
    snapshot,
    spec.adapterId,
    ADAPTER_META_FILE,
    signal,
  );
  tracker.completedFiles += 1;
  const meta = validateAdapterMetadata(
    metaRaw,
    packageSha256,
    spec.adapterId,
    entry.version,
  );
  tracker.totalFiles = 1 + Object.keys(meta.files).length;
  const { manifest, files } = await readValidatedInstallFiles(meta, async (name) => {
    throwIfAborted(signal);
    tracker.stage = "读取包文件";
    tracker.file = name;
    const bytes = await readPackageFileSafely(snapshot, spec.adapterId, name, signal);
    tracker.completedFiles += 1;
    return bytes;
  });
  validateCatalogIdentity(entry, meta, manifest);
  const revision = resolveRevision(origin, snapshot, packageSha256);
  return { meta, manifest, metaRaw, files, packageSha256, revision };
}

/* ------------------------------- 复用与冲突检查 ------------------------------- */

async function reuseExisting(
  root: string,
  repository: Repository,
  origin: Origin,
  spec: TargetSpec,
  existing: PersistedAdapter,
  loaded: ReadonlyMap<string, AdapterReceipt> | undefined,
  signal?: AbortSignal,
  warn?: WarnFn,
): Promise<PersistedAdapter> {
  throwIfAborted(signal);
  requireConflict(
    sameOrigin(existing.receipt.origin, origin),
    `适配器 ${spec.adapterId} 已安装来源与当前仓库 ${spec.repository} 不一致`,
  );
  if (spec.packageSha256 !== undefined) {
    requireConflict(
      existing.receipt.packageSha256 === spec.packageSha256,
      `适配器 ${spec.adapterId} 已安装包摘要与发现记录不一致`,
    );
    const entry = await findCatalogEntry(root, repository, spec.adapterId, signal, warn);
    assertSnapshotSha(spec.packageSha256, requireEntrySha(entry));
  }
  throwIfAborted(signal);
  checkLoadedConflict(
    loaded,
    existing.receipt.id,
    existing.receipt.version,
    existing.receipt.packageSha256,
  );
  return { ...existing, changed: false };
}

function reuseUnderLock(current: PersistedAdapter, ctx: CommitContext): PersistedAdapter {
  requireConflict(
    sameOrigin(current.receipt.origin, ctx.origin),
    `适配器 ${current.receipt.id} 已被其它来源占用`,
  );
  const samePackage =
    current.receipt.packageSha256 === ctx.prepared.packageSha256 &&
    current.receipt.version === ctx.receipt.version;
  requireConflict(samePackage, `适配器 ${current.receipt.id} 已被另一个包占用`);
  checkLoadedConflict(
    ctx.loaded,
    current.receipt.id,
    current.receipt.version,
    current.receipt.packageSha256,
  );
  return { ...current, changed: false };
}

async function pathExistsRaw(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

async function assertTargetDirectoryAbsent(root: string, id: string): Promise<void> {
  const dir = path.join(extensionsDir(root), id);
  let present: boolean;
  try {
    present = await pathExistsRaw(dir);
  } catch (error) {
    throw new AdapterError(
      "ADAPTER_INSTALL_FAILED",
      `检查安装目录 ${id} 失败：${messageOf(error)}`,
    );
  }
  if (present) {
    throw new AdapterError(
      "ADAPTER_CONFLICT",
      `安装目录 ${dir} 已存在但无有效 V1 收据，拒绝覆盖`,
    );
  }
}

/* ------------------------------- staging 与原子提交 ------------------------------- */

function buildReceipt(
  repositoryName: string,
  origin: Origin,
  id: string,
  prepared: PreparedPackage,
): AdapterReceipt {
  return {
    schemaVersion: 1,
    id,
    version: prepared.meta.version,
    repository: repositoryName,
    origin: { ...origin } as Origin,
    revision: prepared.revision,
    packageSha256: prepared.packageSha256,
    installedAt: new Date().toISOString(),
  };
}

async function writeStagingFile(
  dir: string,
  name: string,
  data: Uint8Array | string,
): Promise<void> {
  try {
    await fsp.writeFile(path.join(dir, name), data);
  } catch (error) {
    throw new AdapterError(
      "ADAPTER_INSTALL_FAILED",
      `写入 staging 文件 ${name} 失败：${messageOf(error)}`,
    );
  }
}

async function writeStagingPayload(
  dir: string,
  prepared: PreparedPackage,
  receipt: AdapterReceipt,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  await writeStagingFile(dir, ADAPTER_META_FILE, prepared.metaRaw);
  for (const [name, bytes] of Object.entries(prepared.files)) {
    throwIfAborted(signal);
    await writeStagingFile(dir, name, bytes);
  }
  throwIfAborted(signal);
  await writeStagingFile(dir, RECEIPT_FILE, `${JSON.stringify(receipt, null, 2)}\n`);
}

async function createStaging(
  root: string,
  id: string,
  prepared: PreparedPackage,
  receipt: AdapterReceipt,
  signal?: AbortSignal,
): Promise<string> {
  const base = extensionsDir(root);
  const dir = path.join(base, `.staging-${id}-${randomBytes(8).toString("hex")}`);
  try {
    await fsp.mkdir(base, { recursive: true });
    await fsp.mkdir(dir);
  } catch (error) {
    rethrowAdapterOrAbort(error, `创建 ${id} 的 staging 目录失败`);
  }
  try {
    await writeStagingPayload(dir, prepared, receipt, signal);
    throwIfAborted(signal);
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    rethrowAdapterOrAbort(error, `写入 ${id} 的 staging 失败`);
  }
  return dir;
}

async function commitNewDirectory(staging: string, target: string): Promise<void> {
  try {
    await fsp.rename(staging, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST" || code === "ENOTEMPTY") {
      throw new AdapterError("ADAPTER_CONFLICT", `安装目录已存在，拒绝覆盖：${target}`);
    }
    throw error;
  }
}

async function commitPersisted(ctx: CommitContext): Promise<PersistedAdapter> {
  const { root, prepared, receipt, staging } = ctx;
  const id = receipt.id;
  try {
    return await withWriteLock(
      root,
      id,
      async () => {
        throwIfAborted(ctx.signal);
        const current = await readInstalledAdapter(root, id);
        if (current) {
          throwIfAborted(ctx.signal);
          return reuseUnderLock(current, ctx);
        }
        await assertTargetDirectoryAbsent(root, id);
        checkLoadedConflict(ctx.loaded, id, prepared.meta.version, prepared.packageSha256);
        throwIfAborted(ctx.signal);
        const target = path.join(extensionsDir(root), id);
        await commitNewDirectory(staging, target);
        return {
          receipt,
          dir: target,
          manifest: prepared.manifest,
          requires: prepared.meta.requires,
          changed: true,
        };
      },
      ctx.signal,
    );
  } catch (error) {
    rethrowAdapterOrAbort(error, `提交安装 ${id} 失败`);
  }
}

function firstDefined<T>(value: T | undefined, fallback: T | undefined): T | undefined {
  return value !== undefined ? value : fallback;
}

function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (Number.isInteger(seconds)) return `${seconds} 秒`;
  return `${Number(seconds.toFixed(2))} 秒`;
}

function retryLabel(retryable: boolean | undefined): string | undefined {
  if (retryable === true) return "可重试";
  if (retryable === false) return "不可重试";
  return undefined;
}

function pushPart(parts: string[], condition: boolean, text: () => string): void {
  if (condition) parts.push(text());
}

function contextParts(options: AdapterErrorOptions): string[] {
  const parts: string[] = [];
  pushPart(parts, options.repository !== undefined, () => `仓库 ${options.repository}`);
  pushPart(parts, options.adapterId !== undefined, () => `适配器 ${options.adapterId}`);
  pushPart(parts, options.stage !== undefined, () => `阶段：${options.stage}`);
  pushPart(parts, options.file !== undefined, () => `文件：${options.file}`);
  pushPart(parts, options.completedFiles !== undefined, () =>
    options.totalFiles !== undefined
      ? `已完成文件：${options.completedFiles}/${options.totalFiles}`
      : `已完成文件：${options.completedFiles}`);
  pushPart(
    parts,
    options.timeoutMs !== undefined,
    () => `单资源期限：${formatDuration(options.timeoutMs!)}`,
  );
  pushPart(
    parts,
    options.elapsedMs !== undefined,
    () => `累计耗时：${formatDuration(options.elapsedMs ?? 0)}`,
  );
  pushPart(
    parts,
    options.attempts !== undefined,
    () => `尝试次数：${options.attempts}（未自动重试）`,
  );
  const retry = retryLabel(options.retryable);
  pushPart(parts, retry !== undefined, () => retry!);
  return parts;
}

function formatInstallContext(options: AdapterErrorOptions): string {
  return `（${contextParts(options).join("，")}）`;
}

function enrichInstallFailure(
  error: unknown,
  spec: TargetSpec,
  tracker: InstallTracker,
): unknown {
  if (!(error instanceof AdapterError)) return error;
  const elapsedMs = Math.max(0, Math.round(performance.now() - tracker.started));
  const options: AdapterErrorOptions = {
    repository: firstDefined(error.repository, spec.repository),
    adapterId: firstDefined(error.adapterId, spec.adapterId),
    stage: firstDefined(error.stage, tracker.stage),
    file: firstDefined(error.file, tracker.file),
    completedFiles: firstDefined(error.completedFiles, tracker.completedFiles),
    totalFiles: firstDefined(error.totalFiles, tracker.totalFiles),
    timeoutMs: error.timeoutMs,
    elapsedMs,
    attempts: firstDefined(error.attempts, 1),
    retryable: firstDefined(
      error.retryable,
      error.timeoutMs !== undefined ? true : undefined,
    ),
  };
  return new AdapterError(
    error.code,
    `${error.message}${formatInstallContext(options)}`,
    options,
  );
}

/**
 * 安装或复用 V1 适配器包，返回磁盘最终事实。
 * 现有同源有效安装可离线复用；损坏安装或来源/包冲突抛 ADAPTER_*；取消保留取消错误。
 */
export async function ensurePersisted(
  root: string,
  target: InstallTarget,
  signal?: AbortSignal,
  loaded?: ReadonlyMap<string, AdapterReceipt>,
  warn?: WarnFn,
): Promise<PersistedAdapter> {
  throwIfAborted(signal);
  const spec = parseInstallTarget(target);
  const tracker: InstallTracker = {
    started: performance.now(),
    stage: "解析仓库配置",
    completedFiles: 0,
  };
  try {
    const repository = await resolveRepository(root, spec.repository);
    const origin = parseOriginValue(repository.origin, "repository.origin", "REPOSITORY_INVALID", root);
    const existing = await readInstalledAdapter(root, spec.adapterId);
    if (existing) {
      return reuseExisting(root, repository, origin, spec, existing, loaded, signal, warn);
    }
    const prepared = await preparePackage(root, repository, origin, spec, tracker, signal, warn);
    checkLoadedConflict(loaded, spec.adapterId, prepared.meta.version, prepared.packageSha256);
    const receipt = buildReceipt(spec.repository, origin, spec.adapterId, prepared);
    tracker.stage = "写入暂存目录";
    delete tracker.file;
    const staging = await createStaging(root, spec.adapterId, prepared, receipt, signal);
    try {
      tracker.stage = "提交安装";
      return await commitPersisted({
        root,
        origin,
        prepared,
        receipt,
        staging,
        signal,
        loaded,
      });
    } finally {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  } catch (error) {
    throw enrichInstallFailure(error, spec, tracker);
  }
}
