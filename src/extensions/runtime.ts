/** 适配器宿主进程内运行期：持久化安装与正式 loader 的连接层。
 *
 * 已加载状态只在当前 Node 宿主进程内有效；同一 adapterId 的加载合并为 single-flight，
 * 提交注册表前后由 loader 统一做冲突检查，失败不留下半注册状态。
 */

import {
  appendExternalEngineProviders,
  validateExternalEngineProviders,
} from "../engines/registry.js";
import type { FetchProviderRegistry } from "../fetch/plugins/registry.js";
import {
  ensurePersisted,
  sameOrigin,
  type AdapterReceipt,
  type InstallTarget,
  type PersistedAdapter,
} from "./adapter-install.js";
import {
  ExtensionLoader,
  type AdapterState,
  type CommitDelta,
} from "./loader.js";
import { AdapterError } from "./repository/index.js";

export type { AdapterState } from "./loader.js";

export type AdapterInstallAck = Pick<AdapterReceipt, "id" | "repository" | "version" | "packageSha256"> &
  Pick<AdapterState, "missing"> & {
    availability: AdapterState["available"];
    installed: true;
    loaded: true;
    changed: boolean;
  };

export interface AdapterRuntime {
  readonly loaded: ReadonlyMap<string, AdapterState>;
  install(
    target: InstallTarget,
    signal?: AbortSignal,
    warn?: (message: string) => void,
  ): Promise<AdapterInstallAck>;
}

export interface CreateAdapterRuntimeOptions {
  root: string;
  loader: ExtensionLoader;
  fetchRegistry?: FetchProviderRegistry;
}

interface PendingLoad {
  receipt: AdapterReceipt;
  promise: Promise<AdapterState>;
}

function samePackage(a: AdapterReceipt, b: AdapterReceipt): boolean {
  return (
    a.id === b.id &&
    a.version === b.version &&
    a.packageSha256 === b.packageSha256 &&
    sameOrigin(a.origin, b.origin)
  );
}

function conflictError(id: string, detail: string): AdapterError {
  return new AdapterError("ADAPTER_CONFLICT", `适配器 ${id} ${detail}`);
}

function receiptConflict(
  id: string,
  current: AdapterReceipt,
  incoming: AdapterReceipt,
): AdapterError | undefined {
  if (samePackage(current, incoming)) return undefined;
  return conflictError(id, "已加载其它版本或来源的包，当前宿主不允许热替换");
}

function ackDictionary(state: AdapterState, changed: boolean): AdapterInstallAck {
  const { receipt, available, missing } = state;
  return {
    id: receipt.id,
    repository: receipt.repository,
    version: receipt.version,
    packageSha256: receipt.packageSha256,
    installed: true,
    loaded: true,
    availability: available,
    changed,
    ...(missing && { missing: structuredClone(missing) }),
  };
}

function registerDelta(
  delta: CommitDelta,
  fetchRegistry: FetchProviderRegistry | undefined,
): void {
  // 先完成两边校验，再提交，避免注册冲突留下半状态。
  fetchRegistry?.validate(delta.fetch);
  try {
    validateExternalEngineProviders(delta.engines);
    appendExternalEngineProviders(delta.engines);
  } catch (error) {
    if (error instanceof AdapterError) throw error;
    throw new AdapterError(
      "ADAPTER_CONFLICT",
      error instanceof Error ? error.message : String(error),
    );
  }
  fetchRegistry?.register(delta.fetch);
}

class AdapterRuntimeImpl implements AdapterRuntime {
  readonly root: string;
  private readonly loader: ExtensionLoader;
  private readonly fetchRegistry?: FetchProviderRegistry;
  private readonly pending = new Map<string, PendingLoad>();

  constructor(options: CreateAdapterRuntimeOptions) {
    this.root = options.root;
    this.loader = options.loader;
    this.fetchRegistry = options.fetchRegistry;
  }

  get loaded(): ReadonlyMap<string, AdapterState> {
    return this.loader.loadedAdapters;
  }

  async install(
    target: InstallTarget,
    signal?: AbortSignal,
    warn?: (message: string) => void,
  ): Promise<AdapterInstallAck> {
    const loadedReceipts = new Map<string, AdapterReceipt>();
    for (const [id, state] of this.loaded) loadedReceipts.set(id, state.receipt);
    const persisted = await ensurePersisted(
      this.root,
      target,
      signal,
      loadedReceipts,
      warn,
    );
    const state = await this.ensureLoaded(persisted);
    return ackDictionary(state, persisted.changed);
  }

  ensureLoaded(persisted: PersistedAdapter): Promise<AdapterState> {
    const receipt = persisted.receipt;
    const loaded = this.loaded.get(receipt.id);
    if (loaded) {
      const error = receiptConflict(receipt.id, loaded.receipt, receipt);
      return error ? Promise.reject(error) : Promise.resolve(this.loader.refreshAvailability(loaded));
    }
    const pending = this.pending.get(receipt.id);
    if (pending) {
      const error = receiptConflict(receipt.id, pending.receipt, receipt);
      return error ? Promise.reject(error) : pending.promise;
    }
    let promise: Promise<AdapterState>;
    promise = this.performLoad(persisted).finally(() => {
      if (this.pending.get(receipt.id)?.promise === promise) {
        this.pending.delete(receipt.id);
      }
    });
    this.pending.set(receipt.id, { receipt, promise });
    return promise;
  }

  private performLoad(persisted: PersistedAdapter): Promise<AdapterState> {
    return this.loader.loadPersisted(persisted, {
      onCommit: (delta) => registerDelta(delta, this.fetchRegistry),
    });
  }
}

/** 创建绑定正式 loader 与 fetch 注册表的适配器运行期。 */
export function createAdapterRuntime(options: CreateAdapterRuntimeOptions): AdapterRuntime {
  return new AdapterRuntimeImpl(options);
}

/** 仅供测试或调用方需要单飞加载钩子时使用；不改变 AdapterRuntime 公开契约。 */
export function ensureAdapterLoaded(
  runtime: AdapterRuntime,
  persisted: PersistedAdapter,
): Promise<AdapterState> {
  if (runtime instanceof AdapterRuntimeImpl) return runtime.ensureLoaded(persisted);
  throw new AdapterError("ADAPTER_LOAD_FAILED", "适配器运行期实例不支持增量加载");
}
