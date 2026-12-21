import type { SourcePeriod } from "../state.js";

export type PolicyKind = "search" | "fetch";

/** 来源自行声明的额度单位、默认周期上限与单次预扣量。 */
export interface SourceRule {
  vendor: string;
  unit: string;
  limit: number;
  period: SourcePeriod;
  /** 可选：覆盖默认耗尽冷却（毫秒），未声明回退 1 天。 */
  retryMs?: number;
  units(kind: PolicyKind, recallLimit: number): number;
  /** 可选：按配置解析未显式 quota.limit 时的默认额度，未声明回退 rule.limit。 */
  defaultLimit?: (config: unknown) => number;
  /** 可选：动态账户键（仅该厂商声明时生效）；返回 undefined 则使用共享厂商账户。 */
  dynamicAccountKey?: (id: string, hasExplicitLimit: boolean) => string | undefined;
}
