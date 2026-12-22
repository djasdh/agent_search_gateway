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

const STANDARD_CATEGORIES = [
  "invalid_request",
  "authentication",
  "permission_denied",
  "rate_limited",
  "quota_exhausted",
  "timeout",
  "cancelled",
  "network",
  "unsupported",
  "unavailable",
  "protocol_error",
  "invalid_response",
  "unknown",
] as const;

const CODE_FALLBACK_CATEGORY: Record<string, (typeof STANDARD_CATEGORIES)[number]> = {
  SEARCH_INVALID: "invalid_request",
  SEARCH_AUTH_REQUIRED: "authentication",
  SEARCH_TIMEOUT: "timeout",
  SEARCH_UPSTREAM: "unknown",
};

/** 分页读取/保存是网关本地错误，不包装成上游失败分类。 */
const PAGE_FAILURE_CODES: ReadonlySet<string> = new Set([
  ErrorCodes.SEARCH_PAGE_NOT_FOUND,
  ErrorCodes.SEARCH_PAGE_OUT_OF_RANGE,
  ErrorCodes.SEARCH_PAGE_STORAGE,
]);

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
  const name = err instanceof Error ? err.name : typeof err;
  logger.warn(`搜索执行异常: ${name}`);
  return {
    ok: false,
    code: ErrorCodes.SEARCH_UPSTREAM,
    text: withCode(
      ErrorCodes.SEARCH_UPSTREAM,
      "搜索失败（unknown）：搜索执行异常，请稍后重试或检查源配置。",
    ),
  };
}

function hasStandardCategory(text: string): boolean {
  return STANDARD_CATEGORIES.some((category) => text.includes(`（${category}）`));
}

function fallbackCategory(code: NonNullable<SearchOutcome["code"]>, text: string): string {
  if (code === ErrorCodes.SEARCH_TIMEOUT && text.includes("取消")) return "cancelled";
  return CODE_FALLBACK_CATEGORY[code] ?? "unknown";
}

function ensureCategory(code: NonNullable<SearchOutcome["code"]>, text: string): string {
  if (hasStandardCategory(text)) return text;
  const category = fallbackCategory(code, text);
  const body = text.replace(/^\[[^\]]+\]\s*/, "");
  return withCode(code, `搜索失败（${category}）：${body}`);
}

function ensureCancelledCategory(
  code: NonNullable<SearchOutcome["code"]>,
  text: string,
): string {
  const cancelled = code === ErrorCodes.SEARCH_TIMEOUT && text.includes("请求已取消");
  if (!cancelled || text.includes("（cancelled）")) return text;
  return text.replace(/（[a-z_]+）/, "（cancelled）");
}

function ensureInvalidAdvice(
  code: NonNullable<SearchOutcome["code"]>,
  text: string,
): string {
  if (code !== ErrorCodes.SEARCH_INVALID || text.includes("请")) return text;
  return `${text}\n\n请检查请求参数或搜索源配置。`;
}

function withFailureCategory(outcome: SearchOutcome): SearchOutcome {
  if (outcome.ok || !outcome.code) return outcome;
  let text = withCode(outcome.code, outcome.text ?? "");
  if (PAGE_FAILURE_CODES.has(outcome.code)) return { ...outcome, text };
  text = ensureCategory(outcome.code, text);
  text = ensureCancelledCategory(outcome.code, text);
  text = ensureInvalidAdvice(outcome.code, text);
  return { ...outcome, text };
}

async function runRequest(scope: RequestScope): Promise<SearchOutcome> {
  const { runtime, metrics, budget } = scope;
  let outcome: SearchOutcome;
  try {
    outcome = withFailureCategory(await runUnifiedSearch(scope));
  } catch (err) {
    outcome = withFailureCategory(exceptionOutcome(runtime.logger, err));
    metrics.extra.outcome = "exception";
    metrics.extra.errorCode = ErrorCodes.SEARCH_UPSTREAM;
    metrics.extra.incomplete = true;
    metrics.extra.finalCount = 0;
    metrics.extra.resultSources = [];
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
