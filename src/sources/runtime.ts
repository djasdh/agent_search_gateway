/**
 * 运行期 SourceState 装配：按安装根复用同一份状态（持久 SQLite 或宿主内存）。
 * 状态库在第一次实际读写时才打开；关闭由 closeGatewayRuntime 统一触发。
 */

import { resolve } from "node:path";
import { ENGINE_PROVIDERS } from "../engines/registry.js";
import type { Settings } from "../settings/index.js";
import type { SourcePolicy, SourceState, SourceStateOptions } from "./state.js";
import { createSourceState } from "./state.js";

/** 内置原生商业搜索源由实际注册表推导，不在运行期硬编码来源清单。 */
export const NATIVE_COMMERCIAL_SEARCH_IDS: readonly string[] = ENGINE_PROVIDERS
  .filter((provider) => provider.group === "gateway.search" || provider.group === "gateway.upstream")
  .map((provider) => provider.id);

const NATIVE_COMMERCIAL_SEARCH_ID_SET = new Set(NATIVE_COMMERCIAL_SEARCH_IDS);

export function isNativeCommercialSearch(id: string): boolean {
  return NATIVE_COMMERCIAL_SEARCH_ID_SET.has(id);
}

/** 安装根下的持久状态库路径。 */
export function sourceStatePath(root: string): string {
  return resolve(root, "data", "source-state.sqlite");
}

/** 根据 source_state.persistent 选择持久文件或当前宿主内存。 */
export function sourceStateOptions(
  settings: Pick<Settings, "source_state">,
  root: string,
  now?: () => number,
): SourceStateOptions {
  return {
    path: settings.source_state.persistent ? sourceStatePath(root) : ":memory:",
    ...(now ? { now } : {}),
  };
}

export function createRuntimeSourceState(
  settings: Pick<Settings, "source_state">,
  root: string,
  now?: () => number,
): SourceState {
  return createSourceState(sourceStateOptions(settings, root, now));
}

const sharedStates = new Map<string, SourceState>();

function sharedKey(settings: Pick<Settings, "source_state">, root: string): string {
  const resolved = resolve(root);
  return settings.source_state.persistent ? `file:${sourceStatePath(resolved)}` : `memory:${resolved}`;
}

/** 同一安装根与配置共享同一个 SourceState；不同根/存储模式互不串账。 */
export function sharedSourceState(
  settings: Pick<Settings, "source_state">,
  root = process.cwd(),
): SourceState {
  const key = sharedKey(settings, root);
  let state = sharedStates.get(key);
  if (!state) {
    state = createRuntimeSourceState(settings, resolve(root));
    sharedStates.set(key, state);
  }
  return state;
}

export function closeSharedSourceState(): void {
  const states = [...sharedStates.values()];
  sharedStates.clear();
  for (const state of states) state.close();
}

/** 状态查询失败时按不可用处理，不阻断目录/管理命令。 */
export function sourceStatusAvailable(state: SourceState, policy: SourcePolicy): boolean {
  try {
    return state.status(policy).available;
  } catch {
    return false;
  }
}
