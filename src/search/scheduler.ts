/**
 * 新调度器执行语义（S-01..S-07）：
 * - 常驻源与首批轮换并发，常驻源结果全程复用；
 * - 轮换按批次顺序执行，以清洗后非空作为贡献判定（D-04）；
 * - 仅当前置源均无可用结果时才启动兜底，且不提前发送；
 * - 同一请求内每源最多执行一次；
 * - 所有阶段共享统一时间预算，取消/超时释放源级并发槽；
 * - 源级观测与错误集中在组件边界完成。
 *
 * 单源执行细节（超时、并发槽、状态/计费、协议适配与清洗）由 executor 负责；
 * 本文件只保留路由计划的调度策略与观测骨架。
 */

import type {
  EngineProviderContext,
  GatewaySearchError,
  SearchPage,
  SearchDisplay,
} from "../engines/provider.js";
import type { SourceCatalog } from "../engines/source-catalog.js";
import type { Logger } from "../logger.js";
import type { SearchSettings, SearxngSettings } from "../settings/index.js";
import type { CleanResult } from "./clean.js";
import type { RequestBudget } from "./budget.js";
import type { SourceRuntimeState } from "./source-state.js";
import type { SearxngScope } from "../engines/searxng-policy.js";
import type { RoutePlan } from "./routing.js";
import type { SourceExecutionMetric } from "./metrics.js";
import type { Semaphore } from "../utils/semaphore.js";
import { executeSingleSource } from "./executor.js";

export interface SchedulerRequest {
  query: string;
  categories: string[];
  language?: string;
  safeSearch?: string;
  /** 请求的显式单源召回数量；未提供时由源能力与网关默认值解析。 */
  recallLimit?: number;
  /** 转发给 SearXNG 的原始类别串（保留大小写/顺序）。 */
  searxngCategories?: string;
  /** 显式指定的 SearXNG 引擎名（由路由计划传入）。 */
  searxngEngines?: string[];
  /** 公网图床仅在 SearXNG 实际被调度时使用。 */
  queryForSearxng?: () => Promise<string | undefined>;
  /** 本地图片未取得公网 URL 时跳过 SearXNG（tineye 不参与）。 */
  disableSearxng?: boolean;
}

export interface ScheduledSourceOutcome {
  sourceId: string;
  displayName: string;
  role: SourceExecutionMetric["role"];
  batch?: number;
  ok: boolean;
  cleaned: CleanResult;
  rawCount: number;
  latencyMs: number;
  error?: GatewaySearchError;
  metric: SourceExecutionMetric;
  /** 响应级展示元数据（answers/corrections/suggestions/infoboxes）；逐条 items 不重复回传。 */
  display?: SearchDisplay;
}

export interface ScheduleResult {
  plan: RoutePlan;
  /** 实际执行的源结果，按计划顺序。 */
  outcomes: ScheduledSourceOutcome[];
  /** 所有计划候选的源级观测（含跳过/未触发）。 */
  sourceMetrics: SourceExecutionMetric[];
  canceled: boolean;
  timedOut: boolean;
  /** 实际调用的源终态里是否有成功且清洗后非空的结果。 */
  usable: boolean;
}

export interface SchedulerDeps {
  catalog: SourceCatalog;
  settings: SearchSettings;
  searxng: SearxngSettings;
  providerCtx: EngineProviderContext;
  logger: Logger;
  budget: RequestBudget;
  state: SourceRuntimeState;
  sourceSemaphores: Map<string, Semaphore>;
  clean: (
    sourceId: string,
    page: SearchPage,
    engines?: string[][],
  ) => CleanResult;
  /** 外部对象插件注册表；用于校验候选引用。 */
  objectPlugins?: ReadonlyMap<string, unknown>;
  /** 仅在 SearXNG 实际被调度前调用（用于配置探测/校验；纯原生请求不触发）。 */
  prepareSearxng: () => Promise<SearxngScope | undefined>;
}

function orderOutcomesByPlan(outcomes: ScheduledSourceOutcome[], plan: RoutePlan): ScheduledSourceOutcome[] {
  const order = new Map<string, number>();
  plan.candidates.forEach((candidate, index) => order.set(candidate.sourceId, index));
  return outcomes
    .map((outcome, index) => ({ outcome, index }))
    .sort((a, b) => {
      const oa = order.get(a.outcome.sourceId) ?? Number.MAX_SAFE_INTEGER;
      const ob = order.get(b.outcome.sourceId) ?? Number.MAX_SAFE_INTEGER;
      return oa !== ob ? oa - ob : a.index - b.index;
    })
    .map((entry) => entry.outcome);
}

/** 执行一次已生成的路由计划。调用方负责全局信号量与请求预算生命周期。 */
export async function executeRoutePlan(
  plan: RoutePlan,
  req: SchedulerRequest,
  deps: SchedulerDeps,
): Promise<ScheduleResult> {
  const { catalog, budget } = deps;
  const requestStart = performance.now();
  const metricById = new Map<string, SourceExecutionMetric>();
  const metricOrder: SourceExecutionMetric[] = [];

  for (const candidate of plan.candidates) {
    const isExcluded = candidate.skipReason === "excluded" || candidate.skipReason === "not_allowed";
    const metric: SourceExecutionMetric = {
      sourceId: candidate.sourceId,
      role: candidate.isSearxng ? "searxng" : candidate.role,
      batch: candidate.batch,
      planned: !isExcluded,
      called: false,
      status: candidate.skipReason ? "skipped" : "not_triggered",
      ...(candidate.skipReason ? { skipReason: candidate.skipReason } : {}),
      selectedReason: candidate.reason,
    };
    metricById.set(candidate.sourceId, metric);
    metricOrder.push(metric);
  }

  const taskById = new Map<string, Promise<ScheduledSourceOutcome | undefined>>();
  const outcomes: ScheduledSourceOutcome[] = [];

  const markNotTriggered = (sourceId: string, reason: string): void => {
    const metric = metricById.get(sourceId);
    if (!metric || metric.called) return;
    if (metric.status === "skipped") return;
    metric.status = "not_triggered";
    metric.skipReason = metric.skipReason ?? reason;
  };

  const executeSource = (sourceId: string): Promise<ScheduledSourceOutcome | undefined> => {
    const existing = taskById.get(sourceId);
    if (existing) return existing;
    const source = catalog.byId.get(sourceId);
    const metric = metricById.get(sourceId);
    if (!source || !metric || metric.skipReason) return Promise.resolve(undefined);
    const task = executeSingleSource(source, req, deps, metric, requestStart).then((outcome) => {
      if (outcome) outcomes.push(outcome);
      return outcome;
    });
    taskById.set(sourceId, task);
    return task;
  };

  // ---- 显式源：严格集合、并发一次执行完 ----
  if (plan.candidates.some((candidate) => candidate.role === "explicit")) {
    await Promise.all(plan.candidates.map((candidate) => executeSource(candidate.sourceId)));
    for (const metric of metricOrder) {
      if (!metric.called && metric.status === "not_triggered") {
        metric.skipReason ??= "not_called";
      }
    }
    const ordered = orderOutcomesByPlan(outcomes, plan);
    const usable = ordered.some((outcome) => outcome.ok && outcome.cleaned.results.length > 0);
    return {
      plan,
      outcomes: ordered,
      sourceMetrics: metricOrder,
      canceled: budget.canceled,
      timedOut: budget.timedOut,
      usable,
    };
  }

  // ---- 策略路由：resident 与首批 rotating 并发 ----
  const residentTasks = plan.resident.map(executeSource);
  for (const batch of plan.rotatingBatches) {
    if (budget.canceled || budget.exhausted) {
      for (const id of batch.sources) markNotTriggered(id, budget.canceled ? "cancelled" : "budget_exhausted");
      continue;
    }
    const batchTasks = batch.sources.map(executeSource);
    const batchResults = await Promise.all(batchTasks);
    const contributed = batchResults.some(
      (outcome) => outcome?.ok && outcome.cleaned.results.length > 0,
    );
    if (contributed) {
      // 后续轮换批次不再触发（标记原因）。
      const currentIndex = plan.rotatingBatches.findIndex((item) => item.index === batch.index);
      for (const later of plan.rotatingBatches.slice(currentIndex + 1)) {
        for (const id of later.sources) markNotTriggered(id, "previous_batch_contributed");
      }
      break;
    }
  }

  // 等 resident 完成（它们从开始就与首批轮换并发）。
  await Promise.all(residentTasks);
  const hasUsableBeforeFallback = outcomes.some(
    (outcome) => outcome.ok && outcome.cleaned.results.length > 0,
  );

  if (!hasUsableBeforeFallback) {
    if (budget.canceled || budget.exhausted) {
      for (const id of plan.fallback) {
        markNotTriggered(id, budget.canceled ? "cancelled" : "budget_exhausted");
      }
    } else {
      let fallbackContributed = false;
      for (const id of plan.fallback) {
        if (budget.canceled || budget.exhausted) {
          markNotTriggered(id, budget.canceled ? "cancelled" : "budget_exhausted");
          continue;
        }
        if (metricById.get(id)?.skipReason) continue;
        if (fallbackContributed) {
          markNotTriggered(id, "fallback_contributed");
          continue;
        }
        const outcome = await executeSource(id);
        if (outcome?.ok && outcome.cleaned.results.length > 0) fallbackContributed = true;
      }
    }
  } else {
    for (const id of plan.fallback) markNotTriggered(id, "results_available");
  }

  // 未调用且仍为 not_triggered 的候选补充明确原因。
  for (const metric of metricOrder) {
    if (!metric.called && metric.status === "not_triggered" && !metric.skipReason) {
      metric.skipReason = budget.canceled ? "cancelled" : budget.exhausted ? "budget_exhausted" : "not_triggered";
    }
  }

  const orderedOutcomes = orderOutcomesByPlan(outcomes, plan);
  const usable = orderedOutcomes.some((outcome) => outcome.ok && outcome.cleaned.results.length > 0);
  return {
    plan,
    outcomes: orderedOutcomes,
    sourceMetrics: metricOrder,
    canceled: budget.canceled,
    timedOut: budget.timedOut,
    usable,
  };
}
