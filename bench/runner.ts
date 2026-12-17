/**
 * 测试运行器：复用正式配置/启动工厂，执行 5×20、单源、并发矩阵、断点续跑与报告生成。
 *
 * 不调用真实付费 API 的自动化验证通过注入 SearchRuntimeFactory 或测试内 fetch stub 完成；
 * 默认真实运行按本地生效配置（loadSettings）执行，显式覆盖写入清单。
 */

import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Logger } from "../src/logger.js";
import type { SearchMetrics, SearchOutcome, SearchParams } from "../src/search/service.js";
import { applyOverrides, createFormalRuntimeFactory, defaultLogger, loadBenchSettings } from "./runtime.js";
import {
  buildCheckpoint,
  configDigestOf,
  createManifest,
  detectCodeVersion,
  ensureRecordsSeparator,
  readManifest,
  readRecords,
  runDirExistsForNewRun,
  writeCheckpoint,
  writeManifest,
  writeReport,
  writeSummary,
  appendRecord,
} from "./artifacts.js";
import { collectRequestRecord, collectSingleSourceRecord } from "./collect.js";
import { buildStandardDataset, singleQueryDataset, STANDARD_ROUNDS, type BenchmarkDataset, type DatasetQuery } from "./queries.js";
import { computeSummary, type RunSummary } from "./stats.js";
import { renderReport } from "./report.js";
import { collectSecretStrings, redactString } from "./redact.js";
import { generateRunId, roundMs, truncateText, writeJsonAtomic, writeTextAtomic } from "./util.js";
import type {
  BenchOverrides,
  RequestRecord,
  RunManifest,
  SearchRuntimeFactory,
  SearchRuntimeHandle,
  SingleSourceResult,
} from "./types.js";
import type { BenchLoadOptions } from "./runtime.js";

export type RunnerEvent =
  | { type: "start"; runId: string; runDir: string }
  | { type: "record"; record: RequestRecord }
  | { type: "round-complete"; round: number; roundMs: number }
  | { type: "finish"; status: RunManifest["status"]; completed: number; missing: number };

export interface CommonRunOptions {
  outDir: string;
  factory?: SearchRuntimeFactory;
  load?: BenchLoadOptions;
  overrides?: BenchOverrides;
  logger?: Logger;
  signal?: AbortSignal;
  codeVersion?: RunManifest["codeVersion"];
  runId?: string;
  gitCwd?: string;
  onEvent?: (event: RunnerEvent) => void;
}

export interface RunBenchmarkOptions extends CommonRunOptions {
  dataset?: BenchmarkDataset;
  rounds?: number;
  resume?: boolean;
  numResults?: number;
  recallLimit?: number;
}

export interface RunBenchmarkResult {
  runDir: string;
  manifest: RunManifest;
  records: RequestRecord[];
  summary: RunSummary;
  report: string;
  requestsExecuted: number;
  resumed: boolean;
  alreadyCompleted: boolean;
}

interface MetricsToken {
  metrics?: SearchMetrics;
}

class MetricsCollector {
  private pending = new Map<string, MetricsToken[]>();

  expect(query: string): MetricsToken {
    const token: MetricsToken = {};
    const list = this.pending.get(query) ?? [];
    list.push(token);
    this.pending.set(query, list);
    return token;
  }

  sink = (metrics: SearchMetrics): void => {
    try {
      const list = this.pending.get(metrics.query);
      if (!list || list.length === 0) return;
      const token = list.shift()!;
      token.metrics = metrics;
      if (list.length === 0) this.pending.delete(metrics.query);
    } catch {
      /* 观测回调失败不得影响搜索（T-01） */
    }
  };

  release(query: string, token: MetricsToken): void {
    const list = this.pending.get(query);
    if (!list) return;
    const index = list.indexOf(token);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) this.pending.delete(query);
  }
}

function emitEvent(options: CommonRunOptions, event: RunnerEvent): void {
  try {
    options.onEvent?.(event);
  } catch {
    /* 观测回调失败不影响运行结果 */
  }
}

function queryKindOf(query: DatasetQuery): string {
  if (query.categories === "news") return "news-en";
  if (query.language === "zh-CN") return "general-zh";
  if (query.language === "en") return "general-en";
  return "custom";
}

function safeErrorMessage(error: unknown, secretValues: readonly string[]): string {
  return truncateText(redactString(error instanceof Error ? error.message : String(error), secretValues));
}

function finalizeRunManifest(
  manifest: RunManifest,
  status: RunManifest["status"],
  completedIds: Set<string>,
  plannedIds: readonly string[],
  finishedAt: string,
  lastError?: string,
): { manifest: RunManifest; missingIds: string[] } {
  const missingIds = plannedIds.filter((id) => !completedIds.has(id));
  const completedCount = plannedIds.filter((id) => completedIds.has(id)).length;
  return {
    missingIds,
    manifest: {
      ...manifest,
      status,
      updatedAt: finishedAt,
      testTime: { ...manifest.testTime, finishedAt },
      progress: {
        plannedCount: plannedIds.length,
        completedCount,
        missingCount: missingIds.length,
        updatedAt: finishedAt,
      },
      missingRequestIds: missingIds,
      ...(lastError ? { lastError } : {}),
    },
  };
}

export async function runBenchmark(options: RunBenchmarkOptions): Promise<RunBenchmarkResult> {
  const dataset = options.dataset ?? buildStandardDataset(options.rounds ?? STANDARD_ROUNDS);
  const plannedIds = dataset.queries.map((q) => q.requestId);
  const runDir = resolve(options.outDir);
  const resume = Boolean(options.resume);

  let existingManifest: RunManifest | undefined;
  let existingRecords: RequestRecord[] = [];
  if (resume) {
    if (!existsSync(join(runDir, "manifest.json"))) {
      throw new Error(`断点续跑需要既有运行清单：${join(runDir, "manifest.json")}`);
    }
    existingManifest = readManifest(runDir);
    if (existingManifest.dataset.digest !== dataset.digest) {
      throw new Error("断点续跑失败：数据集摘要与既有清单不一致");
    }
    if (existingManifest.dataset.rounds !== dataset.rounds || existingManifest.dataset.totalQueries !== plannedIds.length) {
      throw new Error("断点续跑失败：轮数/样本数与既有清单不一致");
    }
    if (existingManifest.status === "completed") {
      const { records } = readRecords(runDir);
      const summary = computeSummary(existingManifest, records, { missingRequestIds: existingManifest.missingRequestIds ?? [] });
      const report = renderReport(existingManifest, summary);
      writeSummary(runDir, summary);
      writeReport(runDir, report);
      return {
        runDir,
        manifest: existingManifest,
        records,
        summary,
        report,
        requestsExecuted: 0,
        resumed: true,
        alreadyCompleted: true,
      };
    }
    existingRecords = readRecords(runDir).records;
  } else if (runDirExistsForNewRun(runDir)) {
    throw new Error(`输出目录已有运行产物：${runDir}。续跑请使用 --resume，或更换输出目录。`);
  }

  mkdirSync(runDir, { recursive: true });
  const loaded = loadBenchSettings(options.load ?? {});
  const overrideResult = applyOverrides(loaded.settings, options.overrides ?? {}, { runDir });
  const settings = overrideResult.settings;
  const applied = overrideResult.applied;
  const logger = options.logger ?? defaultLogger();
  const ownsLogger = !options.logger;
  const factory = options.factory ?? createFormalRuntimeFactory();
  const collector = new MetricsCollector();
  let handle: SearchRuntimeHandle | undefined;
  const records: RequestRecord[] = [...existingRecords];
  const completedIds = new Set(records.map((record) => record.requestId));
  const secretValues = collectSecretStrings(loaded.secrets);
  let manifest: RunManifest | undefined;
  let fatal: unknown;
  let status: RunManifest["status"] = "running";
  let lastError: string | undefined;
  let requestsExecuted = 0;
  const now = new Date();
  let resumeInfo: RunManifest["resumeInfo"];

  try {
    handle = await factory.create({
      loaded,
      settings,
      secrets: loaded.secrets,
      overrides: applied,
      logger,
      metricsSink: collector.sink,
      runDir,
      signal: options.signal,
    });

    if (existingManifest) {
      const digest = configDigestOf(settings, loaded.secrets);
      if (existingManifest.config.configDigest !== digest) {
        throw new Error("断点续跑失败：有效配置已变化（配置摘要不一致）");
      }
      if (existingManifest.parameters.gatewayConcurrencyLimit !== settings.search.max_concurrent) {
        throw new Error("断点续跑失败：并发上限与既有清单不一致");
      }
      const requestedLimitCheck = options.numResults ?? loaded.settings.search.max_results;
      if (existingManifest.parameters.numResultsRequested !== requestedLimitCheck) {
        throw new Error("断点续跑失败：请求结果上限与既有清单不一致");
      }
      if (existingManifest.parameters.recallLimitRequested !== options.recallLimit) {
        throw new Error("断点续跑失败：单源召回目标与既有清单不一致");
      }
      if (existingManifest.measurementBoundary !== handle.status.boundary) {
        throw new Error("断点续跑失败：测量边界与既有清单不一致");
      }
      if (existingManifest.factoryId !== factory.id) {
        throw new Error("断点续跑失败：运行工厂与既有清单不一致");
      }
      const attempts = (existingManifest.resumeInfo?.attempts ?? 0) + 1;
      resumeInfo = { attempts, previousStatus: existingManifest.status, resumedAt: now.toISOString() };
    }

    const runId = existingManifest?.runId ?? options.runId ?? generateRunId(now);
    const requestedLimit = options.numResults ?? loaded.settings.search.max_results;
    const effectiveLimit = Math.min(requestedLimit, settings.search.max_results_cap);
    const semanticEnabled = Boolean(handle.status.dependencies.embedding?.enabledActual);
    manifest = createManifest({
      runId,
      startedAt: existingManifest?.createdAt ?? now.toISOString(),
      status: "running",
      factoryId: factory.id,
      ...(options.codeVersion ? { codeVersion: options.codeVersion } : {}),
      dataset,
      totalQueries: plannedIds.length,
      boundary: handle.status.boundary,
      parameters: {
        scenario: "standard",
        rounds: dataset.rounds,
        queriesPerRound: dataset.queriesPerRound,
        submitConcurrency: dataset.queriesPerRound,
        gatewayConcurrencyLimit: settings.search.max_concurrent,
        gatewayConcurrencyConfigured: loaded.settings.search.max_concurrent,
        numResultsRequested: requestedLimit,
        recallLimitRequested: options.recallLimit,
      },
      loaded,
      effectiveSettings: settings,
      applied,
      runtime: handle.status,
      plannedRequestIds: plannedIds,
      ...(resumeInfo ? { resumeInfo } : {}),
    });
    if (existingManifest?.createdAt) manifest.createdAt = existingManifest.createdAt;
    const initialMissing = plannedIds.filter((id) => !completedIds.has(id));
    manifest = {
      ...manifest,
      progress: {
        plannedCount: plannedIds.length,
        completedCount: completedIds.size,
        missingCount: initialMissing.length,
        updatedAt: now.toISOString(),
      },
      missingRequestIds: initialMissing,
    };
    const resumeAttempts = resumeInfo?.attempts ?? 0;
    writeManifest(runDir, manifest);
    writeCheckpoint(
      runDir,
      buildCheckpoint({
        runId,
        datasetDigest: dataset.digest,
        status: "running",
        plannedRequestIds: plannedIds,
        completedRequestIds: completedIds,
        resumeAttempts,
      }),
    );
    if (existingManifest) ensureRecordsSeparator(runDir);
    emitEvent(options, { type: "start", runId, runDir });

    const executeQuery = async (query: DatasetQuery): Promise<void> => {
      if (options.signal?.aborted) return;
      const queryText = query.query.trim();
      const params: SearchParams = {
        query: queryText,
        ...(query.language !== undefined ? { language: query.language } : {}),
        ...(query.categories !== undefined ? { categories: query.categories } : {}),
        numResults: requestedLimit,
        recallLimit: options.recallLimit,
      };
      const token = collector.expect(queryText);
      const submittedAt = new Date().toISOString();
      const t0 = performance.now();
      let outcome: SearchOutcome | undefined;
      let thrown: unknown;
      try {
        outcome = await handle!.search(params);
      } catch (error) {
        thrown = error;
      }
      const wallMs = performance.now() - t0;
      const finishedAt = new Date().toISOString();
      collector.release(queryText, token);
      const record = collectRequestRecord({
        runId,
        requestId: query.requestId,
        queryId: query.queryId,
        query: queryText,
        queryKind: queryKindOf(query),
        params,
        submittedAt,
        finishedAt,
        wallMs,
        ...(outcome ? { outcome } : {}),
        ...(thrown !== undefined ? { thrown } : {}),
        ...(token.metrics ? { metrics: token.metrics } : {}),
        round: query.round,
        slot: query.slot,
        submitOrder: (query.round - 1) * dataset.queriesPerRound + query.slot,
        requestedLimit,
        effectiveLimit,
        semanticEnabled,
        secretValues,
      });
      appendRecord(runDir, record);
      records.push(record);
      completedIds.add(record.requestId);
      requestsExecuted += 1;
      writeCheckpoint(
        runDir,
        buildCheckpoint({
          runId,
          datasetDigest: dataset.digest,
          status: "running",
          plannedRequestIds: plannedIds,
          completedRequestIds: completedIds,
          resumeAttempts,
          lastCompletedRequestId: record.requestId,
        }),
      );
      emitEvent(options, { type: "record", record });
    };

    const rounds = [...new Set(dataset.queries.map((q) => q.round))].sort((a, b) => a - b);
    for (const round of rounds) {
      if (options.signal?.aborted) break;
      const queries = dataset.queries.filter((q) => q.round === round);
      const remaining = queries.filter((q) => !completedIds.has(q.requestId));
      if (remaining.length === 0) continue;
      const roundStarted = performance.now();
      // 每轮同时提交全部请求；上一轮全部 settle 后才进入下一轮。
      await Promise.all(remaining.map((query) => executeQuery(query)));
      emitEvent(options, { type: "round-complete", round, roundMs: roundMs(performance.now() - roundStarted) });
    }

    const missingAfter = plannedIds.filter((id) => !completedIds.has(id));
    if (missingAfter.length === 0) status = "completed";
    else if (options.signal?.aborted) status = "interrupted";
    else status = "failed";
  } catch (error) {
    fatal = error;
    status = "failed";
    lastError = safeErrorMessage(error, secretValues);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* 关闭失败不覆盖主流程结果 */
      }
    }
    try {
      if (manifest) {
        const finishedAt = new Date().toISOString();
        const finalized = finalizeRunManifest(manifest, status, completedIds, plannedIds, finishedAt, lastError);
        manifest = finalized.manifest;
        writeManifest(runDir, manifest);
        writeCheckpoint(
          runDir,
          buildCheckpoint({
            runId: manifest.runId,
            datasetDigest: dataset.digest,
            status,
            plannedRequestIds: plannedIds,
            completedRequestIds: completedIds,
            resumeAttempts: resumeInfo?.attempts ?? 0,
            lastCompletedRequestId: records.at(-1)?.requestId,
          }),
        );
        const summary = computeSummary(manifest, records, { missingRequestIds: finalized.missingIds });
        const report = renderReport(manifest, summary);
        writeSummary(runDir, summary);
        writeReport(runDir, report);
        emitEvent(options, {
          type: "finish",
          status,
          completed: records.length,
          missing: finalized.missingIds.length,
        });
      }
    } catch (finalizeError) {
      if (fatal === undefined) fatal = finalizeError;
    }
    if (ownsLogger) logger.close();
  }

  if (fatal !== undefined) throw fatal;
  const finalManifest = manifest!;
  const finalSummary = computeSummary(finalManifest, records, { missingRequestIds: finalManifest.missingRequestIds ?? [] });
  const finalReport = renderReport(finalManifest, finalSummary);
  return {
    runDir,
    manifest: finalManifest,
    records,
    summary: finalSummary,
    report: finalReport,
    requestsExecuted,
    resumed: Boolean(existingManifest),
    alreadyCompleted: false,
  };
}

export interface SingleSourceOptions extends CommonRunOptions {
  sourceId: string;
  query: string;
  language?: string;
  categories?: string;
  numResults?: number;
  recallLimit?: number;
  minScore?: number;
  safeSearch?: string;
}

export interface RunSingleResult {
  runDir: string;
  manifest: RunManifest;
  record: RequestRecord;
  summary: RunSummary;
  report: string;
}

export async function runSingleSource(options: SingleSourceOptions): Promise<RunSingleResult> {
  const runDir = resolve(options.outDir);
  if (runDirExistsForNewRun(runDir)) {
    throw new Error(`输出目录已有运行产物：${runDir}`);
  }
  mkdirSync(runDir, { recursive: true });
  const loaded = loadBenchSettings(options.load ?? {});
  const overrideResult = applyOverrides(loaded.settings, options.overrides ?? {}, { runDir });
  const settings = overrideResult.settings;
  const applied = overrideResult.applied;
  const logger = options.logger ?? defaultLogger();
  const ownsLogger = !options.logger;
  const factory = options.factory ?? createFormalRuntimeFactory();
  const secretValues = collectSecretStrings(loaded.secrets);
  let handle: SearchRuntimeHandle | undefined;
  let fatal: unknown;
  let record: RequestRecord | undefined;
  let manifest: RunManifest | undefined;
  const now = new Date();
  const dataset = singleQueryDataset(options.query);
  const plannedIds = [`single:${options.sourceId}`];
  const requestedLimit = options.numResults ?? loaded.settings.search.max_results;
  const effectiveLimit = Math.min(requestedLimit, settings.search.max_results_cap);
  try {
    handle = await factory.create({
      loaded,
      settings,
      secrets: loaded.secrets,
      overrides: applied,
      logger,
      metricsSink: () => {},
      runDir,
      signal: options.signal,
    });
    if (!handle.single) throw new Error("当前运行工厂不支持单源调用");
    const runId = options.runId ?? generateRunId(now);
    manifest = createManifest({
      runId,
      startedAt: now.toISOString(),
      status: "running",
      factoryId: factory.id,
      ...(options.codeVersion ? { codeVersion: options.codeVersion } : {}),
      dataset,
      totalQueries: 1,
      boundary: "single-source",
      parameters: {
        scenario: "single",
        rounds: 1,
        queriesPerRound: 1,
        submitConcurrency: 1,
        gatewayConcurrencyLimit: settings.search.max_concurrent,
        gatewayConcurrencyConfigured: loaded.settings.search.max_concurrent,
        numResultsRequested: requestedLimit,
        recallLimitRequested: options.recallLimit,
        sourceId: options.sourceId,
      },
      loaded,
      effectiveSettings: settings,
      applied,
      runtime: handle.status,
      plannedRequestIds: plannedIds,
    });
    manifest = {
      ...manifest,
      progress: { plannedCount: 1, completedCount: 0, missingCount: 1, updatedAt: now.toISOString() },
      missingRequestIds: plannedIds,
    };
    writeManifest(runDir, manifest);
    writeCheckpoint(
      runDir,
      buildCheckpoint({
        runId,
        datasetDigest: dataset.digest,
        status: "running",
        plannedRequestIds: plannedIds,
        completedRequestIds: [],
        resumeAttempts: 0,
      }),
    );
    emitEvent(options, { type: "start", runId, runDir });
    const submittedAt = new Date().toISOString();
    const t0 = performance.now();
    let result: SingleSourceResult | undefined;
    let thrown: unknown;
    try {
      result = await handle.single({
        sourceId: options.sourceId,
        query: options.query,
        ...(options.language !== undefined ? { language: options.language } : {}),
        ...(options.categories !== undefined ? { categories: options.categories } : {}),
        numResults: requestedLimit,
        recallLimit: options.recallLimit,
        ...(options.minScore !== undefined ? { minScore: options.minScore } : {}),
        ...(options.safeSearch !== undefined ? { safeSearch: options.safeSearch } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      thrown = error;
    }
    const wallMs = performance.now() - t0;
    const finishedAt = new Date().toISOString();
    record = collectSingleSourceRecord({
      runId,
      query: options.query,
      sourceId: options.sourceId,
      submittedAt,
      finishedAt,
      wallMs,
      ...(result ? { result } : {}),
      ...(thrown !== undefined ? { thrown } : {}),
      requestedLimit,
      effectiveLimit,
      ...(options.language !== undefined ? { language: options.language } : {}),
      ...(options.categories !== undefined ? { categories: options.categories } : {}),
      secretValues,
    });
    appendRecord(runDir, record);
    emitEvent(options, { type: "record", record });
  } catch (error) {
    fatal = error;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* ignore */
      }
    }
    if (manifest) {
      const finishedAt = new Date().toISOString();
      const completed = new Set(record ? [record.requestId] : []);
      const finalized = finalizeRunManifest(
        manifest,
        record ? "completed" : "failed",
        completed,
        plannedIds,
        finishedAt,
        fatal ? safeErrorMessage(fatal, secretValues) : undefined,
      );
      manifest = finalized.manifest;
      writeManifest(runDir, manifest);
      writeCheckpoint(
        runDir,
        buildCheckpoint({
          runId: manifest.runId,
          datasetDigest: dataset.digest,
          status: manifest.status,
          plannedRequestIds: plannedIds,
          completedRequestIds: completed,
          resumeAttempts: 0,
          ...(record ? { lastCompletedRequestId: record.requestId } : {}),
        }),
      );
      const summary = computeSummary(manifest, record ? [record] : [], { missingRequestIds: finalized.missingIds });
      const report = renderReport(manifest, summary);
      writeSummary(runDir, summary);
      writeReport(runDir, report);
      if (ownsLogger) logger.close();
      if (fatal === undefined && record) {
        return { runDir, manifest, record, summary, report };
      }
    }
    if (ownsLogger) logger.close();
  }
  throw fatal ?? new Error("单源调用未产生记录");
}

export interface ConcurrencyMatrixOptions extends Omit<RunBenchmarkOptions, "outDir" | "resume" | "factory"> {
  outDir: string;
  limits?: number[];
  factory?: SearchRuntimeFactory | ((limit: number) => SearchRuntimeFactory);
}

export interface MatrixRunEntry {
  limit: number;
  runDir: string;
  status: RunManifest["status"] | "failed";
  completed: number;
  missing: number;
  successRate: number | null;
  realtimeUpstreamResultRate: number | null;
  finalNonEmptyRate: number | null;
  avgWallMs: number | null;
  p95WallMs: number | null;
  avgQueueMs: number | null;
  requestsPerSecond: number | null;
  error?: string;
}

export interface MatrixSummary {
  schemaVersion: 1;
  createdAt: string;
  outDir: string;
  dataset: RunManifest["dataset"];
  limits: number[];
  submitConcurrency: number;
  runs: MatrixRunEntry[];
  notes: string[];
}

function renderMatrixReport(summary: MatrixSummary): string {
  const lines: string[] = [];
  lines.push("# 并发矩阵对照报告");
  lines.push("");
  lines.push(`- 数据集：\`${summary.dataset.version}\` / \`${summary.dataset.digest}\` (${summary.dataset.totalQueries} 条)`);
  lines.push(`- 提交并发量：${summary.submitConcurrency}　·　网关并发槽对照：${summary.limits.join(", ")}`);
  lines.push("- 除网关并发上限外，请求集、轮换顺序与其他配置保持一致；具体覆盖见各子目录 manifest.json。");
  lines.push("");
  lines.push("| 并发槽 | 状态 | 已完成 | 缺失 | 成功率 | 实时上游有结果率 | 最终非空率 | 平均墙钟(ms) | P95墙钟(ms) | 平均排队(ms) | 吞吐(req/s) | 说明 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const pct = (v: number | null) => (v === null ? "N/A" : `${(v * 100).toFixed(1)}%`);
  const num = (v: number | null) => (v === null ? "N/A" : v.toFixed(2));
  for (const run of summary.runs) {
    lines.push(
      `| ${run.limit} | ${run.status} | ${run.completed} | ${run.missing} | ${pct(run.successRate)} | ` +
        `${pct(run.realtimeUpstreamResultRate)} | ${pct(run.finalNonEmptyRate)} | ${num(run.avgWallMs)} | ` +
        `${num(run.p95WallMs)} | ${num(run.avgQueueMs)} | ${num(run.requestsPerSecond)} | ${run.error ?? ""} |`,
    );
  }
  lines.push("");
  for (const note of summary.notes) lines.push(`- ${note}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

export async function runConcurrencyMatrix(options: ConcurrencyMatrixOptions): Promise<{
  outDir: string;
  summary: MatrixSummary;
  summaryPath: string;
  reportPath: string;
  runs: Array<{ limit: number; runDir: string; result?: RunBenchmarkResult; error?: string }>;
}> {
  const limits = options.limits ?? [2, 3, 5];
  for (const limit of limits) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16) {
      throw new Error(`并发槽必须为 1..16 的整数，收到 ${String(limit)}`);
    }
  }
  if (new Set(limits).size !== limits.length) throw new Error("并发矩阵存在重复的并发槽");
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const dataset = options.dataset ?? buildStandardDataset(options.rounds ?? STANDARD_ROUNDS);
  const runs: Array<{ limit: number; runDir: string; result?: RunBenchmarkResult; error?: string }> = [];
  const entries: MatrixRunEntry[] = [];
  let interrupted = false;
  for (const limit of limits) {
    if (options.signal?.aborted) {
      interrupted = true;
      break;
    }
    const runDir = join(outDir, `concurrency-${limit}`);
    const factory =
      typeof options.factory === "function"
        ? options.factory(limit)
        : (options.factory ?? createFormalRuntimeFactory());
    try {
      const result = await runBenchmark({
        ...options,
        outDir: runDir,
        dataset,
        factory,
        resume: false,
        overrides: { ...(options.overrides ?? {}), concurrency: limit },
      });
      runs.push({ limit, runDir, result });
      entries.push({
        limit,
        runDir,
        status: result.manifest.status,
        completed: result.summary.sampleCounts.completed,
        missing: result.summary.sampleCounts.missing,
        successRate: result.summary.overall.successRate.rate,
        realtimeUpstreamResultRate: result.summary.overall.realtimeUpstreamResultRate.rate,
        finalNonEmptyRate: result.summary.overall.finalNonEmptyRate.rate,
        avgWallMs: result.summary.overall.latency.wallMs.avg,
        p95WallMs: result.summary.overall.latency.wallMs.p95,
        avgQueueMs: result.summary.overall.latency.queueMs.avg,
        requestsPerSecond: result.summary.overall.throughput.requestsPerSecond,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      runs.push({ limit, runDir, error: message });
      entries.push({
        limit,
        runDir,
        status: "failed",
        completed: 0,
        missing: dataset.queries.length,
        successRate: null,
        realtimeUpstreamResultRate: null,
        finalNonEmptyRate: null,
        avgWallMs: null,
        p95WallMs: null,
        avgQueueMs: null,
        requestsPerSecond: null,
        error: message,
      });
    }
  }
  const first = runs.find((r) => r.result);
  const datasetMeta: RunManifest["dataset"] = first?.result?.manifest.dataset ?? {
    version: dataset.version,
    digest: dataset.digest,
    rounds: dataset.rounds,
    queriesPerRound: dataset.queriesPerRound,
    totalQueries: dataset.queries.length,
  };
  const summary: MatrixSummary = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    outDir,
    dataset: datasetMeta,
    limits,
    submitConcurrency: dataset.queriesPerRound,
    runs: entries,
    notes: [
      "矩阵对照需分别记录提交并发量（每轮请求数）与网关实际并发上限。",
      "比较不同并发槽时须核对各子目录清单的配置覆盖项、缓存与源可用性差异（可用 bench/cli.ts compare）。",
      ...(interrupted ? ["运行被取消：部分并发槽未执行，缺失子运行见 limits - runs。"] : []),
    ],
  };
  const summaryPath = join(outDir, "matrix-summary.json");
  const reportPath = join(outDir, "matrix-report.md");
  writeJsonAtomic(summaryPath, summary);
  writeTextAtomic(reportPath, renderMatrixReport(summary));
  return { outDir, summary, summaryPath, reportPath, runs };
}
