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
import type { PlanCandidate, RoutePlan, RoutePlanBatch } from "./routing.js";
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
  /** 正式请求入口捕获的 performance.now() 单调时钟起点，源时间线相对该点记录。 */
  requestStartMs: number;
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

interface PlanRunState {
  plan: RoutePlan;
  req: SchedulerRequest;
  deps: SchedulerDeps;
  metricById: Map<string, SourceExecutionMetric>;
  metricOrder: SourceExecutionMetric[];
  taskById: Map<string, Promise<ScheduledSourceOutcome | undefined>>;
  outcomes: ScheduledSourceOutcome[];
}

function metricForCandidate(candidate: PlanCandidate): SourceExecutionMetric {
  const isExcluded = candidate.skipReason === "excluded" || candidate.skipReason === "not_allowed";
  return {
    sourceId: candidate.sourceId,
    role: candidate.isSearxng ? "searxng" : candidate.role,
    batch: candidate.batch,
    planned: !isExcluded,
    called: false,
    status: candidate.skipReason ? "skipped" : "not_triggered",
    ...(candidate.skipReason ? { skipReason: candidate.skipReason } : {}),
    selectedReason: candidate.reason,
  };
}

function createPlanRunState(
  plan: RoutePlan,
  req: SchedulerRequest,
  deps: SchedulerDeps,
): PlanRunState {
  const metricById = new Map<string, SourceExecutionMetric>();
  const metricOrder: SourceExecutionMetric[] = [];
  for (const candidate of plan.candidates) {
    const metric = metricForCandidate(candidate);
    metricById.set(candidate.sourceId, metric);
    metricOrder.push(metric);
  }
  return {
    plan,
    req,
    deps,
    metricById,
    metricOrder,
    taskById: new Map(),
    outcomes: [],
  };
}

function markNotTriggered(state: PlanRunState, sourceId: string, reason: string): void {
  const metric = state.metricById.get(sourceId);
  if (!metric) return;
  if (metric.called) return;
  if (metric.status === "skipped") return;
  metric.status = "not_triggered";
  metric.skipReason ??= reason;
}

function markSourcesNotTriggered(
  state: PlanRunState,
  sourceIds: readonly string[],
  reason: string,
): void {
  for (const sourceId of sourceIds) markNotTriggered(state, sourceId, reason);
}

function executeSource(
  state: PlanRunState,
  sourceId: string,
): Promise<ScheduledSourceOutcome | undefined> {
  const existing = state.taskById.get(sourceId);
  if (existing) return existing;
  const source = state.deps.catalog.byId.get(sourceId);
  const metric = state.metricById.get(sourceId);
  if (!source) return Promise.resolve(undefined);
  if (!metric) return Promise.resolve(undefined);
  if (metric.skipReason) return Promise.resolve(undefined);
  const task = executeSingleSource(source, state.req, state.deps, metric).then((outcome) => {
    if (outcome) state.outcomes.push(outcome);
    return outcome;
  });
  state.taskById.set(sourceId, task);
  return task;
}

function outcomeContributed(outcome: ScheduledSourceOutcome | undefined): boolean {
  if (!outcome) return false;
  if (!outcome.ok) return false;
  return outcome.cleaned.results.length > 0;
}

function budgetStopReason(budget: RequestBudget): "cancelled" | "budget_exhausted" | undefined {
  if (budget.canceled) return "cancelled";
  if (budget.exhausted) return "budget_exhausted";
  return undefined;
}

function buildScheduleResult(state: PlanRunState): ScheduleResult {
  const orderedOutcomes = orderOutcomesByPlan(state.outcomes, state.plan);
  return {
    plan: state.plan,
    outcomes: orderedOutcomes,
    sourceMetrics: state.metricOrder,
    canceled: state.deps.budget.canceled,
    timedOut: state.deps.budget.timedOut,
    usable: orderedOutcomes.some(outcomeContributed),
  };
}

async function executeExplicitPlan(state: PlanRunState): Promise<ScheduleResult> {
  await Promise.all(
    state.plan.candidates.map((candidate) => executeSource(state, candidate.sourceId)),
  );
  for (const metric of state.metricOrder) {
    if (metric.called) continue;
    if (metric.status !== "not_triggered") continue;
    metric.skipReason ??= "not_called";
  }
  return buildScheduleResult(state);
}

function markLaterBatchesNotTriggered(state: PlanRunState, batch: RoutePlanBatch): void {
  const currentIndex = state.plan.rotatingBatches.findIndex((item) => item.index === batch.index);
  const laterBatches = state.plan.rotatingBatches.slice(currentIndex + 1);
  for (const later of laterBatches) {
    markSourcesNotTriggered(state, later.sources, "previous_batch_contributed");
  }
}

async function runRotatingBatches(state: PlanRunState): Promise<void> {
  for (const batch of state.plan.rotatingBatches) {
    const reason = budgetStopReason(state.deps.budget);
    if (reason) {
      markSourcesNotTriggered(state, batch.sources, reason);
      continue;
    }
    const batchTasks = batch.sources.map((sourceId) => executeSource(state, sourceId));
    const batchResults = await Promise.all(batchTasks);
    if (!batchResults.some(outcomeContributed)) continue;
    markLaterBatchesNotTriggered(state, batch);
    break;
  }
}

async function executeFallbackSequence(state: PlanRunState): Promise<void> {
  let fallbackContributed = false;
  for (const sourceId of state.plan.fallback) {
    const reason = budgetStopReason(state.deps.budget);
    if (reason) {
      markNotTriggered(state, sourceId, reason);
      continue;
    }
    if (state.metricById.get(sourceId)?.skipReason) continue;
    if (fallbackContributed) {
      markNotTriggered(state, sourceId, "fallback_contributed");
      continue;
    }
    const outcome = await executeSource(state, sourceId);
    if (outcomeContributed(outcome)) fallbackContributed = true;
  }
}

async function runFallback(state: PlanRunState): Promise<void> {
  const reason = state.outcomes.some(outcomeContributed)
    ? "results_available"
    : budgetStopReason(state.deps.budget);
  if (reason !== undefined) {
    markSourcesNotTriggered(state, state.plan.fallback, reason);
    return;
  }
  await executeFallbackSequence(state);
}

function finalizeUncalledMetrics(
  metrics: readonly SourceExecutionMetric[],
  budget: RequestBudget,
): void {
  for (const metric of metrics) {
    if (metric.called) continue;
    if (metric.status !== "not_triggered") continue;
    if (metric.skipReason) continue;
    metric.skipReason = budgetStopReason(budget) ?? "not_triggered";
  }
}

async function executeStrategyPlan(state: PlanRunState): Promise<ScheduleResult> {
  const residentTasks = state.plan.resident.map((sourceId) => executeSource(state, sourceId));
  await runRotatingBatches(state);
  await Promise.all(residentTasks);
  await runFallback(state);
  finalizeUncalledMetrics(state.metricOrder, state.deps.budget);
  return buildScheduleResult(state);
}

/** 执行一次已生成的路由计划。调用方负责全局信号量与请求预算生命周期。 */
export async function executeRoutePlan(
  plan: RoutePlan,
  req: SchedulerRequest,
  deps: SchedulerDeps,
): Promise<ScheduleResult> {
  const state = createPlanRunState(plan, req, deps);
  if (plan.candidates.some((candidate) => candidate.role === "explicit")) {
    return executeExplicitPlan(state);
  }
  return executeStrategyPlan(state);
}
