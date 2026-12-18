/**
 * 引擎对象统一抽象：一次 list/plan 在各存储适配器间共享的契约。
 *
 * - 公共类型（kind / group / record）在 `src/engines/types.ts`，CLI 与运行期共用；
 * - `EngineStore` 只负责「读列表」与「算写入计划」，不直接落盘。
 */

import type { LoadedDocument } from "../config/gateway.js";
import type { SearxngEngineState } from "../config/searxng.js";
import type { RootPaths } from "../root.js";
import type { EngineGroup, EngineRecord } from "../../engines/types.js";

export type {
  EngineKind,
  EngineSource,
  EngineGroup,
  EngineRecord,
} from "../../engines/types.js";

export interface EngineChange {
  group: EngineGroup;
  name: string;
  enabled: boolean;
}

export interface EngineWrite {
  path: string;
  text: string;
}

export interface EnginePlan {
  /** 实际发生变化的 canonical id。 */
  changed: string[];
  writes: EngineWrite[];
}

export interface SearxngInstance {
  /** `search.sources.<id>` 实例 ID；本地托管实例固定为 `searxng`。 */
  id: string;
  url: string;
  /** 仅本地托管的 `searxng` 实例对应 data/deps/searxng/settings.yml。 */
  local: boolean;
}

export interface EngineContext {
  paths: RootPaths;
  config: LoadedDocument;
  configPlain: Record<string, unknown>;
  secrets: Record<string, unknown>;
  searxng: SearxngEngineState[];
  /** 兼容旧调用方/测试注入的单一实例地址；未配置实例时为空。 */
  searxngUrl?: string;
  /** 显式配置的 SearXNG 实例（区分本地 id `searxng` 与远端实例）。 */
  searxngInstances?: SearxngInstance[];
}

export interface EngineStore {
  /** "searxng" | "gateway.yaml" */
  readonly id: string;
  readonly groups: readonly EngineGroup[];
  list(ctx: EngineContext): EngineRecord[];
  listAll?(ctx: EngineContext): Promise<EngineRecord[]>;
  plan(changes: readonly EngineChange[], ctx: EngineContext): EnginePlan;
}
