/**
 * 单源执行器：正式调度器与 Bench 单源共用同一条执行路径。
 *
 * 只负责单个源的执行边界：状态/限流与计费、源级并发槽、统一预算与取消、超时、
 * SearXNG 范围注入、结果校验与清洗。调度顺序、批次与兜底由 scheduler 决定。
 */

import type {
  EngineRuntime,
  GatewaySearchResult,
  SearchDisplay,
} from "../engines/provider.js";
import type { SourceDescriptor } from "../engines/source-catalog.js";
import type { SearchSettings, SearxngSettings } from "../settings/index.js";
import type { CleanResult } from "./clean.js";
import { abortError, raceWithAbort } from "../utils/timeout.js";
import { billingMetric } from "./source-state.js";
import { resolveSourceRecall } from "./recall.js";
import { restrictSearxngRequest } from "../engines/searxng-policy.js";
import { createSearxngRuntime } from "../engines/providers/searxng.js";
import { validateResult } from "./candidate.js";
import type { SourceExecutionMetric } from "./metrics.js";
import { Semaphore } from "../utils/semaphore.js";
import type { SchedulerDeps, SchedulerRequest, ScheduledSourceOutcome } from "./scheduler.js";

export function searxngTimeoutForCategory(
  settings: SearchSettings,
  searxng: SearxngSettings,
  categories: string[],
): number {
  for (const category of categories) {
    const configured = settings.category_timeout_ms?.[category];
    if (configured !== undefined) return configured;
  }
  return searxng.timeout_ms;
}

/** 响应级展示元数据：逐条 items 已由 page.results + display.items 表达，不重复回传。 */
function responseDisplayOf(display: SearchDisplay | undefined): SearchDisplay | undefined {
  if (!display) return undefined;
  const { items: _items, ...metadata } = display;
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

/**
 * 执行单个源一次，并把过程观测写回 metric。
 * 未实际调用（跳过/预算耗尽/取消）时返回 undefined；调用过则返回结果/失败 outcome。
 */
export async function executeSingleSource(
  source: SourceDescriptor,
  req: SchedulerRequest,
  deps: SchedulerDeps,
  metric: SourceExecutionMetric,
  requestStart: number,
): Promise<ScheduledSourceOutcome | undefined> {
  const { settings, searxng, providerCtx, logger, budget, state, clean } = deps;

  const effectiveRole: SourceExecutionMetric["role"] = source.isSearxng ? "searxng" : metric.role;
  if (effectiveRole !== metric.role) metric.role = effectiveRole;
  const batch = metric.batch ?? 0;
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
  const provider = source.provider;
  const providerRuntime = provider?.runtime;
  if (!source.isSearxng && !providerRuntime) {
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
  let semaphoreKey = `source:${source.id}`;
  const configuredById = settings.source_concurrency?.[source.id];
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

    let configuredTimeout: number;
    try {
      configuredTimeout = source.isSearxng || !provider
        ? searxngTimeoutForCategory(settings, searxng, req.categories)
        : provider.timeoutMs?.(providerCtx) ?? settings.request_timeout_ms;
      if (!Number.isFinite(configuredTimeout) || configuredTimeout <= 0) throw new Error("超时配置无效");
    } catch {
      metric.status = "skipped";
      metric.skipReason = "unavailable";
      metric.error = { kind: "invalid", source: source.id, message: `源 ${source.id} 的超时配置无效` };
      return undefined;
    }
    const callTimeout = Math.max(1, Math.min(configuredTimeout, budget.remainingMs()));
    const callChild = budget.child(callTimeout);
    const categoryCapability = source.capabilities.find((cap) => cap.category === req.categories[0]);
    // SearXNG 普通/具名/未知类别统一按 page 处理：没有匹配能力的未知类别也不补默认召回量。
    const recallCapability =
      categoryCapability?.recall ?? (source.isSearxng ? { mode: "page" as const } : undefined);
    const resolvedRecallLimit = resolveSourceRecall(
      recallCapability,
      req.recallLimit,
      settings.recall_limit,
    );
    if (resolvedRecallLimit !== undefined) metric.recallLimit = resolvedRecallLimit;
    const sourceOptions = {
      ...(resolvedRecallLimit !== undefined ? { recallLimit: resolvedRecallLimit } : {}),
      categories: [...req.categories],
      signal: callChild.signal,
    };

    let scope: ReturnType<typeof restrictSearxngRequest>;
    let searxngQuery = req.query;
    if (source.isSearxng) {
      // 先确认存在可用的免费引擎范围，再触发本地图公网发布。
      try {
        const config = await raceWithAbort(deps.prepareSearxng(), callChild.signal);
        scope = restrictSearxngRequest(
          config,
          source.searxngEngine ?? req.searxngEngines?.join(","),
          source.searxngEngine ? undefined : req.searxngCategories,
        );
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
      if (req.queryForSearxng) {
        try {
          const resolved = await raceWithAbort(req.queryForSearxng(), callChild.signal, callChild.timedOut);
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
    }

    if (callChild.signal.aborted || budget.exhausted) {
      callChild.dispose();
      metric.status = budget.canceled ? "cancelled" : "timeout";
      metric.skipReason = budget.canceled ? "cancelled" : "budget_exhausted";
      return undefined;
    }
    state.beginCall(source.account, source.id, Date.now());
    metric.called = true;
    metric.status = "failed";
    const startedPerf = performance.now();
    metric.startedAtMs = startedPerf - requestStart;

    let result: GatewaySearchResult;
    let engineLabels: string[][] | undefined;
    try {
      let runtime: EngineRuntime | undefined;
      if (source.isSearxng) {
        // SearXNG 也走统一 EngineRuntime 协议；范围限制后的 engines/categories 一并注入。
        runtime = createSearxngRuntime({
          url: searxng.url,
          timeoutMs: callTimeout,
          ...(req.language !== undefined ? { language: req.language } : {}),
          ...(req.safeSearch !== undefined ? { safeSearch: req.safeSearch } : {}),
          ...(scope?.engines !== undefined ? { engines: scope.engines } : {}),
          ...(scope?.categories !== undefined ? { categories: scope.categories } : {}),
          onEngines: (labels) => {
            engineLabels = labels;
          },
        });
      } else {
        runtime = providerRuntime;
      }
      if (!runtime) throw new Error(`源 ${source.id} 缺少执行实现`);
      const callQuery = source.isSearxng ? searxngQuery : req.query;
      const callPromise = Promise.resolve(runtime.search(callQuery, sourceOptions, providerCtx));
      result = validateResult(
        await raceWithAbort(callPromise, callChild.signal, callChild.timedOut),
        source,
        deps.objectPlugins,
      );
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
    const endedAtMs = endedPerf - requestStart;
    metric.endedAtMs = endedAtMs;
    metric.callMs = Math.round(callMs * 100) / 100;

    state.endCall(source.account, source.id, result, Date.now());
    const accountState = state.accountState(source.account);
    metric.billing = billingMetric(result);
    if (accountState.quotaExhausted) metric.billing.quotaExhausted = true;

    let cleaned: CleanResult = { results: [], blockedCount: 0 };
    let display: SearchDisplay | undefined;
    if (result.ok) {
      metric.rawCount = result.results.length;
      display = responseDisplayOf(result.display);
      try {
        cleaned = clean(source.id, result, engineLabels);
      } catch (err) {
        logger.warn(`源 ${source.id} 结果清洗失败：${err instanceof Error ? err.message : String(err)}`);
        cleaned = { results: [], blockedCount: 0 };
      }
      metric.cleanedCount = cleaned.results.length;
      metric.status = cleaned.results.length > 0 ? "success" : "empty";
    } else {
      const err = result.error;
      metric.rawCount = 0;
      metric.cleanedCount = 0;
      metric.error = err;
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
      role: metric.role,
      batch,
      ok: result.ok,
      cleaned,
      rawCount: metric.rawCount ?? 0,
      latencyMs: result.latencyMs,
      ...(result.ok ? {} : { error: result.error }),
      metric,
      ...(display ? { display } : {}),
    };
    logger.debug(
      `source ${source.id} (${metric.role}${batch ? `#${batch}` : ""}): ${metric.status} raw=${metric.rawCount ?? 0} cleaned=${metric.cleanedCount ?? 0} call=${metric.callMs ?? 0}ms`,
    );
    return outcome;
  } finally {
    release?.();
  }
}
