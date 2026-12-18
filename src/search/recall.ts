/**
 * 源召回量解析。
 *
 * - 未声明按 count、可调处理；
 * - count：显式值 > 声明默认值 > 网关独立默认值，并受 maxLimit 限制；
 *   adjustable:false 时忽略显式值，不覆盖源默认；
 * - page：只透传显式目标，不补默认值、不触发翻页；
 * - source：由源自行决定，不传召回数。
 */

import type { RecallCapability } from "../engines/provider.js";

export function normalizeRecallCount(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const normalized = Math.floor(value);
  return normalized >= 1 ? normalized : undefined;
}

type CountCapability = Extract<RecallCapability, { mode: "count" }>;

function chooseCountLimit(
  count: CountCapability | undefined,
  explicit: number | undefined,
  defaultLimit: number | undefined,
  gatewayDefault: number | undefined,
): number | undefined {
  if (count?.adjustable === false) return defaultLimit ?? gatewayDefault;
  return explicit ?? defaultLimit ?? gatewayDefault;
}

function resolveCountRecall(count: CountCapability | undefined, explicit: number | undefined, fallback: number): number | undefined {
  const maxLimit = normalizeRecallCount(count?.maxLimit);
  const defaultLimit = normalizeRecallCount(count?.defaultLimit);
  const gatewayDefault = normalizeRecallCount(fallback);
  const chosen = chooseCountLimit(count, explicit, defaultLimit, gatewayDefault);
  if (chosen === undefined) return undefined;
  return maxLimit === undefined ? chosen : Math.min(chosen, maxLimit);
}

export function resolveSourceRecall(
  capability: RecallCapability | undefined,
  requested: number | undefined,
  fallback: number,
): number | undefined {
  if (capability?.mode === "source") return undefined;
  const explicit = normalizeRecallCount(requested);
  if (capability?.mode === "page") return explicit;
  const count = capability?.mode === "count" ? capability : undefined;
  return resolveCountRecall(count, explicit, fallback);
}
