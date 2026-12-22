/**
 * fetch 产物存储：把"抓到的非文本文件"落盘，返回本地路径 + `/files/<id>` 链接。
 *
 * - id = 内容 sha256（天然幂等 + 去重；全文 64 位 hex，不可猜）
 * - 布局：`<download_dir>/<前2位>/<sha256><ext>` + 同名 `.json` 侧车（记 contentType/sourceUrl）
 * - 清理：TTL（download_ttl_ms）+ 总量配额（download_max_total_bytes，按 mtime LRU）
 *
 * 必须作为**进程级单例**使用（见 server.ts 的 getFetchStore），不要放进每个 MCP 会话。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  type ReadStream,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import type { Logger } from "../logger.js";
import { extForContentType } from "./convert.js";

export interface StoredFile {
  id: string;
  path: string;
  /** 对外的下载路径（绝对 URL 由 service 层按配置拼接）。 */
  url: string;
  size: number;
  contentType: string;
  sourceUrl: string;
  createdAt: number;
  /** 是否命中了已存在的同内容文件（未重复写盘）。 */
  deduped: boolean;
}

export interface StoredFileRef {
  id: string;
  path: string;
  size: number;
  contentType: string;
  ext: string;
}

/** 插件作用域写入后的文件元信息；name/contentType 只来自该作用域自己的授权记录。 */
export interface StoredScopedFile extends StoredFile {
  name: string;
}

export interface StoredScopedFileRef extends StoredFileRef {
  name: string;
}

/** 侧车中保存的插件文件授权与展示元数据，随物理文件一起被 GC 删除。 */
interface SidecarGrant {
  scope: string;
  name: string;
  contentType: string;
  createdAt: number;
  size: number;
}

interface Sidecar {
  contentType: string;
  sourceUrl: string;
  createdAt: number;
  size: number;
  ext: string;
  /** 同字节可能被多个插件作用域独立写入，各自记录名称和类型，互不覆盖。 */
  files?: SidecarGrant[];
}

interface AliveEntry {
  id: string;
  subdir: string;
  path: string;
  metaPath: string;
  size: number;
  mtimeMs: number;
}

interface PendingSidecar {
  id: string;
  subdir: string;
  metaPath: string;
}

interface GcCounters {
  removed: number;
  freedBytes: number;
}

interface FoundData {
  path: string;
  ext: string;
}

interface WriteTarget {
  subdir: string;
  sidecarPath: string;
  existingSidecar: Sidecar | undefined;
  existing: FoundData | undefined;
  ext: string;
  path: string;
}

interface WriteRequest {
  bytes: Buffer;
  requestedExt: string;
  sourceUrl: string;
  contentType: string;
  scope: string | undefined;
  name: string | undefined;
  guard: () => void;
}

const ID_RE = /^[0-9a-f]{64}$/;
const EXT_RE = /^\.[a-zA-Z0-9]+$/;
const META_SUFFIX = ".json";
/** 触发总量配额后回收到上限的这一比例，避免每来一个文件就触发一轮删除。 */
const GC_KEEP_RATIO = 0.9;
const NOOP_GUARD = (): void => {};

let tempFileSeq = 0;

function removeQuietly(path: string | undefined): void {
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch {
    /* 清理失败不覆盖原始错误 */
  }
}

function restoreBytes(path: string, bytes: Buffer | undefined): void {
  if (bytes === undefined) return;
  try {
    writeFileSync(path, bytes);
  } catch {
    /* 尽力恢复原有侧车 */
  }
}

function readFileMaybe(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

function readDirSafe(dir: string): string[] | undefined {
  try {
    return readdirSync(dir);
  } catch {
    return undefined;
  }
}

function statSafe(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function isJsonExt(ext: string): boolean {
  return ext.toLowerCase() === META_SUFFIX;
}

function isDataExt(ext: string): boolean {
  return EXT_RE.test(ext) && !isJsonExt(ext);
}

/** 物理数据扩展名不能与 `.json` 侧车重名；无效或撞车时回退 `.bin`。 */
function safeDataExt(value: unknown, fallback: string): string {
  return typeof value === "string" && isDataExt(value) ? value : fallback;
}

function isSidecarName(name: string): boolean {
  return name.toLowerCase().endsWith(META_SUFFIX);
}

function isAlreadyExists(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null | undefined)?.code === "EEXIST";
}

function isTempName(name: string): boolean {
  return name.includes(".tmp-");
}

function isCandidateName(name: string): boolean {
  return !isTempName(name) && !isSidecarName(name) && name.lastIndexOf(".") > 0;
}

function parseSidecarRaw(raw: Buffer | undefined): Sidecar | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw.toString("utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Sidecar;
  } catch {
    return undefined;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isGrantFields(grant: Partial<SidecarGrant>): boolean {
  return (
    typeof grant.scope === "string" &&
    isNonEmptyString(grant.name) &&
    isNonEmptyString(grant.contentType) &&
    isFiniteNumber(grant.createdAt) &&
    isFiniteNumber(grant.size)
  );
}

function isGrant(value: unknown): value is SidecarGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return isGrantFields(value as Partial<SidecarGrant>);
}

function readGrants(meta: Sidecar | undefined): SidecarGrant[] {
  if (!meta || !Array.isArray(meta.files)) return [];
  return meta.files.filter(isGrant).map((grant) => ({ ...grant }));
}

function findGrant(meta: Sidecar | undefined, scope: string): SidecarGrant | undefined {
  return readGrants(meta).find((grant) => grant.scope === scope);
}

function isGrantExpired(grant: SidecarGrant, now: number, ttlMs: number): boolean {
  return now - grant.createdAt >= ttlMs;
}

function activeGrants(meta: Sidecar | undefined, now: number, ttlMs: number): SidecarGrant[] {
  return readGrants(meta).filter((grant) => !isGrantExpired(grant, now, ttlMs));
}

function buildGrant(
  request: WriteRequest,
  id: string,
  ext: string,
  now: number,
): SidecarGrant {
  const fallbackExt = request.scope === undefined ? ext : extForContentType(request.contentType);
  return {
    scope: request.scope ?? "",
    name: request.name || `${id}${fallbackExt}`,
    contentType: request.contentType,
    createdAt: now,
    size: request.bytes.length,
  };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function buildSidecarFields(
  request: WriteRequest,
  grant: SidecarGrant,
  existing: Sidecar | undefined,
): Pick<Sidecar, "contentType" | "sourceUrl" | "createdAt" | "size"> {
  if (request.scope === undefined) {
    return {
      contentType: request.contentType,
      sourceUrl: request.sourceUrl,
      createdAt: grant.createdAt,
      size: grant.size,
    };
  }
  return {
    contentType: nonEmptyString(existing?.contentType, grant.contentType),
    sourceUrl: nonEmptyString(existing?.sourceUrl, ""),
    createdAt: numberOr(existing?.createdAt, grant.createdAt),
    size: numberOr(existing?.size, grant.size),
  };
}

function composeSidecar(
  request: WriteRequest,
  grant: SidecarGrant,
  existing: Sidecar | undefined,
  ext: string,
  files: SidecarGrant[],
): Sidecar {
  const sidecar: Sidecar = { ...buildSidecarFields(request, grant, existing), ext };
  if (files.length > 0) sidecar.files = files;
  return sidecar;
}

export class FetchStore {
  constructor(
    private readonly dir: string,
    private readonly ttlMs: number,
    private readonly maxTotalBytes: number,
    private readonly logger?: Logger,
  ) {}

  private sidecarPath(subdir: string, id: string): string {
    return join(subdir, `${id}${META_SUFFIX}`);
  }

  private readSidecar(subdir: string, id: string): Sidecar | undefined {
    return parseSidecarRaw(readFileMaybe(this.sidecarPath(subdir, id)));
  }

  private refreshMtime(path: string, now: number): void {
    try {
      const t = now / 1000;
      utimesSync(path, t, t);
    } catch {
      /* 刷新 mtime 失败不影响可用性 */
    }
  }

  private writeSidecar(path: string, meta: Sidecar): boolean {
    const tempPath = `${path}.tmp-${process.pid}-${tempFileSeq++}-${randomBytes(4).toString("hex")}`;
    let written = false;
    try {
      writeFileSync(tempPath, JSON.stringify(meta), { flag: "wx" });
      written = true;
      renameSync(tempPath, path);
      return true;
    } catch (err) {
      // 仅清理本次创建或写入中的临时文件，不误删恰好同名的已有文件。
      if (written || !isAlreadyExists(err)) removeQuietly(tempPath);
      this.logger?.warn("fetch 产物侧车写入失败");
      return false;
    }
  }

  private writeSidecarGuarded(
    path: string,
    meta: Sidecar,
    guard: (() => void) | undefined,
  ): void {
    const original = readFileMaybe(path);
    const existed = existsSync(path);
    guard?.();
    if (!this.writeSidecar(path, meta)) throw new Error("侧车写入失败");
    try {
      guard?.();
    } catch (err) {
      if (existed) restoreBytes(path, original);
      else removeQuietly(path);
      throw err;
    }
  }

  /** 独占写入并返回；打开失败不触碰已有文件，写失败清理本次创建的文件。 */
  private writeExclusive(path: string, bytes: Buffer): void {
    const fd = openSync(path, "wx");
    try {
      writeFileSync(fd, bytes);
      closeSync(fd);
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        /* 描述符可能已经关闭 */
      }
      removeQuietly(path);
      throw err;
    }
  }

  private isDataName(name: string, prefix: string): boolean {
    return name.startsWith(prefix) && !isSidecarName(name) && !isTempName(name);
  }

  private dataCandidate(
    subdir: string,
    id: string,
    name: string,
    prefix: string,
  ): FoundData | undefined {
    if (!this.isDataName(name, prefix)) return undefined;
    const ext = name.slice(id.length);
    if (!isDataExt(ext)) return undefined;
    const candidate = join(subdir, name);
    return statSafe(candidate)?.isFile() ? { path: candidate, ext } : undefined;
  }

  private preferredDataPath(
    subdir: string,
    id: string,
    preferredExt: string | undefined,
  ): FoundData | undefined {
    if (!preferredExt || !isDataExt(preferredExt)) return undefined;
    const candidate = join(subdir, `${id}${preferredExt}`);
    return statSafe(candidate)?.isFile() ? { path: candidate, ext: preferredExt } : undefined;
  }

  private findDataPath(subdir: string, id: string, preferredExt?: string): FoundData | undefined {
    const preferred = this.preferredDataPath(subdir, id, preferredExt);
    if (preferred) return preferred;
    const names = readDirSafe(subdir);
    if (!names) return undefined;
    const prefix = `${id}.`;
    for (const name of names) {
      const found = this.dataCandidate(subdir, id, name, prefix);
      if (found) return found;
    }
    return undefined;
  }

  private locateStored(
    id: string,
    meta: Sidecar,
  ): (FoundData & { size: number }) | undefined {
    const subdir = join(this.dir, id.slice(0, 2));
    const found = this.findDataPath(subdir, id, safeDataExt(meta.ext, ".bin"));
    if (!found) return undefined;
    const st = statSafe(found.path);
    return st?.isFile() ? { ...found, size: st.size } : undefined;
  }

  private buildSidecar(
    request: WriteRequest,
    id: string,
    existing: Sidecar | undefined,
    ext: string,
    now: number,
  ): { sidecar: Sidecar; grant: SidecarGrant } {
    const grant = buildGrant(request, id, ext, now);
    const active = activeGrants(existing, now, this.ttlMs);
    const files =
      request.scope === undefined
        ? active
        : [...active.filter((item) => item.scope !== grant.scope), grant];
    return { sidecar: composeSidecar(request, grant, existing, ext, files), grant };
  }

  private resolveWriteTarget(id: string, requestedExt: string): WriteTarget {
    const subdir = join(this.dir, id.slice(0, 2));
    const sidecarPath = this.sidecarPath(subdir, id);
    const existingSidecar = parseSidecarRaw(readFileMaybe(sidecarPath));
    const preferred = safeDataExt(existingSidecar?.ext, "");
    const existing = this.findDataPath(subdir, id, preferred || undefined);
    const ext = existing?.ext ?? requestedExt;
    const path = existing?.path ?? join(subdir, `${id}${requestedExt}`);
    return { subdir, sidecarPath, existingSidecar, existing, ext, path };
  }

  private storeDedupedData(
    request: WriteRequest,
    target: WriteTarget,
    sidecar: Sidecar,
    now: number,
  ): void {
    const existing = target.existing!;
    request.guard();
    this.refreshMtime(existing.path, now);
    request.guard();
    this.writeSidecarGuarded(target.sidecarPath, sidecar, request.guard);
  }

  private storeNewData(
    request: WriteRequest,
    target: WriteTarget,
    sidecar: Sidecar,
  ): void {
    request.guard();
    mkdirSync(target.subdir, { recursive: true });
    request.guard();
    let dataCreated = false;
    try {
      this.writeExclusive(target.path, request.bytes);
      dataCreated = true;
      request.guard();
      this.writeSidecarGuarded(target.sidecarPath, sidecar, request.guard);
    } catch (err) {
      if (dataCreated) removeQuietly(target.path);
      throw err;
    }
  }

  /**
   * 统一落盘核心：公共 put 与插件 putScoped 统一生成元信息并写侧车；
   * 侧车写入失败一律终止，新建数据回滚清理，去重则保留原产物与授权。
   */
  private storeContent(request: WriteRequest): { file: StoredFile; name: string } {
    const id = createHash("sha256").update(request.bytes).digest("hex");
    request.guard();
    const requestedExt = safeDataExt(request.requestedExt, ".bin");
    const target = this.resolveWriteTarget(id, requestedExt);
    const now = Date.now();
    const baseSidecar = target.existing ? target.existingSidecar : undefined;
    const { sidecar, grant } = this.buildSidecar(request, id, baseSidecar, target.ext, now);
    if (target.existing) {
      this.storeDedupedData(request, target, sidecar, now);
    } else {
      this.storeNewData(request, target, sidecar);
    }
    const scoped = request.scope !== undefined;
    const file: StoredFile = {
      id,
      path: target.path,
      url: `/files/${id}`,
      size: request.bytes.length,
      contentType: scoped ? grant.contentType : request.contentType,
      sourceUrl: scoped ? "" : request.sourceUrl,
      createdAt: now,
      deduped: target.existing !== undefined,
    };
    return { file, name: grant.name };
  }

  /** 落盘；同 sha256 已存在时只刷新 mtime（推迟 TTL 清理）。 */
  put(
    bytes: Buffer,
    meta: { contentType: string; sourceUrl: string },
    guard?: () => void,
  ): StoredFile {
    return this.storeContent({
      bytes,
      requestedExt: extForContentType(meta.contentType),
      sourceUrl: meta.sourceUrl,
      contentType: meta.contentType,
      scope: undefined,
      name: undefined,
      guard: guard ?? NOOP_GUARD,
    }).file;
  }

  /** 插件作用域写入：同字节物理去重，名称/类型/授权按 scope 独立持久化到侧车。 */
  putScoped(
    bytes: Buffer,
    meta: { name?: string; contentType: string },
    scope: string,
    guard?: () => void,
  ): StoredScopedFile {
    const { file, name } = this.storeContent({
      bytes,
      requestedExt: extForContentType(meta.contentType),
      sourceUrl: "",
      contentType: meta.contentType,
      scope,
      name: meta.name,
      guard: guard ?? NOOP_GUARD,
    });
    return { ...file, name };
  }

  /** 按 id 取产物元信息；id 非法、侧车缺失或文件已被清走时返回 undefined。 */
  get(id: string): StoredFileRef | undefined {
    if (!ID_RE.test(id)) return undefined;
    const subdir = join(this.dir, id.slice(0, 2));
    const meta = this.readSidecar(subdir, id);
    if (!meta) return undefined;
    const found = this.locateStored(id, meta);
    if (!found) return undefined;
    return {
      id,
      path: found.path,
      size: found.size,
      contentType: nonEmptyString(meta.contentType, "application/octet-stream"),
      ext: found.ext,
    };
  }

  /** 仅返回该插件作用域写入过的授权记录；其他作用域和旧抓取元信息都不可见。 */
  getScoped(id: string, scope: string): StoredScopedFileRef | undefined {
    if (!ID_RE.test(id)) return undefined;
    const subdir = join(this.dir, id.slice(0, 2));
    const meta = this.readSidecar(subdir, id);
    const grant = findGrant(meta, scope);
    if (!meta || !grant) return undefined;
    if (isGrantExpired(grant, Date.now(), this.ttlMs)) return undefined;
    const found = this.locateStored(id, meta);
    if (!found) return undefined;
    return {
      id,
      path: found.path,
      size: found.size,
      contentType: grant.contentType,
      ext: found.ext,
      name: grant.name,
    };
  }

  /** 打开只读流（`GET /files/<id>` 用，避免把整个文件读进内存）。 */
  openReadStream(id: string): ReadStream | undefined {
    const ref = this.get(id);
    if (!ref) return undefined;
    return createReadStream(ref.path);
  }

  private removeDataFile(
    path: string,
    pending: PendingSidecar,
    pendingSidecars: Map<string, PendingSidecar>,
  ): number {
    const size = statSafe(path)?.size ?? 0;
    removeQuietly(path);
    if (!pendingSidecars.has(pending.metaPath)) {
      pendingSidecars.set(pending.metaPath, pending);
    }
    return size;
  }

  private remainingDataIds(subdir: string): Set<string> | undefined {
    const names = readDirSafe(subdir);
    if (!names) return undefined;
    const ids = new Set<string>();
    for (const name of names) {
      if (!isCandidateName(name)) continue;
      const dot = name.lastIndexOf(".");
      if (!isDataExt(name.slice(dot))) continue;
      const stat = statSafe(join(subdir, name));
      if (stat && !stat.isFile()) continue;
      ids.add(name.slice(0, dot));
    }
    return ids;
  }

  /** 按目录一次复核待删侧车；目录读取失败时保留全部侧车，等待下次清理。 */
  private removePendingSidecars(pending: Map<string, PendingSidecar>): void {
    const byDir = new Map<string, PendingSidecar[]>();
    for (const item of pending.values()) {
      const items = byDir.get(item.subdir);
      if (items) items.push(item);
      else byDir.set(item.subdir, [item]);
    }
    for (const [subdir, items] of byDir) {
      const remaining = this.remainingDataIds(subdir);
      if (!remaining) continue;
      for (const item of items) {
        if (!remaining.has(item.id)) removeQuietly(item.metaPath);
      }
    }
  }

  private collectSubdir(
    subdir: string,
    now: number,
    alive: AliveEntry[],
    pending: Map<string, PendingSidecar>,
  ): GcCounters {
    const files = readDirSafe(subdir);
    if (!files) return { removed: 0, freedBytes: 0 };
    const counters: GcCounters = { removed: 0, freedBytes: 0 };
    for (const f of files) {
      if (!isCandidateName(f)) continue;
      const path = join(subdir, f);
      const stat = statSafe(path);
      if (!stat || !stat.isFile()) continue;
      const dot = f.lastIndexOf(".");
      const id = f.slice(0, dot);
      const metaPath = this.sidecarPath(subdir, id);
      if (now - stat.mtimeMs > this.ttlMs) {
        counters.freedBytes += this.removeDataFile(
          path,
          { id, subdir, metaPath },
          pending,
        );
        counters.removed += 1;
        continue;
      }
      alive.push({
        id,
        subdir,
        path,
        metaPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    }
    return counters;
  }

  private enforceQuota(
    alive: AliveEntry[],
    pending: Map<string, PendingSidecar>,
  ): GcCounters {
    let total = alive.reduce((acc, e) => acc + e.size, 0);
    if (!(total > this.maxTotalBytes)) return { removed: 0, freedBytes: 0 };
    const target = Math.floor(this.maxTotalBytes * GC_KEEP_RATIO);
    const counters: GcCounters = { removed: 0, freedBytes: 0 };
    // 最旧的先删（LRU）
    alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of alive) {
      const freed = this.removeDataFile(
        e.path,
        { id: e.id, subdir: e.subdir, metaPath: e.metaPath },
        pending,
      );
      total -= freed;
      counters.freedBytes += freed;
      counters.removed += 1;
      if (total <= target) break;
    }
    return counters;
  }

  /** TTL + 总量配额清理；返回删除数量与释放字节数。 */
  gc(now: number = Date.now()): { removed: number; freedBytes: number } {
    const subdirs = readDirSafe(this.dir);
    if (!subdirs) return { removed: 0, freedBytes: 0 };

    const alive: AliveEntry[] = [];
    const pendingSidecars = new Map<string, PendingSidecar>();
    let removed = 0;
    let freedBytes = 0;
    for (const sub of subdirs) {
      const counts = this.collectSubdir(join(this.dir, sub), now, alive, pendingSidecars);
      removed += counts.removed;
      freedBytes += counts.freedBytes;
    }
    const quota = this.enforceQuota(alive, pendingSidecars);
    removed += quota.removed;
    freedBytes += quota.freedBytes;
    this.removePendingSidecars(pendingSidecars);

    if (removed > 0) {
      this.logger?.info(
        `fetch 产物清理: 删除 ${removed} 个文件，释放 ${(freedBytes / 1024 / 1024).toFixed(1)}MB`,
      );
    }
    return { removed, freedBytes };
  }

  private countSubdir(subdir: string): { files: number; bytes: number } {
    const names = readDirSafe(subdir);
    if (!names) return { files: 0, bytes: 0 };
    let files = 0;
    let bytes = 0;
    for (const f of names) {
      if (isSidecarName(f) || isTempName(f)) continue;
      const st = statSafe(join(subdir, f));
      if (st?.isFile()) {
        files += 1;
        bytes += st.size;
      }
    }
    return { files, bytes };
  }

  stats(): { files: number; bytes: number } {
    const subdirs = readDirSafe(this.dir);
    if (!subdirs) return { files: 0, bytes: 0 };
    let files = 0;
    let bytes = 0;
    for (const sub of subdirs) {
      const counts = this.countSubdir(join(this.dir, sub));
      files += counts.files;
      bytes += counts.bytes;
    }
    return { files, bytes };
  }
}
