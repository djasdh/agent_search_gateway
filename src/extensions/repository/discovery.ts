/** 静态适配器仓库发现：读取仓库索引并与本地收据/宿主加载状态合并，只读不执行包。 */

import { readdir } from "node:fs/promises";
import {
  collectCapabilityMatchFields,
  matchCapabilityCandidates,
  type CapabilityMatchCandidate,
  type CapabilitySearchResult,
} from "../../capabilities/catalog.js";
import { adapterCapabilityKey } from "../adapter-availability.js";
import { readAdapterReceipt, sameOrigin } from "../adapter-install.js";
import { extensionsDir } from "../install.js";
import type { AdapterState } from "../runtime.js";
import {
  AdapterError,
  getRepository,
  listRepositories,
  readRepository,
  type CatalogCapability,
  type CatalogEntry,
  type Repository,
  type RepositorySnapshot,
} from "./index.js";

export interface RepositoryDiscoverParams {
  repository: true | string;
  query?: string;
  tool?: "search" | "fetch" | "object";
  limit?: number;
  page?: number;
  match?: "fuzzy" | "exact" | "regex";
}

type Receipt = Awaited<ReturnType<typeof readAdapterReceipt>>;
type CapabilityRecord = CatalogCapability;
type ReceiptReader = (id: string) => Promise<Receipt>;
type SearchCapability = Extract<CatalogCapability, { tool: "search" }>["capability"];
type FetchCapability = Extract<CatalogCapability, { tool: "fetch" }>["capability"];
type ObjectCapability = Extract<CatalogCapability, { tool: "object" }>["capability"];

interface SnapshotSuccess {
  ok: true;
  repository: Repository;
  snapshot: RepositorySnapshot;
}

interface SnapshotFailure {
  ok: false;
  repository: Repository;
  error: unknown;
  code: string;
}

type SnapshotRead = SnapshotSuccess | SnapshotFailure;

interface LocalFlags {
  installed: boolean;
  loaded: boolean;
  available: boolean;
}

interface DisplayMeta {
  displayName: string;
  description?: string;
  capability: CatalogCapability;
}

const MAX_OUTPUT_TEXT_CHARS = 500;
const MAX_OUTPUT_LIST_ITEMS = 10;
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\u0000-\u001f\u007f]+/g;

function isFailure(read: SnapshotRead): read is SnapshotFailure {
  return !read.ok;
}

function isSuccess(read: SnapshotRead): read is SnapshotSuccess {
  return read.ok;
}

function abortError(): Error {
  const error = new Error("调用已取消");
  error.name = "AbortError";
  return error;
}

function ensureNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof error !== "object" || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function adapterErrorCode(error: unknown, fallback: string): string {
  if (error instanceof AdapterError) return error.code;
  const code = typeof error === "object" && error !== null
    ? (error as { code?: unknown }).code
    : undefined;
  if (typeof code === "string" && (code.startsWith("REPOSITORY_") || code.startsWith("ADAPTER_"))) {
    return code;
  }
  return fallback;
}

function cleanText(value: string): string {
  return value.replace(ANSI_RE, "").replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
}

function clipText(value: string): string {
  return value.length <= MAX_OUTPUT_TEXT_CHARS
    ? value
    : `${value.slice(0, MAX_OUTPUT_TEXT_CHARS - 1)}…`;
}

function cleanOptionalText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const cleaned = cleanText(value);
  return cleaned ? clipText(cleaned) : undefined;
}

function cleanTextList(values: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const list: string[] = [];
  for (const value of values) {
    if (list.length >= MAX_OUTPUT_LIST_ITEMS) break;
    const cleaned = cleanText(value);
    if (cleaned) list.push(clipText(cleaned));
  }
  return list.length > 0 ? list : undefined;
}

function displayFields(input: {
  description?: string;
  aliases?: readonly string[];
  examples?: readonly string[];
}) {
  const description = cleanOptionalText(input.description);
  const aliases = cleanTextList(input.aliases);
  const examples = cleanTextList(input.examples);
  return {
    ...(description !== undefined ? { description } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
    ...(examples !== undefined ? { examples } : {}),
  };
}

function sanitizeSearchCapability(sourceId: string, capability: SearchCapability): CatalogCapability {
  return {
    tool: "search",
    sourceId,
    capability: {
      category: capability.category,
      requiresQuery: capability.requiresQuery,
      ...displayFields(capability),
    },
  };
}

function sanitizeFetchCapability(sourceId: string, capability: FetchCapability): CatalogCapability {
  return {
    tool: "fetch",
    sourceId,
    capability: {
      name: clipText(cleanText(capability.name)),
      ...displayFields(capability),
    },
  };
}

function sanitizeObjectCapability(sourceId: string, capability: ObjectCapability): CatalogCapability {
  const refSyntax = cleanOptionalText(capability.refSyntax);
  return {
    tool: "object",
    sourceId,
    capability: {
      type: capability.type,
      searchable: capability.searchable,
      ...(refSyntax !== undefined ? { refSyntax } : {}),
      ...displayFields({
        description: capability.description,
        examples: capability.examples,
      }),
    },
  };
}

function sanitizeCapability(capability: CapabilityRecord): CatalogCapability {
  if (capability.tool === "search") {
    return sanitizeSearchCapability(capability.sourceId, capability.capability);
  }
  if (capability.tool === "fetch") {
    return sanitizeFetchCapability(capability.sourceId, capability.capability);
  }
  return sanitizeObjectCapability(capability.sourceId, capability.capability);
}

function displayMetaOf(entry: CatalogEntry, capability: CapabilityRecord): DisplayMeta {
  const cleanedName = cleanText(entry.name);
  const description = cleanOptionalText(entry.description);
  return {
    displayName: cleanedName ? clipText(cleanedName) : entry.adapterId,
    ...(description !== undefined ? { description } : {}),
    capability: sanitizeCapability(capability),
  };
}

async function resolveRepositories(root: string, selector: true | string): Promise<Repository[]> {
  if (selector === true) {
    const repositories = await listRepositories(root);
    return repositories.filter((repository) => repository.enabled);
  }
  const repository = await getRepository(root, selector);
  if (!repository.enabled) {
    throw new AdapterError("REPOSITORY_NOT_FOUND", `仓库未启用：${selector}`);
  }
  return [repository];
}

async function readOneRepository(
  root: string,
  repository: Repository,
  signal: AbortSignal | undefined,
  warn: ((message: string) => void) | undefined,
): Promise<SnapshotRead> {
  ensureNotAborted(signal);
  try {
    const snapshot = await readRepository(root, repository, {
      ...(signal !== undefined ? { signal } : {}),
      ...(warn !== undefined
        ? { warn: (message: string) => warn(`仓库 ${repository.name}：${message}`) }
        : {}),
    });
    return { ok: true, repository, snapshot };
  } catch (error) {
    if (isAbortError(error, signal)) throw error;
    const code = adapterErrorCode(error, "REPOSITORY_UNAVAILABLE");
    warn?.(`仓库 ${repository.name} 读取失败（${code}）`);
    return { ok: false, repository, error, code };
  }
}

function throwIfAllFailed(reads: readonly SnapshotRead[]): void {
  if (reads.length === 0) return;
  const failures = reads.filter(isFailure);
  if (failures.length !== reads.length) return;
  if (failures.length === 1) throw failures[0]!.error;
  const names = failures.map((failure) => failure.repository.name).join("、");
  throw new AdapterError(failures[0]!.code, `所有仓库读取失败：${names}`);
}

function receiptMatches(receipt: Receipt, repository: Repository, entry: CatalogEntry): boolean {
  if (!receipt) return false;
  return receipt.id === entry.adapterId &&
    sameOrigin(receipt.origin, repository.origin) &&
    receipt.version === entry.version &&
    receipt.packageSha256 === entry.packageSha256;
}

function capabilityDedupKey(capability: CatalogCapability): string {
  if (capability.tool === "search") return capability.capability.category;
  if (capability.tool === "fetch") return capability.capability.name;
  return capability.capability.type;
}

function capabilityFields(entry: CatalogEntry, meta: DisplayMeta): string[] {
  const capability = meta.capability;
  const values: unknown[] = [
    capability.sourceId,
    entry.adapterId,
    meta.displayName,
    meta.description,
    entry.domain,
  ];
  const lists: Array<readonly string[] | undefined> = [entry.platforms, entry.aliases];
  if (capability.tool === "search") {
    values.push(capability.capability.category, capability.capability.description);
    lists.push(capability.capability.aliases, capability.capability.examples);
  } else if (capability.tool === "fetch") {
    values.push(capability.capability.name, capability.capability.description);
    lists.push(capability.capability.aliases, capability.capability.examples);
  } else {
    values.push(
      capability.capability.type,
      capability.capability.description,
      capability.capability.refSyntax,
    );
    lists.push(capability.capability.examples);
  }
  return collectCapabilityMatchFields(values, lists);
}

function baseItemOf(
  repository: Repository,
  entry: CatalogEntry,
  meta: DisplayMeta,
  flags: LocalFlags,
): CapabilitySearchResult["results"][number] {
  const capability = meta.capability;
  return {
    tool: capability.tool,
    sourceId: capability.sourceId,
    displayName: meta.displayName,
    ...(meta.description !== undefined ? { description: meta.description } : {}),
    available: flags.available,
    capability: capability.capability,
    repository: repository.name,
    adapterId: entry.adapterId,
    version: entry.version,
    packageSha256: entry.packageSha256,
    verification: entry.status,
    requires: {
      commands: [...entry.requires.commands],
      credentials: [...entry.requires.credentials],
    },
    installed: flags.installed,
    loaded: flags.loaded,
  } as CapabilitySearchResult["results"][number];
}

function candidateOf(
  repository: Repository,
  entry: CatalogEntry,
  capability: CapabilityRecord,
  flags: LocalFlags,
): CapabilityMatchCandidate {
  const meta = displayMetaOf(entry, capability);
  const capKey = capabilityDedupKey(meta.capability);
  return {
    item: baseItemOf(repository, entry, meta, flags),
    capKey,
    fields: capabilityFields(entry, meta),
    dedupeKey: [
      repository.name,
      entry.adapterId,
      meta.capability.tool,
      meta.capability.sourceId,
      capKey,
    ].join("\u0000"),
    tieBreak: [repository.name, entry.adapterId],
  };
}

async function listInstalledIds(
  root: string,
  warn: ((message: string) => void) | undefined,
): Promise<Set<string>> {
  try {
    const entries = await readdir(extensionsDir(root), { withFileTypes: true });
    return new Set(
      entries.filter((entry) => !entry.name.startsWith(".")).map((entry) => entry.name),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") warn?.(`无法枚举已安装适配器目录（${code ?? "UNKNOWN"}）`);
    return new Set();
  }
}

function createReceiptReader(
  root: string,
  installedIds: ReadonlySet<string>,
  warn: ((message: string) => void) | undefined,
): ReceiptReader {
  const cache = new Map<string, Promise<Receipt>>();
  return (id: string) => {
    if (!installedIds.has(id)) return Promise.resolve(undefined);
    const existing = cache.get(id);
    if (existing) return existing;
    const pending = readAdapterReceipt(root, id).catch((error: unknown) => {
      const code = adapterErrorCode(error, "ADAPTER_INTEGRITY_FAILED");
      warn?.(`适配器 ${id} 收据读取失败（${code}）`);
      return undefined;
    });
    cache.set(id, pending);
    return pending;
  };
}

async function expandEntry(
  repository: Repository,
  entry: CatalogEntry,
  loaded: ReadonlyMap<string, AdapterState> | undefined,
  receiptOf: ReceiptReader,
): Promise<CapabilityMatchCandidate[]> {
  const receipt = await receiptOf(entry.adapterId);
  const state = loaded?.get(entry.adapterId);
  const installed = receiptMatches(receipt, repository, entry);
  const inHost = state !== undefined && receiptMatches(state.receipt, repository, entry);
  return entry.capabilities.map((capability) => {
    const available = installed && inHost && state.availableCapabilities.has(
      adapterCapabilityKey(capability.tool, capability.sourceId, capabilityDedupKey(capability)),
    );
    return candidateOf(repository, entry, capability, { installed, loaded: inHost, available });
  });
}

async function expandSnapshot(
  read: SnapshotSuccess,
  loaded: ReadonlyMap<string, AdapterState> | undefined,
  receiptOf: ReceiptReader,
): Promise<CapabilityMatchCandidate[]> {
  const groups = await Promise.all(
    read.snapshot.entries.map((entry) =>
      expandEntry(read.repository, entry, loaded, receiptOf),
    ),
  );
  return groups.flat();
}

/** 按仓库索引与本地状态发现能力；单仓失败不影响其他仓库，全部失败才抛错。 */
export async function discoverRepository(
  root: string,
  params: RepositoryDiscoverParams,
  loaded?: ReadonlyMap<string, AdapterState>,
  signal?: AbortSignal,
  warn?: (message: string) => void,
): Promise<CapabilitySearchResult> {
  const repositories = await resolveRepositories(root, params.repository);
  const reads = await Promise.all(
    repositories.map((repository) => readOneRepository(root, repository, signal, warn)),
  );
  throwIfAllFailed(reads);
  const installedIds = await listInstalledIds(root, warn);
  ensureNotAborted(signal);
  const receiptOf = createReceiptReader(root, installedIds, warn);
  const groups = await Promise.all(
    reads.filter(isSuccess).map((read) => expandSnapshot(read, loaded, receiptOf)),
  );
  ensureNotAborted(signal);
  return matchCapabilityCandidates(groups.flat(), params);
}
