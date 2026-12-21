/**
 * 搜索调度与来源配额的适配层。
 *
 * - 用当前搜索配置/密钥把规范源标识解析为 `sourcePolicy`；
 * - 为 routing 的分批前排序回调提供：过滤额度不可用源并按稳定类别组调用
 *   `SourceState.order`（0 随机 / 1 严格轮询 / 2 固定顺序）；
 * - 在最终出站边界原子预扣，并在上游返回后把归一化结果交给 `sourceFeedback` 结算。
 */

import type { SourceDescriptor } from "../engines/source-catalog.js";
import { sourceFeedback, sourcePolicy } from "../sources/policy.js";
import type {
  SourceFeedback,
  SourcePolicy,
  SourceState,
} from "../sources/state.js";
import type { GatewaySearchResult } from "../engines/provider.js";
import type { RotatingOrder, RotatingOrderResult } from "./routing.js";
import type { SearchRuntime, SearchSettingsDeps } from "./service-types.js";

export interface SourceReservation {
  policy: SourcePolicy;
  settle: (feedback: SourceFeedback) => void;
}

export type ReserveSourceResult =
  | { ok: true; reservation: SourceReservation }
  | { ok: false; skipReason: string };

/** 配置切片已由 runtime-service 限定为 search/fetch/扩展 quota，这里直接交给策略层。 */
export function searchSourcePolicy(
  deps: SearchSettingsDeps,
  sourceId: string,
  recallLimit?: number,
): SourcePolicy {
  return sourcePolicy(deps, deps.secrets, "search", sourceId, recallLimit);
}

/** 只读预检：避免对已知耗尽/冷却中的源发起任何上游请求（含配置探测）。 */
export function sourceUnavailableReason(
  state: SourceState,
  policy: SourcePolicy,
): string | undefined {
  const status = state.status(policy);
  if (status.available) return undefined;
  return status.reason ?? "quota_exhausted";
}

/** 原子预扣；state.reserve 的结算函数本身幂等，未拿到时按状态给出跳过原因。 */
export function reserveSearchSource(
  state: SourceState,
  policy: SourcePolicy,
): ReserveSourceResult {
  const settle = state.reserve(policy);
  if (settle) return { ok: true, reservation: { policy, settle } };
  const status = state.status(policy);
  return { ok: false, skipReason: status.reason ?? "quota_exhausted" };
}

/** 用归一化后的结果（合法 billing 与错误事实）生成一次结算反馈。 */
export function settleSourceQuota(
  reservation: SourceReservation,
  result: GatewaySearchResult,
): void {
  reservation.settle(
    sourceFeedback(
      reservation.policy,
      result.billing,
      result.ok ? undefined : result.error,
    ),
  );
}

interface FilteredRotating {
  active: SourceDescriptor[];
  skipped: Array<{ source: SourceDescriptor; reason: string }>;
}

function filterQuotaAvailable(
  runtime: SearchRuntime,
  sources: readonly SourceDescriptor[],
  recallLimit?: number,
): FilteredRotating {
  const active: SourceDescriptor[] = [];
  const skipped: Array<{ source: SourceDescriptor; reason: string }> = [];
  for (const source of sources) {
    const policy = searchSourcePolicy(runtime.deps, source.id, recallLimit);
    const reason = sourceUnavailableReason(runtime.sourceState, policy);
    if (reason === undefined) active.push(source);
    else skipped.push({ source, reason });
  }
  return { active, skipped };
}

function orderedSources(
  runtime: SearchRuntime,
  category: string,
  active: readonly SourceDescriptor[],
): SourceDescriptor[] {
  const mode = runtime.deps.search.routing?.distribution ?? 2;
  return runtime.sourceState.order(
    `search:routing:rotating:${category}`,
    active,
    mode,
  );
}

/** 注入 routing 的唯一排序回调：在真正分批前过滤额度不可用源，再推进一次轮询。 */
export function rotatingOrderFor(
  runtime: SearchRuntime,
  recallLimit?: number,
): RotatingOrder {
  return ({ category, sources }): RotatingOrderResult => {
    const filtered = filterQuotaAvailable(runtime, sources, recallLimit);
    return {
      ordered: orderedSources(runtime, category, filtered.active),
      skipped: filtered.skipped,
    };
  };
}
