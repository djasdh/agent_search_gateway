/**
 * 源召回量解析（P1 公共契约）。
 *
 * - 未声明按 count、可调处理；
 * - count：显式值 > 声明默认值 > 网关独立默认值，并受 maxLimit 限制；
 *   adjustable:false 时忽略显式值，不覆盖源默认；
 * - page：只透传显式目标，不补默认值、不触发翻页；
 * - source：由源自行决定，不传召回数。
 */

import type { RecallCapability } from "../engines/provider.js";

function normalizeCount(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const normalized = Math.floor(value);
  return normalized >= 1 ? normalized : undefined;
}

export function resolveSourceRecall(
  capability: RecallCapability | undefined,
  requested: number | undefined,
  fallback: number,
): number | undefined {
  if (capability?.mode === "source") return undefined;
  const explicit = normalizeCount(requested);
  if (capability?.mode === "page") return explicit;

  const count = capability?.mode === "count" ? capability : undefined;
  const maxLimit = normalizeCount(count?.maxLimit);
  const defaultLimit = normalizeCount(count?.defaultLimit);
  const gatewayDefault = normalizeCount(fallback);
  const chosen =
    count?.adjustable === false
      ? (defaultLimit ?? gatewayDefault)
      : (explicit ?? defaultLimit ?? gatewayDefault);
  if (chosen === undefined) return undefined;
  return maxLimit === undefined ? chosen : Math.min(chosen, maxLimit);
}
