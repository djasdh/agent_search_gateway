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
  path: string;
  metaPath: string;
  size: number;
  mtimeMs: number;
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
  strictSidecar: boolean;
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

function legacySidecar(
  request: WriteRequest,
  now: number,
  ext: string,
  grants: SidecarGrant[],
): Sidecar {
  const sidecar: Sidecar = {
    contentType: request.contentType,
    sourceUrl: request.sourceUrl,
    createdAt: now,
    size: request.bytes.length,
    ext,
  };
  if (grants.length > 0) sidecar.files = grants;
  return sidecar;
}

function pluginSidecar(
  existing: Sidecar | undefined,
  active: SidecarGrant[],
  grant: SidecarGrant,
  ext: string,
): Sidecar {
  const grants = active.filter((item) => item.scope !== grant.scope);
  grants.push(grant);
  return {
    contentType: nonEmptyString(existing?.contentType, grant.contentType),
    sourceUrl: nonEmptyString(existing?.sourceUrl, ""),
    createdAt: typeof existing?.createdAt === "number" ? existing.createdAt : grant.createdAt,
    size: typeof existing?.size === "number" ? existing.size : grant.size,
    ext,
    files: grants,
  };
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
  ): boolean {
    const original = readFileMaybe(path);
    const existed = existsSync(path);
    guard?.();
    if (!this.writeSidecar(path, meta)) return false;
    try {
      guard?.();
    } catch (err) {
      if (existed) restoreBytes(path, original);
      else removeQuietly(path);
      throw err;
    }
    return true;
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
    if (request.scope === undefined) {
      return { sidecar: legacySidecar(request, now, ext, active), grant };
    }
    return { sidecar: pluginSidecar(existing, active, grant, ext), grant };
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

  private canSkipLegacyWrite(request: WriteRequest, target: WriteTarget, now: number): boolean {
    if (request.scope !== undefined) return false;
    if (target.existingSidecar?.contentType !== request.contentType) return false;
    return !readGrants(target.existingSidecar).some((grant) =>
      isGrantExpired(grant, now, this.ttlMs)
    );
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
    if (this.canSkipLegacyWrite(request, target, now)) return;
    const ok = this.writeSidecarGuarded(target.sidecarPath, sidecar, request.guard);
    if (!ok && request.strictSidecar) throw new Error("侧车写入失败");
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
      const ok = this.writeSidecarGuarded(target.sidecarPath, sidecar, request.guard);
      if (!ok && request.strictSidecar) throw new Error("侧车写入失败");
    } catch (err) {
      if (dataCreated) removeQuietly(target.path);
      throw err;
    }
  }

  /**
   * 统一落盘核心。插件作用域写入走 strictSidecar，侧车失败时清理本次新建文件；
   * 原有 FetchStore.put 保持侧车失败只告警并保留数据的既有约定。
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
      strictSidecar: false,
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
      strictSidecar: true,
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

  private removeFile(path: string, metaPath: string): number {
    const size = statSafe(path)?.size ?? 0;
    removeQuietly(path);
    removeQuietly(metaPath);
    return size;
  }

  private collectSubdir(subdir: string, now: number, alive: AliveEntry[]): GcCounters {
    const files = readDirSafe(subdir);
    if (!files) return { removed: 0, freedBytes: 0 };
    const counters: GcCounters = { removed: 0, freedBytes: 0 };
    for (const f of files) {
      if (!isCandidateName(f)) continue;
      const path = join(subdir, f);
      const stat = statSafe(path);
      if (!stat || !stat.isFile()) continue;
      const dot = f.lastIndexOf(".");
      const metaPath = this.sidecarPath(subdir, f.slice(0, dot));
      if (now - stat.mtimeMs > this.ttlMs) {
        counters.freedBytes += this.removeFile(path, metaPath);
        counters.removed += 1;
        continue;
      }
      alive.push({ path, metaPath, size: stat.size, mtimeMs: stat.mtimeMs });
    }
    return counters;
  }

  private enforceQuota(alive: AliveEntry[]): GcCounters {
    let total = alive.reduce((acc, e) => acc + e.size, 0);
    if (!(total > this.maxTotalBytes)) return { removed: 0, freedBytes: 0 };
    const target = Math.floor(this.maxTotalBytes * GC_KEEP_RATIO);
    const counters: GcCounters = { removed: 0, freedBytes: 0 };
    // 最旧的先删（LRU）
    alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of alive) {
      const freed = this.removeFile(e.path, e.metaPath);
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
    let removed = 0;
    let freedBytes = 0;
    for (const sub of subdirs) {
      const counts = this.collectSubdir(join(this.dir, sub), now, alive);
      removed += counts.removed;
      freedBytes += counts.freedBytes;
    }
    const quota = this.enforceQuota(alive);
    removed += quota.removed;
    freedBytes += quota.freedBytes;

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
