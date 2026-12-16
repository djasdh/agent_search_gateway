/**
 * 新调度器执行语义（S-01..S-07）：
 * - 常驻源与首批轮换并发，常驻源结果全程复用；
 * - 轮换按批次顺序执行，以清洗后非空作为贡献判定（D-04）；
 * - 仅当前置源均无可用结果时才启动兜底，且不提前发送；
 * - 同一请求内每源最多执行一次；
 * - 所有阶段共享统一时间预算，取消/超时释放源级并发槽；
 * - 源级观测与错误集中在组件边界完成。
 */

import type { EngineProvider, EngineProviderContext, GatewaySearchError, GatewaySearchResult } from "../engines/provider.js";
import type { SourceCatalog, SourceDescriptor } from "../engines/source-catalog.js";
import type { Logger } from "../logger.js";
import type { SearchSettings, SearxngSettings } from "../settings/index.js";
import type { CleanResult } from "./clean.js";
import { RequestBudget } from "./budget.js";
import { billingMetric, SourceRuntimeState } from "./source-state.js";
import { searchSearxng } from "./searxng.js";
import type { SearxngResponse } from "./searxng.js";
import type { RoutePlan, PlanCandidate } from "./routing.js";
import type { SourceExecutionMetric } from "./metrics.js";
import { Semaphore } from "../utils/semaphore.js";

export interface SchedulerRequest {
  query: string;
  category: string;
  categories: string[];
  language?: string;
  safeSearch?: string;
  limit: number;
  minScore?: number;
  hot?: boolean;
  /** 转发给 SearXNG 的原始类别串（保留大小写/顺序）。 */
  searxngCategories?: string;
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
  searxngData?: SearxngResponse;
}

export interface ScheduleResult {
  plan: RoutePlan;
  /** 实际执行/尝试的源结果（按执行完成顺序或计划顺序）。 */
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
  clean: (sourceId: string, results: NonNullable<Extract<GatewaySearchResult, { ok: true }>["results"]>) => CleanResult;
}

function abortError(timeout: boolean): Error {
  const err = new Error(timeout ? "operation timed out" : "operation aborted");
  err.name = timeout ? "TimeoutError" : "AbortError";
  return err;
}

/** 与 signal 竞速；超时/取消时按 timeout() 标记 TimeoutError/AbortError（调度器与 bench 单源共用）。 */
export async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeout: () => boolean = () => false,
): Promise<T> {
  if (signal.aborted) throw abortError(timeout());
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(abortError(timeout()));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function searxngTimeoutForCategory(settings: SearchSettings, searxng: SearxngSettings, categories: string[]): number {
  for (const category of categories) {
    const configured = settings.category_timeout_ms?.[category];
    if (configured !== undefined) return configured;
  }
  return searxng.timeout_ms;
}

function errorMetricOf(error: GatewaySearchError): NonNullable<SourceExecutionMetric["error"]> {
  return {
    kind: error.kind,
    message: error.message,
    ...(error.source ? { source: error.source } : {}),
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.upstreamCode ? { upstreamCode: error.upstreamCode } : {}),
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    ...(error.quotaExhausted !== undefined ? { quotaExhausted: error.quotaExhausted } : {}),
  };
}

function mapSearxngFailure(err: { kind: string; status?: number; message: string }): GatewaySearchError {
  const message = /searxng/i.test(err.message) ? err.message : `SearXNG：${err.message}`;
  if (err.kind === "timeout") {
    return { kind: "timeout", message, retryable: true };
  }
  if (err.kind === "invalid_json") {
    return { kind: "invalid", message, retryable: false };
  }
  if (err.kind === "http") {
    return {
      kind: "api",
      message,
      ...(err.status !== undefined ? { status: err.status } : {}),
      retryable: err.status === 429 || (err.status ?? 500) >= 500,
    };
  }
  return { kind: "network", message, retryable: true };
}

/** 执行一次已生成的路由计划。调用方负责全局信号量与请求预算生命周期。 */
export async function executeRoutePlan(
  plan: RoutePlan,
  req: SchedulerRequest,
  deps: SchedulerDeps,
): Promise<ScheduleResult> {
  const { catalog, settings, searxng, providerCtx, logger, budget, state, clean } = deps;
  const requestStart = performance.now();
  const candidateById = new Map<string, PlanCandidate>(plan.candidates.map((candidate) => [candidate.sourceId, candidate]));
  const metricById = new Map<string, SourceExecutionMetric>();
  const metricOrder: SourceExecutionMetric[] = [];

  for (const candidate of plan.candidates) {
    const isExcluded = candidate.skipReason === "excluded" || candidate.skipReason === "not_allowed";
    const metric: SourceExecutionMetric = {
      sourceId: candidate.sourceId,
      role: candidate.role === "explicit" ? "explicit" : candidate.role,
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

  const calledIds = new Set<string>();
  const taskById = new Map<string, Promise<ScheduledSourceOutcome | undefined>>();
  const outcomes: ScheduledSourceOutcome[] = [];

  const markNotTriggered = (sourceId: string, reason: string): void => {
    const metric = metricById.get(sourceId);
    if (!metric || metric.called) return;
    if (metric.status === "skipped") return;
    metric.status = "not_triggered";
    metric.skipReason = metric.skipReason ?? reason;
  };

  const executeSource = (
    sourceId: string,
    role: SourceExecutionMetric["role"],
    batch: number,
  ): Promise<ScheduledSourceOutcome | undefined> => {
    const existing = taskById.get(sourceId);
    if (existing) return existing;
    const task = (async (): Promise<ScheduledSourceOutcome | undefined> => {
      if (calledIds.has(sourceId)) return undefined;
      const candidate = candidateById.get(sourceId);
      const source = catalog.byId.get(sourceId);
      const metric = metricById.get(sourceId);
      if (!candidate || !source || !metric) return undefined;
      if (role !== metric.role) {
        metric.role = role;
      }
      if (candidate.batch) metric.batch = candidate.batch;
      if (metric.skipReason && metric.skipReason !== "rate_limited" && metric.skipReason !== "quota_exhausted") {
        return undefined;
      }

      const skip = state.check(source.account, Date.now());
      if (skip) {
        metric.status = "skipped";
        metric.skipReason = skip.reason;
        if (skip.retryAfterMs !== undefined) {
          metric.error = {
            kind: skip.reason,
            message: skip.message,
            retryAfterMs: skip.retryAfterMs,
            retryable: skip.reason === "rate_limited",
          };
        } else {
          metric.error = { kind: skip.reason, message: skip.message };
        }
        return undefined;
      }
      if (!source.enabled || !source.available || source.skipReason) {
        metric.status = "skipped";
        metric.skipReason = source.skipReason ?? (source.enabled ? "unavailable" : "disabled");
        return undefined;
      }
      if (!source.isSearxng && !source.provider?.runtime) {
        metric.status = "skipped";
        metric.skipReason = "no_runtime";
        return undefined;
      }

      if (budget.canceled) {
        metric.status = "cancelled";
        metric.skipReason = "cancelled";
        return undefined;
      }
      if (budget.exhausted) {
        metric.status = "not_triggered";
        metric.skipReason = "budget_exhausted";
        return undefined;
      }

      let concurrencyLimit = settings.source_max_concurrent ?? 2;
      let semaphoreKey = `source:${sourceId}`;
      const configuredById = settings.source_concurrency?.[sourceId];
      const configuredByAccount = settings.source_concurrency?.[source.account];
      const configuredByName = settings.source_concurrency?.[source.name];
      if (configuredById !== undefined) {
        concurrencyLimit = configuredById;
      } else if (configuredByAccount !== undefined) {
        concurrencyLimit = configuredByAccount;
        // 账户级覆盖由共享该账户的多个入口共同持有，避免各自获得完整并发。
        semaphoreKey = `account:${source.account}`;
      } else if (configuredByName !== undefined) {
        concurrencyLimit = configuredByName;
        semaphoreKey = `name:${source.name}`;
      }
      let sem = deps.sourceSemaphores.get(semaphoreKey);
      if (!sem) {
        sem = new Semaphore(concurrencyLimit);
        deps.sourceSemaphores.set(semaphoreKey, sem);
      }

      const tQueue = performance.now();
      const queueChild = budget.child(budget.remainingMs());
      let release: (() => void) | undefined;
      try {
        if (budget.canceled) throw abortError(false);
        if (budget.exhausted) throw abortError(true);
        release = await sem.acquire(queueChild.signal);
      } catch {
        queueChild.dispose();
        metric.queueMs = performance.now() - tQueue;
        if (budget.canceled) {
          metric.status = "cancelled";
          metric.skipReason = "cancelled";
        } else if (budget.exhausted || queueChild.timedOut()) {
          metric.status = "not_triggered";
          metric.skipReason = "budget_exhausted";
        } else {
          metric.status = "cancelled";
          metric.skipReason = "cancelled";
        }
        return undefined;
      }
      queueChild.dispose();

      try {
        metric.queueMs = performance.now() - tQueue;
        if (budget.canceled) {
          metric.status = "cancelled";
          metric.skipReason = "cancelled";
          return undefined;
        }
        if (budget.exhausted) {
          metric.status = "not_triggered";
          metric.skipReason = "budget_exhausted";
          return undefined;
        }

        const provider = source.provider;
        const runtime = provider?.runtime;
        if (!source.isSearxng && !runtime) {
          metric.status = "skipped";
          metric.skipReason = "no_runtime";
          return undefined;
        }
        const configuredTimeout =
          source.isSearxng || !provider
            ? searxngTimeoutForCategory(settings, searxng, req.categories)
            : provider.timeoutMs?.(providerCtx) ?? settings.request_timeout_ms;
        const callTimeout = Math.max(1, Math.min(configuredTimeout, budget.remainingMs()));
        const callChild = budget.child(callTimeout);
        const categoryCapability = catalog.byId
          .get(sourceId)
          ?.capabilities.find((cap) => cap.category === req.category);
        const expectedHot =
          req.hot ??
          (req.query.trim().length === 0 || categoryCapability?.requiresQuery === false);

        state.beginCall(source.account, source.id, Date.now());
        calledIds.add(sourceId);
        metric.called = true;
        metric.status = "failed";
        const startedPerf = performance.now();
        metric.startedAtMs = startedPerf - requestStart;

        let result: GatewaySearchResult;
        let searxngData: SearxngResponse | undefined;
        try {
          let callPromise: Promise<GatewaySearchResult>;
          if (source.isSearxng) {
            const legacyEngine = source.searxngEngine;
            const providerPromise = searchSearxng(
              searxng.url,
              callTimeout,
              {
                query: req.query,
                language: req.language,
                safeSearch: req.safeSearch,
                categories: legacyEngine ? undefined : req.searxngCategories,
                engines: legacyEngine ?? (plan.searxngEngines?.join(",") || undefined),
              },
              callChild.signal,
            ).then((res): GatewaySearchResult => {
              if (res.ok) {
                searxngData = res.data;
                return { ok: true, results: res.data.results, latencyMs: res.latencyMs };
              }
              return { ok: false, error: mapSearxngFailure(res.error), latencyMs: 0 };
            });
            callPromise = providerPromise;
          } else if (runtime && runtime.kind === "search") {
            callPromise = Promise.resolve().then(() =>
              runtime.search(
                req.query,
                {
                  hot: expectedHot,
                  limit: req.limit,
                  category: req.category,
                  categories: req.categories,
                  language: req.language,
                  safeSearch: req.safeSearch,
                  signal: callChild.signal,
                  timeoutMs: callTimeout,
                },
                providerCtx,
              ),
            ).then((value) => validateResult(value, source));
          } else if (runtime && runtime.kind === "upstream") {
            callPromise = Promise.resolve().then(() =>
              runtime.search(
                req.query,
                {
                  limit: req.limit,
                  minScore: req.minScore,
                  language: req.language,
                  safeSearch: req.safeSearch,
                  category: req.category,
                  signal: callChild.signal,
                  timeoutMs: callTimeout,
                },
                providerCtx,
              ),
            ).then((value) => validateResult(value, source));
          } else {
            callPromise = Promise.resolve({
              ok: false as const,
              error: {
                kind: "invalid" as const,
                message: `源 ${source.displayName} 不支持文本搜索`,
                source: source.id,
              },
              latencyMs: 0,
            });
          }
          result = await raceWithAbort(callPromise, callChild.signal, callChild.timedOut);
        } catch (err) {
          const canceled = budget.canceled && !budget.timedOut;
          const abortedTimeout =
            callChild.timedOut() ||
            budget.timedOut ||
            (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
          if (canceled || abortedTimeout) {
            result = {
              ok: false,
              error: {
                kind: "timeout",
                message: canceled
                  ? `${source.displayName} 请求已取消`
                  : `${source.displayName} 请求超时（>${callTimeout}ms）`,
                source: source.id,
                retryable: !canceled,
              },
              latencyMs: Math.max(0, Math.round(performance.now() - startedPerf)),
            };
          } else {
            result = {
              ok: false,
              error: {
                kind: "network",
                message: err instanceof Error ? err.message : String(err),
                source: source.id,
                retryable: true,
              },
              latencyMs: Math.max(0, Math.round(performance.now() - startedPerf)),
            };
          }
        } finally {
          callChild.dispose();
        }

        const endedPerf = performance.now();
        const callMs = endedPerf - startedPerf;
        const startedAtMs = metric.startedAtMs ?? startedPerf - requestStart;
        const endedAtMs = endedPerf - requestStart;
        metric.endedAtMs = endedAtMs;
        metric.callMs = Math.round(callMs * 100) / 100;

        state.endCall(source.account, source.id, result, Date.now());
        const accountState = state.accountState(source.account);
        metric.billing = billingMetric(undefined, result);
        metric.billing.calls = 1;
        if (accountState.quotaExhausted) metric.billing.quotaExhausted = true;

        let cleaned: CleanResult = { results: [], blockedCount: 0 };
        if (result.ok) {
          const raw = result.results.map((item) => ({
            ...item,
            sources: [...(Array.isArray(item.sources) ? item.sources : []), source.id],
          }));
          metric.rawCount = raw.length;
          try {
            cleaned = clean(source.id, raw);
          } catch (err) {
            logger.warn(`源 ${source.id} 结果清洗失败：${err instanceof Error ? err.message : String(err)}`);
            cleaned = { results: [], blockedCount: 0 };
          }
          metric.cleanedCount = cleaned.results.length;
          metric.status = cleaned.results.length > 0 ? "success" : "empty";
        } else {
          const err = result.error;
          if (!err.source) err.source = source.id;
          metric.rawCount = 0;
          metric.cleanedCount = 0;
          metric.error = errorMetricOf(err);
          if (budget.canceled && !budget.timedOut) {
            metric.status = "cancelled";
          } else if (err.kind === "timeout" || callChild.timedOut() || budget.timedOut) {
            metric.status = "timeout";
          } else {
            metric.status = "failed";
          }
        }

        const outcome: ScheduledSourceOutcome = {
          sourceId: source.id,
          displayName: source.displayName,
          role,
          batch,
          ok: result.ok,
          cleaned,
          rawCount: metric.rawCount ?? 0,
          latencyMs: result.latencyMs,
          ...(result.ok ? {} : { error: result.error }),
          metric,
          ...(searxngData ? { searxngData } : {}),
        };
        outcomes.push(outcome);
        logger.debug(
          `source ${source.id} (${role}${batch ? `#${batch}` : ""}): ${metric.status} raw=${metric.rawCount ?? 0} cleaned=${metric.cleanedCount ?? 0} call=${metric.callMs ?? 0}ms`,
        );
        return outcome;
      } finally {
        release?.();
      }
    })();
    taskById.set(sourceId, task);
    return task;
  };

  // ---- 显式源：严格集合、并发一次执行完 ----
  if (plan.mode === "explicit") {
    await Promise.all(
      plan.candidates
        .filter((candidate) => !candidate.skipReason)
        .map((candidate) => executeSource(candidate.sourceId, "explicit", 1)),
    );
    for (const sourceId of Object.keys(Object.fromEntries(metricById))) {
      const metric = metricById.get(sourceId)!;
      if (!metric.called && metric.status === "not_triggered") {
        metric.skipReason = "not_called";
      }
    }
    const usable = outcomes.some((outcome) => outcome.ok && outcome.cleaned.results.length > 0);
    return {
      plan,
      outcomes,
      sourceMetrics: metricOrder,
      canceled: budget.canceled,
      timedOut: budget.timedOut,
      usable,
    };
  }

  // ---- 策略路由：resident 与首批 rotating 并发 ----
  const residentTasks = plan.resident
    .filter((id) => !candidateById.get(id)?.skipReason)
    .map((id) => executeSource(id, "resident", 0));
  const residentOutcomes: ScheduledSourceOutcome[] = [];
  const rotatingOutcomes: ScheduledSourceOutcome[] = [];
  const fallbackOutcomes: ScheduledSourceOutcome[] = [];

  let rotatingContributed = false;
  for (const batch of plan.rotatingBatches) {
    if (budget.canceled || budget.exhausted) {
      for (const id of batch.sources) markNotTriggered(id, budget.canceled ? "cancelled" : "budget_exhausted");
      continue;
    }
    const batchTasks = batch.sources
      .filter((id) => !candidateById.get(id)?.skipReason)
      .map((id) => executeSource(id, "rotating", batch.index));
    const batchResults = await Promise.all(batchTasks);
    const contributed = batchResults.some(
      (outcome) => outcome?.ok && outcome.cleaned.results.length > 0,
    );
    if (contributed) rotatingContributed = true;
    // 即使本批未贡献也记录已执行结果（用于部分失败/空结果统计）。
    for (const outcome of batchResults) {
      if (outcome) rotatingOutcomes.push(outcome);
    }
    if (rotatingContributed) {
      // 后续轮换批次不再触发（标记原因）。
      const currentIndex = plan.rotatingBatches.findIndex((item) => item.index === batch.index);
      for (const later of plan.rotatingBatches.slice(currentIndex + 1)) {
        for (const id of later.sources) markNotTriggered(id, "previous_batch_contributed");
      }
      break;
    }
  }

  // 等 resident 完成（它们从开始就与首批轮换并发）。
  const residentResults = await Promise.all(residentTasks);
  for (const outcome of residentResults) {
    if (outcome) residentOutcomes.push(outcome);
  }
  // 轮换结果数组可能因为任务未启动但已加入? 统一收集已调用但未在 batchResults 中的（无）。
  for (const outcome of outcomes) {
    if (outcome.role === "rotating" && !rotatingOutcomes.includes(outcome)) rotatingOutcomes.push(outcome);
    if (outcome.role === "resident" && !residentOutcomes.includes(outcome)) residentOutcomes.push(outcome);
  }

  const hasUsableBeforeFallback = [...residentOutcomes, ...rotatingOutcomes].some(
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
        if (candidateById.get(id)?.skipReason) continue;
        if (fallbackContributed) {
          markNotTriggered(id, "fallback_contributed");
          continue;
        }
        const outcome = await executeSource(id, "fallback", 0);
        if (outcome) {
          fallbackOutcomes.push(outcome);
          if (outcome.ok && outcome.cleaned.results.length > 0) fallbackContributed = true;
        }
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

  const usable = outcomes.some((outcome) => outcome.ok && outcome.cleaned.results.length > 0);
  return {
    plan,
    outcomes,
    sourceMetrics: metricOrder,
    canceled: budget.canceled,
    timedOut: budget.timedOut,
    usable,
  };
}

function validateResult(value: unknown, source: SourceDescriptor): GatewaySearchResult {
  const invalid = (reason: string): GatewaySearchResult => ({
    ok: false,
    error: {
      kind: "invalid",
      message: `源 ${source.displayName} 返回了无效结果：${reason}`,
      source: source.id,
      retryable: false,
    },
    latencyMs: 0,
  });
  if (!value || typeof value !== "object" || typeof (value as { ok?: unknown }).ok !== "boolean") {
    return invalid("缺少 ok 布尔值");
  }
  const result = value as GatewaySearchResult;
  if (!result.ok) {
    const error = (result as { error?: unknown }).error;
    if (!error || typeof error !== "object") return invalid("失败结果缺少 error");
    const err = error as { kind?: unknown; message?: unknown };
    if (typeof err.kind !== "string" || typeof err.message !== "string") {
      return invalid("error 缺少 kind/message");
    }
    return {
      ...result,
      error: { ...(error as GatewaySearchError), source: (error as GatewaySearchError).source ?? source.id },
      latencyMs:
        typeof result.latencyMs === "number" && Number.isFinite(result.latencyMs) && result.latencyMs >= 0
          ? result.latencyMs
          : 0,
    };
  }
  if (!Array.isArray(result.results)) return invalid("results 不是数组");
  return {
    ...result,
    latencyMs:
      typeof result.latencyMs === "number" && Number.isFinite(result.latencyMs) && result.latencyMs >= 0
        ? result.latencyMs
        : 0,
  };
}

export type { EngineProvider };
