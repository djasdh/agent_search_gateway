import { randomUUID } from "node:crypto";
import type { Logger } from "../logger.js";
import { ErrorCodes, withCode } from "../utils/errors.js";
import { RequestBudget } from "./budget.js";
import { completeSingleResult, deliverSearch } from "./delivery.js";
import { executeSearchPlan } from "./execution.js";
import { emitMetricsSafe } from "./metrics-report.js";
import { prepareSearchPlan } from "./request-plan.js";
import {
  budgetStopReason,
  canceledOutcome,
  isSearchFailure,
} from "./service-helpers.js";
import type {
  RequestScope,
  SearchOutcome,
  SearchParams,
  SearchRuntime,
  SingleSourceRequest,
  SingleSourceResult,
} from "./service-types.js";

function createRequestScope(runtime: SearchRuntime, params: SearchParams): RequestScope {
  const metrics = {
    requestId: randomUUID(),
    tStart: performance.now(),
    params,
    extra: {},
  };
  const budget = new RequestBudget(
    params.timeoutMs ?? runtime.deps.search.request_timeout_ms,
    params.signal,
  );
  return { runtime, metrics, budget };
}

function exceptionOutcome(logger: Logger, err: unknown): SearchOutcome {
  const message = err instanceof Error ? err.message : String(err);
  logger.warn(`搜索执行异常: ${message}`);
  return {
    ok: false,
    code: ErrorCodes.SEARCH_UPSTREAM,
    text: withCode(
      ErrorCodes.SEARCH_UPSTREAM,
      `搜索失败（exception）：${message}\n\n请稍后重试，或更换关键词。`,
    ),
  };
}

async function runRequest(scope: RequestScope): Promise<SearchOutcome> {
  const { runtime, metrics, budget } = scope;
  let outcome: SearchOutcome;
  try {
    outcome = await runUnifiedSearch(scope);
  } catch (err) {
    outcome = exceptionOutcome(runtime.logger, err);
    metrics.extra.outcome = "exception";
  } finally {
    budget.dispose();
  }
  if (!metrics.single) emitMetricsSafe(scope, outcome);
  return outcome;
}

export function runSearchRequest(
  runtime: SearchRuntime,
  params: SearchParams,
): Promise<SearchOutcome> {
  return runRequest(createRequestScope(runtime, params));
}

export async function runSingleSourceRequest(
  runtime: SearchRuntime,
  request: SingleSourceRequest,
): Promise<SingleSourceResult> {
  const { sourceId, ...params } = request;
  const scope = createRequestScope(runtime, params);
  const normalizedId = typeof sourceId === "string" ? sourceId.trim() : "";
  scope.metrics.single = {
    sourceId: normalizedId,
    role: "explicit",
    planned: true,
    called: false,
    status: "skipped",
  };
  const outcome = await runRequest(scope);
  return completeSingleResult(scope.metrics, outcome);
}

type SlotAcquisition =
  | { ok: true; release: () => void }
  | { ok: false; reason: "cancelled" | "budget" };

async function acquireRequestSlot(
  scope: RequestScope,
  tQueue: number,
): Promise<SlotAcquisition> {
  const { runtime, metrics, budget } = scope;
  const before = budgetStopReason(budget);
  if (before) return { ok: false, reason: before };
  let release: () => void;
  try {
    release = await runtime.sem.acquire(budget.signal);
  } catch {
    metrics.extra.queueMs = performance.now() - tQueue;
    const reason = budget.canceled ? "cancelled" : "budget";
    return { ok: false, reason };
  }
  const acquired = performance.now();
  metrics.extra.queueMs = acquired - tQueue;
  metrics.extra.preMs = acquired - metrics.tStart;
  const after = budgetStopReason(budget);
  if (after) {
    release();
    return { ok: false, reason: after };
  }
  return { ok: true, release };
}

async function runUnifiedSearch(scope: RequestScope): Promise<SearchOutcome> {
  const { metrics, budget } = scope;
  const prepared = await prepareSearchPlan(scope);
  if (isSearchFailure(prepared)) return prepared;
  const tQueue = performance.now();
  let release: (() => void) | undefined;
  try {
    const slot = await acquireRequestSlot(scope, tQueue);
    if (!slot.ok) return canceledOutcome(slot.reason, budget.totalMs, metrics.extra);
    release = slot.release;
    const stopped = budgetStopReason(budget);
    if (stopped) return canceledOutcome(stopped, budget.totalMs, metrics.extra);
    const execution = await executeSearchPlan(scope, prepared);
    if (isSearchFailure(execution)) return execution;
    return await deliverSearch(scope, prepared, execution);
  } finally {
    release?.();
  }
}
