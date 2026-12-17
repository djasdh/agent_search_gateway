/**
 * 新调度器执行语义（S-01..S-07）：
 * - 常驻源与首批轮换并发，常驻源结果全程复用；
 * - 轮换按批次顺序执行，以清洗后非空作为贡献判定（D-04）；
 * - 仅当前置源均无可用结果时才启动兜底，且不提前发送；
 * - 同一请求内每源最多执行一次；
 * - 所有阶段共享统一时间预算，取消/超时释放源级并发槽；
 * - 源级观测与错误集中在组件边界完成。
 */

import type {
  EngineProvider,
  EngineProviderContext,
  GatewaySearchError,
  GatewaySearchResult,
  SourceSearchOptions,
} from "../engines/provider.js";
import type { SourceCatalog, SourceDescriptor } from "../engines/source-catalog.js";
import type { Logger } from "../logger.js";
import type { SearchSettings, SearxngSettings } from "../settings/index.js";
import type { CleanResult } from "./clean.js";
import { RequestBudget } from "./budget.js";
import { billingMetric, SourceRuntimeState } from "./source-state.js";
import { searchSearxng } from "./searxng.js";
import { resolveSourceRecall } from "./recall.js";
import { restrictSearxngRequest, type SearxngScope } from "../engines/searxng-policy.js";
import type { SearxngResponse } from "./searxng.js";
import type { RoutePlan, PlanCandidate } from "./routing.js";
import type { SourceExecutionMetric } from "./metrics.js";
import type { ImageInput, SourceCall, SourceRemaining } from "./sources.js";
import { Semaphore } from "../utils/semaphore.js";

export interface SchedulerRequest {
  query: string;
  category: string;
  categories: string[];
  language?: string;
  safeSearch?: string;
  /** 请求的显式单源召回数量；未提供时由源能力与网关默认值解析。 */
  recallLimit?: number;
  minScore?: number;
  hot?: boolean;
  /** 转发给 SearXNG 的原始类别串（保留大小写/顺序）。 */
  searxngCategories?: string;
  /** 反向图搜：本地发布后的公网 URL 或普通请求 query 覆盖（仅 SearXNG 使用）；可为异步发布结果。 */
  queryForSearxng?: string | Promise<string | undefined>;
  /** 本地图片未取得公网 URL 时跳过 SearXNG（tineye 不参与）。 */
  disableSearxng?: boolean;
  /** 反向图搜附加源的统一图片输入。 */
  imageInput?: ImageInput;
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
  /** 反向图搜源的原始返回（保留配额/剩余额度与原始错误分类用于提示）。 */
  sourceCall?: SourceCall;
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
  /** 仅在 SearXNG 实际被调度前调用（用于配置探测/校验；纯原生请求不触发）。 */
  prepareSearxng?: () => Promise<SearxngScope | undefined>;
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
  if (err.kind === "invalid_json" || err.kind === "invalid") {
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
  const { catalog, settings, searxng, providerCtx, logger, budget, state, clean } = deps;
  const requestStart = performance.now();
  const candidateById = new Map<string, PlanCandidate>(plan.candidates.map((candidate) => [candidate.sourceId, candidate]));
  const metricById = new Map<string, SourceExecutionMetric>();
  const metricOrder: SourceExecutionMetric[] = [];

  for (const candidate of plan.candidates) {
    const isExcluded = candidate.skipReason === "excluded" || candidate.skipReason === "not_allowed";
    const metric: SourceExecutionMetric = {
      sourceId: candidate.sourceId,
      role: candidate.isSearxng
        ? "searxng"
        : candidate.role === "explicit"
          ? "explicit"
          : candidate.role,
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
      const effectiveRole: SourceExecutionMetric["role"] = source.isSearxng ? "searxng" : role;
      if (effectiveRole !== metric.role) {
        metric.role = effectiveRole;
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
      if (source.isSearxng && req.disableSearxng) {
        metric.status = "skipped";
        metric.skipReason = "image_not_published";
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
        const categoryCapability = source.capabilities.find((cap) => cap.category === req.category);
        // SearXNG 普通/具名/未知类别统一按 page 处理：没有匹配能力的未知类别也不补默认召回量。
        const recallCapability =
          categoryCapability?.recall ?? (source.isSearxng ? { mode: "page" as const } : undefined);
        const resolvedRecallLimit = resolveSourceRecall(
          recallCapability,
          req.recallLimit,
          settings.recall_limit,
        );
        if (resolvedRecallLimit !== undefined) metric.recallLimit = resolvedRecallLimit;
        const sourceOptions: SourceSearchOptions = {
          ...(resolvedRecallLimit !== undefined ? { recallLimit: resolvedRecallLimit } : {}),
          category: req.category,
          categories: req.categories,
          language: req.language,
          safeSearch: req.safeSearch,
          minScore: req.minScore,
          signal: callChild.signal,
        };
        const expectedHot =
          req.hot ??
          (req.query.trim().length === 0 || categoryCapability?.requiresQuery === false);

        let scope: ReturnType<typeof restrictSearxngRequest>;
        let searxngQuery = req.query;
        if (source.isSearxng) {
          if (typeof req.queryForSearxng === "string") {
            searxngQuery = req.queryForSearxng;
          } else if (req.queryForSearxng) {
            try {
              const resolved = await raceWithAbort(req.queryForSearxng, callChild.signal, callChild.timedOut);
              if (resolved === undefined) {
                callChild.dispose();
                metric.status = "skipped";
                metric.skipReason = "image_not_published";
                return undefined;
              }
              searxngQuery = resolved;
            } catch {
              callChild.dispose();
              metric.status = budget.canceled ? "cancelled" : "timeout";
              metric.skipReason = budget.canceled ? "cancelled" : "timeout";
              return undefined;
            }
          }
          try {
            const config = deps.prepareSearxng && await raceWithAbort(deps.prepareSearxng(), callChild.signal);
            scope = restrictSearxngRequest(config, source.searxngEngine ?? plan.searxngEngines?.join(","),
              source.searxngEngine ? undefined : req.searxngCategories);
          } catch {
            callChild.dispose();
            metric.status = budget.canceled ? "cancelled" : "timeout";
            metric.skipReason = budget.canceled ? "cancelled" : "config_timeout";
            return undefined;
          }
          if (!scope) {
            callChild.dispose();
            metric.status = "skipped";
            metric.skipReason = "no_free_engine";
            return undefined;
          }
        }
        state.beginCall(source.account, source.id, Date.now());
        calledIds.add(sourceId);
        metric.called = true;
        metric.status = "failed";
        const startedPerf = performance.now();
        metric.startedAtMs = startedPerf - requestStart;

        let result: GatewaySearchResult;
        let searxngData: SearxngResponse | undefined;
        let sourceCallResult: SourceCall | undefined;
        try {
          let callPromise: Promise<GatewaySearchResult>;
          if (source.isSearxng) {
            callPromise = (async (): Promise<GatewaySearchResult> => {
              const res = await searchSearxng(
                searxng.url,
                callTimeout,
                {
                  query: searxngQuery,
                  language: sourceOptions.language,
                  safeSearch: sourceOptions.safeSearch,
                  recallLimit: sourceOptions.recallLimit,
                  ...scope,
                },
                sourceOptions.signal,
              );
              if (res.ok) {
                searxngData = res.data;
                return { ok: true, results: res.data.results, latencyMs: res.latencyMs };
              }
              return { ok: false, error: mapSearxngFailure(res.error), latencyMs: 0 };
            })();
          } else if (runtime && runtime.kind === "reverse_image") {
            const imageInput = req.imageInput;
            if (!imageInput) {
              callPromise = Promise.resolve({
                ok: false as const,
                error: {
                  kind: "invalid" as const,
                  message: `源 ${source.displayName} 缺少反向图搜输入`,
                  source: source.id,
                  retryable: false,
                },
                latencyMs: 0,
              });
            } else {
              callPromise = Promise.resolve()
                .then(() => runtime.search(imageInput, providerCtx, sourceOptions))
                .then((value) => {
                  const validated = validateSourceCall(value, source);
                  sourceCallResult = validated.call;
                  return validated.result;
                });
            }
          } else if (runtime && runtime.kind === "search") {
            callPromise = Promise.resolve().then(() =>
              runtime.search(
                req.query,
                {
                  ...sourceOptions,
                  hot: expectedHot,
                  limit: resolvedRecallLimit ?? settings.recall_limit,
                  ...(source.pluginId ? {} : { timeoutMs: callTimeout }),
                },
                providerCtx,
              ),
            ).then((value) => validateResult(value, source));
          } else if (runtime && runtime.kind === "upstream") {
            callPromise = Promise.resolve().then(() =>
              runtime.search(
                req.query,
                {
                  ...sourceOptions,
                  limit: resolvedRecallLimit ?? settings.recall_limit,
                  ...(source.pluginId ? {} : { timeoutMs: callTimeout }),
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
          role: effectiveRole,
          batch,
          ok: result.ok,
          cleaned,
          rawCount: metric.rawCount ?? 0,
          latencyMs: result.latencyMs,
          ...(result.ok ? {} : { error: result.error }),
          metric,
          ...(searxngData ? { searxngData } : {}),
          ...(sourceCallResult ? { sourceCall: sourceCallResult } : {}),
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
  if (plan.candidates.some((candidate) => candidate.role === "explicit")) {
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

function sourceErrorKindToGateway(kind: string): GatewaySearchError["kind"] {
  switch (kind) {
    case "timeout":
      return "timeout";
    case "network":
      return "network";
    case "http":
    case "api":
      return "api";
    case "invalid_json":
      return "invalid";
    default:
      return "invalid";
  }
}

function validateSourceCall(
  value: unknown,
  source: SourceDescriptor,
): { result: GatewaySearchResult; call?: SourceCall } {
  const invalid = (reason: string): { result: GatewaySearchResult } => ({
    result: {
      ok: false,
      error: {
        kind: "invalid",
        message: `源 ${source.displayName} 返回了无效结果：${reason}`,
        source: source.id,
        retryable: false,
      },
      latencyMs: 0,
    },
  });
  if (!value || typeof value !== "object" || typeof (value as { ok?: unknown }).ok !== "boolean") {
    return invalid("缺少 ok 布尔值");
  }
  const raw = value as {
    ok: boolean;
    results?: unknown;
    latencyMs?: unknown;
    quota?: unknown;
    quotaUsed?: unknown;
    remaining?: unknown;
    error?: unknown;
  };
  if (!raw.ok) {
    const error = raw.error;
    if (!error || typeof error !== "object") return invalid("失败结果缺少 error");
    const err = error as { kind?: unknown; message?: unknown; status?: unknown };
    if (typeof err.kind !== "string" || typeof err.message !== "string") {
      return invalid("error 缺少 kind/message");
    }
    const allowed = ["timeout", "http", "network", "invalid_json", "api"] as const;
    if (!(allowed as readonly string[]).includes(err.kind)) return invalid(`未知错误类型 ${err.kind}`);
    const sourceError: SourceCallFailError = {
      kind: err.kind as SourceCallFailError["kind"],
      message: err.message,
      ...(typeof err.status === "number" && Number.isFinite(err.status) ? { status: err.status } : {}),
    };
    const call: SourceCall = { ok: false, error: sourceError };
    return {
      call,
      result: {
        ok: false,
        error: {
          kind: sourceErrorKindToGateway(sourceError.kind),
          message: sourceError.message,
          source: source.id,
          ...(sourceError.status !== undefined ? { status: sourceError.status } : {}),
          retryable: sourceError.kind === "timeout" || sourceError.kind === "network",
        },
        latencyMs: 0,
      },
    };
  }
  if (!Array.isArray(raw.results)) return invalid("results 不是数组");
  const latencyMs =
    typeof raw.latencyMs === "number" && Number.isFinite(raw.latencyMs) && raw.latencyMs >= 0
      ? raw.latencyMs
      : 0;
  const call: SourceCall = {
    ok: true,
    results: raw.results as NonNullable<Extract<SourceCall, { ok: true }>["results"]>,
    latencyMs,
    ...(typeof raw.quota === "number" ? { quota: raw.quota } : {}),
    ...(typeof raw.quotaUsed === "number" ? { quotaUsed: raw.quotaUsed } : {}),
    ...(raw.remaining && typeof raw.remaining === "object"
      ? { remaining: raw.remaining as SourceRemaining }
      : {}),
  };
  return {
    call,
    result: { ok: true, results: call.results, latencyMs: call.latencyMs },
  };
}

interface SourceCallFailError {
  kind: "timeout" | "http" | "network" | "invalid_json" | "api";
  status?: number;
  message: string;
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
