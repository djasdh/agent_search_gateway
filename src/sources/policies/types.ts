import type { SourcePeriod } from "../state.js";

export type PolicyKind = "search" | "fetch";

/** 来源自行声明的额度单位、默认周期上限与单次预扣量。 */
export interface SourceRule {
  vendor: string;
  unit: string;
  limit: number;
  period: SourcePeriod;
  units(kind: PolicyKind, recallLimit: number): number;
}
