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
import { collectRequestRecord, collectSingleSourceRecord, type CollectRequestInput } from "./collect.js";
import { buildStandardDataset, singleQueryDataset, STANDARD_ROUNDS, type BenchmarkDataset, type DatasetQuery } from "./queries.js";
import { computeSummary, type RunSummary } from "./stats.js";
import { renderReport } from "./report.js";
import { collectSecretStrings, redactString } from "./redact.js";
import { generateRunId, roundMs, truncateText, writeJsonAtomic, writeTextAtomic } from "./util.js";
import type {
  AppliedOverride,
  BenchOverrides,
  LoadedSettings,
  RequestRecord,
  RunManifest,
  SearchRuntimeFactory,
  SearchRuntimeHandle,
  Settings,
  SingleSourceRequest,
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

function writeRunCheckpoint(runDir: string, checkpoint: Parameters<typeof buildCheckpoint>[0]): void {
  writeCheckpoint(runDir, buildCheckpoint(checkpoint));
}

async function closeHandleSafely(handle: SearchRuntimeHandle | undefined): Promise<void> {
  if (!handle) return;
  try {
    await handle.close();
  } catch {
    /* 关闭失败不覆盖主流程结果 */
  }
}

interface LoadedRunSetup {
  loaded: LoadedSettings;
  settings: Settings;
  applied: AppliedOverride;
  logger: Logger;
  ownsLogger: boolean;
  factory: SearchRuntimeFactory;
  requestedLimit: number;
  effectiveLimit: number;
  secretValues: readonly string[];
}

function prepareLoadedRun(options: CommonRunOptions & { numResults?: number }): LoadedRunSetup {
  const loaded = loadBenchSettings(options.load ?? {});
  const overrideResult = applyOverrides(loaded.settings, options.overrides ?? {});
  const settings = overrideResult.settings;
  const requestedLimit = options.numResults ?? loaded.settings.search.max_results;
  const logger = options.logger ?? defaultLogger();
  const factory = options.factory ?? createFormalRuntimeFactory();
  const secretValues = collectSecretStrings(loaded.secrets);
  return {
    loaded,
    settings,
    applied: overrideResult.applied,
    logger,
    ownsLogger: !options.logger,
    factory,
    requestedLimit,
    effectiveLimit: Math.min(requestedLimit, settings.search.max_results_cap),
    secretValues,
  };
}

interface ResumePreparation {
  existingManifest?: RunManifest;
  existingRecords: RequestRecord[];
  completedResult?: RunBenchmarkResult;
}

function summaryForManifest(manifest: RunManifest, records: RequestRecord[]): RunSummary {
  return computeSummary(manifest, records, { missingRequestIds: manifest.missingRequestIds ?? [] });
}

function createCompletedResumeResult(runDir: string, manifest: RunManifest): RunBenchmarkResult {
  const { records } = readRecords(runDir);
  const summary = summaryForManifest(manifest, records);
  const report = renderReport(manifest, summary);
  writeSummary(runDir, summary);
  writeReport(runDir, report);
  return {
    runDir,
    manifest,
    records,
    summary,
    report,
    requestsExecuted: 0,
    resumed: true,
    alreadyCompleted: true,
  };
}

function validateResumeManifest(
  manifest: RunManifest,
  dataset: BenchmarkDataset,
  plannedIds: readonly string[],
  recallLimit: number | undefined,
): void {
  if (manifest.parameters.recallLimitRequested !== recallLimit) {
    throw new Error("断点续跑失败：单源召回目标与既有清单不一致");
  }
  if (manifest.dataset.digest !== dataset.digest) {
    throw new Error("断点续跑失败：数据集摘要与既有清单不一致");
  }
  if (manifest.dataset.rounds !== dataset.rounds || manifest.dataset.totalQueries !== plannedIds.length) {
    throw new Error("断点续跑失败：轮数/样本数与既有清单不一致");
  }
}

function prepareResumeState(
  runDir: string,
  resume: boolean,
  recallLimit: number | undefined,
  dataset: BenchmarkDataset,
  plannedIds: readonly string[],
): ResumePreparation {
  if (!resume) {
    if (runDirExistsForNewRun(runDir)) {
      throw new Error(`输出目录已有运行产物：${runDir}。续跑请使用 --resume，或更换输出目录。`);
    }
    return { existingRecords: [] };
  }
  const manifestPath = join(runDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`断点续跑需要既有运行清单：${manifestPath}`);
  }
  const existingManifest = readManifest(runDir);
  validateResumeManifest(existingManifest, dataset, plannedIds, recallLimit);
  if (existingManifest.status === "completed") {
    return { existingRecords: [], completedResult: createCompletedResumeResult(runDir, existingManifest) };
  }
  const { records } = readRecords(runDir);
  return { existingManifest, existingRecords: records };
}

function assertResumeRuntimeCompatible(
  existingManifest: RunManifest,
  handle: SearchRuntimeHandle,
  runtime: LoadedRunSetup,
): void {
  const digest = configDigestOf(runtime.settings, runtime.loaded.secrets);
  if (existingManifest.config.configDigest !== digest) {
    throw new Error("断点续跑失败：有效配置已变化（配置摘要不一致）");
  }
  if (existingManifest.parameters.gatewayConcurrencyLimit !== runtime.settings.search.max_concurrent) {
    throw new Error("断点续跑失败：并发上限与既有清单不一致");
  }
  if (existingManifest.parameters.numResultsRequested !== runtime.requestedLimit) {
    throw new Error("断点续跑失败：请求结果上限与既有清单不一致");
  }
  if (existingManifest.measurementBoundary !== handle.status.boundary) {
    throw new Error("断点续跑失败：测量边界与既有清单不一致");
  }
  if (existingManifest.factoryId !== runtime.factory.id) {
    throw new Error("断点续跑失败：运行工厂与既有清单不一致");
  }
}

function prepareResumeContext(
  existingManifest: RunManifest | undefined,
  handle: SearchRuntimeHandle,
  runtime: LoadedRunSetup,
  options: RunBenchmarkOptions,
  now: Date,
): { runId: string; resumeInfo: RunManifest["resumeInfo"] } {
  if (!existingManifest) {
    return { runId: options.runId ?? generateRunId(now), resumeInfo: undefined };
  }
  assertResumeRuntimeCompatible(existingManifest, handle, runtime);
  const attempts = (existingManifest.resumeInfo?.attempts ?? 0) + 1;
  return {
    runId: existingManifest.runId,
    resumeInfo: { attempts, previousStatus: existingManifest.status, resumedAt: now.toISOString() },
  };
}

interface StandardRun {
  options: RunBenchmarkOptions;
  runtime: LoadedRunSetup;
  runDir: string;
  runId: string;
  now: Date;
  dataset: BenchmarkDataset;
  plannedIds: string[];
  handle: SearchRuntimeHandle;
  collector: MetricsCollector;
  resumeInfo: RunManifest["resumeInfo"];
  semanticEnabled: boolean;
  records: RequestRecord[];
  completedIds: Set<string>;
}

function createInitialRunManifest(run: StandardRun, existingManifest: RunManifest | undefined): RunManifest {
  const createdAt = existingManifest?.createdAt;
  const input: Parameters<typeof createManifest>[0] = {
    runId: run.runId,
    startedAt: createdAt ?? run.now.toISOString(),
    status: "running",
    factoryId: run.runtime.factory.id,
    dataset: run.dataset,
    totalQueries: run.plannedIds.length,
    boundary: run.handle.status.boundary,
    parameters: {
      scenario: "standard",
      rounds: run.dataset.rounds,
      queriesPerRound: run.dataset.queriesPerRound,
      submitConcurrency: run.dataset.queriesPerRound,
      gatewayConcurrencyLimit: run.runtime.settings.search.max_concurrent,
      gatewayConcurrencyConfigured: run.runtime.loaded.settings.search.max_concurrent,
      numResultsRequested: run.runtime.requestedLimit,
      recallLimitRequested: run.options.recallLimit,
    },
    loaded: run.runtime.loaded,
    effectiveSettings: run.runtime.settings,
    applied: run.runtime.applied,
    runtime: run.handle.status,
    plannedRequestIds: run.plannedIds,
  };
  if (run.options.codeVersion) input.codeVersion = run.options.codeVersion;
  if (run.resumeInfo) input.resumeInfo = run.resumeInfo;
  const manifest = createManifest(input);
  if (createdAt) manifest.createdAt = createdAt;
  const missing = run.plannedIds.filter((id) => !run.completedIds.has(id));
  return {
    ...manifest,
    progress: {
      plannedCount: run.plannedIds.length,
      completedCount: run.completedIds.size,
      missingCount: missing.length,
      updatedAt: run.now.toISOString(),
    },
    missingRequestIds: missing,
  };
}

function startStandardRun(
  run: StandardRun,
  manifest: RunManifest,
  existingManifest: RunManifest | undefined,
): void {
  writeManifest(run.runDir, manifest);
  writeRunCheckpoint(run.runDir, {
    runId: run.runId,
    datasetDigest: run.dataset.digest,
    status: "running",
    plannedRequestIds: run.plannedIds,
    completedRequestIds: run.completedIds,
    resumeAttempts: run.resumeInfo?.attempts ?? 0,
  });
  if (existingManifest) ensureRecordsSeparator(run.runDir);
  emitEvent(run.options, { type: "start", runId: run.runId, runDir: run.runDir });
}

function buildQueryParams(
  query: DatasetQuery,
  requestedLimit: number,
  recallLimit: number | undefined,
): SearchParams {
  const params: SearchParams = { query: query.query.trim() };
  if (query.language !== undefined) params.language = query.language;
  if (query.categories !== undefined) params.categories = query.categories;
  params.numResults = requestedLimit;
  params.recallLimit = recallLimit;
  return params;
}

interface QueryAttempt {
  outcome?: SearchOutcome;
  thrown?: unknown;
  wallMs: number;
  finishedAt: string;
}

async function submitSearch(handle: SearchRuntimeHandle, params: SearchParams): Promise<QueryAttempt> {
  const t0 = performance.now();
  let outcome: SearchOutcome | undefined;
  let thrown: unknown;
  try {
    outcome = await handle.search(params);
  } catch (error) {
    thrown = error;
  }
  const wallMs = performance.now() - t0;
  const finishedAt = new Date().toISOString();
  return {
    wallMs,
    finishedAt,
    ...(outcome ? { outcome } : {}),
    ...(thrown !== undefined ? { thrown } : {}),
  };
}

function buildStandardRecordInput(
  run: StandardRun,
  query: DatasetQuery,
  params: SearchParams,
  token: MetricsToken,
  submittedAt: string,
  attempt: QueryAttempt,
): CollectRequestInput {
  return {
    runId: run.runId,
    requestId: query.requestId,
    queryId: query.queryId,
    query: params.query,
    queryKind: queryKindOf(query),
    params,
    submittedAt,
    finishedAt: attempt.finishedAt,
    wallMs: attempt.wallMs,
    ...(attempt.outcome ? { outcome: attempt.outcome } : {}),
    ...(attempt.thrown !== undefined ? { thrown: attempt.thrown } : {}),
    ...(token.metrics ? { metrics: token.metrics } : {}),
    round: query.round,
    slot: query.slot,
    submitOrder: (query.round - 1) * run.dataset.queriesPerRound + query.slot,
    requestedLimit: run.runtime.requestedLimit,
    effectiveLimit: run.runtime.effectiveLimit,
    semanticEnabled: run.semanticEnabled,
    secretValues: run.runtime.secretValues,
  };
}

async function executeStandardQuery(run: StandardRun, query: DatasetQuery): Promise<void> {
  if (run.options.signal?.aborted) return;
  const params = buildQueryParams(query, run.runtime.requestedLimit, run.options.recallLimit);
  const queryText = params.query;
  const token = run.collector.expect(queryText);
  const submittedAt = new Date().toISOString();
  const attempt = await submitSearch(run.handle, params);
  run.collector.release(queryText, token);
  const record = collectRequestRecord(buildStandardRecordInput(run, query, params, token, submittedAt, attempt));
  appendRecord(run.runDir, record);
  run.records.push(record);
  run.completedIds.add(record.requestId);
  writeRunCheckpoint(run.runDir, {
    runId: run.runId,
    datasetDigest: run.dataset.digest,
    status: "running",
    plannedRequestIds: run.plannedIds,
    completedRequestIds: run.completedIds,
    resumeAttempts: run.resumeInfo?.attempts ?? 0,
    lastCompletedRequestId: record.requestId,
  });
  emitEvent(run.options, { type: "record", record });
}

async function executeStandardRounds(run: StandardRun): Promise<void> {
  const rounds = [...new Set(run.dataset.queries.map((q) => q.round))].sort((a, b) => a - b);
  for (const round of rounds) {
    if (run.options.signal?.aborted) break;
    const queries = run.dataset.queries.filter((q) => q.round === round);
    const remaining = queries.filter((q) => !run.completedIds.has(q.requestId));
    if (remaining.length === 0) continue;
    const roundStarted = performance.now();
    await Promise.all(remaining.map((query) => executeStandardQuery(run, query)));
    emitEvent(run.options, { type: "round-complete", round, roundMs: roundMs(performance.now() - roundStarted) });
  }
}

function determineRunStatus(missingCount: number, signal: AbortSignal | undefined): RunManifest["status"] {
  if (missingCount === 0) return "completed";
  if (signal?.aborted) return "interrupted";
  return "failed";
}

function finalizeStandardRunArtifacts(
  run: StandardRun,
  manifest: RunManifest,
  status: RunManifest["status"],
  lastError: string | undefined,
): RunManifest {
  const finalized = finalizeRunManifest(
    manifest,
    status,
    run.completedIds,
    run.plannedIds,
    new Date().toISOString(),
    lastError,
  );
  const finalManifest = finalized.manifest;
  writeManifest(run.runDir, finalManifest);
  writeRunCheckpoint(run.runDir, {
    runId: finalManifest.runId,
    datasetDigest: run.dataset.digest,
    status,
    plannedRequestIds: run.plannedIds,
    completedRequestIds: run.completedIds,
    resumeAttempts: run.resumeInfo?.attempts ?? 0,
    lastCompletedRequestId: run.records.at(-1)?.requestId,
  });
  const summary = computeSummary(finalManifest, run.records, { missingRequestIds: finalized.missingIds });
  const report = renderReport(finalManifest, summary);
  writeSummary(run.runDir, summary);
  writeReport(run.runDir, report);
  emitEvent(run.options, {
    type: "finish",
    status,
    completed: run.records.length,
    missing: finalized.missingIds.length,
  });
  return finalManifest;
}

async function settleStandardRun(
  run: StandardRun | undefined,
  handle: SearchRuntimeHandle | undefined,
  runtime: LoadedRunSetup,
  manifest: RunManifest | undefined,
  status: RunManifest["status"],
  lastError: string | undefined,
  fatal: unknown,
): Promise<{ manifest: RunManifest | undefined; fatal: unknown }> {
  await closeHandleSafely(handle);
  let finalManifest = manifest;
  let finalFatal = fatal;
  try {
    if (run && finalManifest) {
      finalManifest = finalizeStandardRunArtifacts(run, finalManifest, status, lastError);
    }
  } catch (finalizeError) {
    if (finalFatal === undefined) finalFatal = finalizeError;
  }
  if (runtime.ownsLogger) runtime.logger.close();
  return { manifest: finalManifest, fatal: finalFatal };
}

export async function runBenchmark(options: RunBenchmarkOptions): Promise<RunBenchmarkResult> {
  const dataset = options.dataset ?? buildStandardDataset(options.rounds ?? STANDARD_ROUNDS);
  const plannedIds = dataset.queries.map((q) => q.requestId);
  const runDir = resolve(options.outDir);
  const prepared = prepareResumeState(runDir, Boolean(options.resume), options.recallLimit, dataset, plannedIds);
  if (prepared.completedResult) return prepared.completedResult;

  mkdirSync(runDir, { recursive: true });
  const runtime = prepareLoadedRun(options);
  const collector = new MetricsCollector();
  const records = [...prepared.existingRecords];
  const completedIds = new Set(prepared.existingRecords.map((record) => record.requestId));
  const now = new Date();
  let handle: SearchRuntimeHandle | undefined;
  let run: StandardRun | undefined;
  let manifest: RunManifest | undefined;
  let fatal: unknown;
  let status: RunManifest["status"] = "running";
  let lastError: string | undefined;

  try {
    handle = await runtime.factory.create({
      loaded: runtime.loaded,
      settings: runtime.settings,
      secrets: runtime.loaded.secrets,
      overrides: runtime.applied,
      logger: runtime.logger,
      metricsSink: collector.sink,
      runDir,
      signal: options.signal,
    });
    const resume = prepareResumeContext(prepared.existingManifest, handle, runtime, options, now);
    run = {
      options,
      runtime,
      runDir,
      runId: resume.runId,
      now,
      dataset,
      plannedIds,
      handle,
      collector,
      resumeInfo: resume.resumeInfo,
      semanticEnabled: Boolean(handle.status.dependencies.embedding?.enabledActual),
      records,
      completedIds,
    };
    manifest = createInitialRunManifest(run, prepared.existingManifest);
    startStandardRun(run, manifest, prepared.existingManifest);
    await executeStandardRounds(run);
    const missingAfter = plannedIds.filter((id) => !completedIds.has(id));
    status = determineRunStatus(missingAfter.length, options.signal);
  } catch (error) {
    fatal = error;
    status = "failed";
    lastError = safeErrorMessage(error, runtime.secretValues);
  } finally {
    const settled = await settleStandardRun(run, handle, runtime, manifest, status, lastError, fatal);
    manifest = settled.manifest;
    fatal = settled.fatal;
  }

  if (fatal !== undefined) throw fatal;
  const finalManifest = manifest!;
  const finalSummary = summaryForManifest(finalManifest, records);
  const finalReport = renderReport(finalManifest, finalSummary);
  return {
    runDir,
    manifest: finalManifest,
    records,
    summary: finalSummary,
    report: finalReport,
    requestsExecuted: records.length - prepared.existingRecords.length,
    resumed: Boolean(prepared.existingManifest),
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
  safeSearch?: string;
}

export interface RunSingleResult {
  runDir: string;
  manifest: RunManifest;
  record: RequestRecord;
  summary: RunSummary;
  report: string;
}

interface SingleRun {
  options: SingleSourceOptions;
  runtime: LoadedRunSetup;
  runDir: string;
  dataset: BenchmarkDataset;
  plannedIds: string[];
  now: Date;
}

function prepareSingleRun(options: SingleSourceOptions): SingleRun {
  const runDir = resolve(options.outDir);
  if (runDirExistsForNewRun(runDir)) {
    throw new Error(`输出目录已有运行产物：${runDir}`);
  }
  mkdirSync(runDir, { recursive: true });
  const runtime = prepareLoadedRun(options);
  const now = new Date();
  const dataset = singleQueryDataset(options.query);
  const plannedIds = [`single:${options.sourceId}`];
  return { options, runtime, runDir, dataset, plannedIds, now };
}

function createInitialSingleManifest(run: SingleRun, handle: SearchRuntimeHandle, runId: string): RunManifest {
  const input: Parameters<typeof createManifest>[0] = {
    runId,
    startedAt: run.now.toISOString(),
    status: "running",
    factoryId: run.runtime.factory.id,
    dataset: run.dataset,
    totalQueries: 1,
    boundary: "single-source",
    parameters: {
      scenario: "single",
      rounds: 1,
      queriesPerRound: 1,
      submitConcurrency: 1,
      gatewayConcurrencyLimit: run.runtime.settings.search.max_concurrent,
      gatewayConcurrencyConfigured: run.runtime.loaded.settings.search.max_concurrent,
      numResultsRequested: run.runtime.requestedLimit,
      recallLimitRequested: run.options.recallLimit,
      sourceId: run.options.sourceId,
    },
    loaded: run.runtime.loaded,
    effectiveSettings: run.runtime.settings,
    applied: run.runtime.applied,
    runtime: handle.status,
    plannedRequestIds: run.plannedIds,
  };
  if (run.options.codeVersion) input.codeVersion = run.options.codeVersion;
  const manifest = createManifest(input);
  return {
    ...manifest,
    progress: { plannedCount: 1, completedCount: 0, missingCount: 1, updatedAt: run.now.toISOString() },
    missingRequestIds: run.plannedIds,
  };
}

function buildSingleRequest(run: SingleRun): SingleSourceRequest {
  const request: SingleSourceRequest = {
    sourceId: run.options.sourceId,
    query: run.options.query,
    numResults: run.runtime.requestedLimit,
    recallLimit: run.options.recallLimit,
  };
  if (run.options.language !== undefined) request.language = run.options.language;
  if (run.options.categories !== undefined) request.categories = run.options.categories;
  if (run.options.safeSearch !== undefined) request.safeSearch = run.options.safeSearch;
  if (run.options.signal) request.signal = run.options.signal;
  return request;
}

interface SingleInvocation {
  submittedAt: string;
  wallMs: number;
  finishedAt: string;
  result?: SingleSourceResult;
  thrown?: unknown;
}

async function invokeSingleSource(
  handle: SearchRuntimeHandle,
  request: SingleSourceRequest,
): Promise<SingleInvocation> {
  const submittedAt = new Date().toISOString();
  const t0 = performance.now();
  let result: SingleSourceResult | undefined;
  let thrown: unknown;
  try {
    result = await handle.single!(request);
  } catch (error) {
    thrown = error;
  }
  const wallMs = performance.now() - t0;
  const finishedAt = new Date().toISOString();
  return {
    submittedAt,
    wallMs,
    finishedAt,
    ...(result ? { result } : {}),
    ...(thrown !== undefined ? { thrown } : {}),
  };
}

async function executeSingleSourceQuery(
  run: SingleRun,
  handle: SearchRuntimeHandle,
  runId: string,
): Promise<RequestRecord> {
  const request = buildSingleRequest(run);
  const invocation = await invokeSingleSource(handle, request);
  const record = collectSingleSourceRecord({
    runId,
    query: run.options.query,
    sourceId: run.options.sourceId,
    submittedAt: invocation.submittedAt,
    finishedAt: invocation.finishedAt,
    wallMs: invocation.wallMs,
    ...(invocation.result ? { result: invocation.result } : {}),
    ...(invocation.thrown !== undefined ? { thrown: invocation.thrown } : {}),
    requestedLimit: run.runtime.requestedLimit,
    effectiveLimit: run.runtime.effectiveLimit,
    ...(run.options.language !== undefined ? { language: run.options.language } : {}),
    ...(run.options.categories !== undefined ? { categories: run.options.categories } : {}),
    secretValues: run.runtime.secretValues,
  });
  appendRecord(run.runDir, record);
  emitEvent(run.options, { type: "record", record });
  return record;
}

interface FinalizedSingleRun {
  manifest: RunManifest;
  summary: RunSummary;
  report: string;
}

function finalizeSingleArtifacts(
  run: SingleRun,
  manifest: RunManifest,
  record: RequestRecord | undefined,
  fatal: unknown,
): FinalizedSingleRun {
  const finishedAt = new Date().toISOString();
  const completedIds = record ? new Set([record.requestId]) : new Set<string>();
  const finalized = finalizeRunManifest(
    manifest,
    record ? "completed" : "failed",
    completedIds,
    run.plannedIds,
    finishedAt,
    fatal ? safeErrorMessage(fatal, run.runtime.secretValues) : undefined,
  );
  const finalManifest = finalized.manifest;
  writeManifest(run.runDir, finalManifest);
  writeRunCheckpoint(run.runDir, {
    runId: finalManifest.runId,
    datasetDigest: run.dataset.digest,
    status: finalManifest.status,
    plannedRequestIds: run.plannedIds,
    completedRequestIds: completedIds,
    resumeAttempts: 0,
    lastCompletedRequestId: record?.requestId,
  });
  const records = record ? [record] : [];
  const summary = computeSummary(finalManifest, records, { missingRequestIds: finalized.missingIds });
  const report = renderReport(finalManifest, summary);
  writeSummary(run.runDir, summary);
  writeReport(run.runDir, report);
  return { manifest: finalManifest, summary, report };
}

function finalizeSingleRun(
  run: SingleRun,
  manifest: RunManifest,
  record: RequestRecord | undefined,
  fatal: unknown,
): { manifest: RunManifest; result?: RunSingleResult } {
  const artifacts = finalizeSingleArtifacts(run, manifest, record, fatal);
  if (run.runtime.ownsLogger) run.runtime.logger.close();
  if (fatal === undefined && record) {
    return {
      manifest: artifacts.manifest,
      result: {
        runDir: run.runDir,
        manifest: artifacts.manifest,
        record,
        summary: artifacts.summary,
        report: artifacts.report,
      },
    };
  }
  return { manifest: artifacts.manifest };
}

function throwSingleFailure(fatal: unknown): never {
  if (fatal !== undefined && fatal !== null) throw fatal;
  throw new Error("单源调用未产生记录");
}

export async function runSingleSource(options: SingleSourceOptions): Promise<RunSingleResult> {
  const run = prepareSingleRun(options);
  let handle: SearchRuntimeHandle | undefined;
  let fatal: unknown;
  let record: RequestRecord | undefined;
  let manifest: RunManifest | undefined;
  try {
    handle = await run.runtime.factory.create({
      loaded: run.runtime.loaded,
      settings: run.runtime.settings,
      secrets: run.runtime.loaded.secrets,
      overrides: run.runtime.applied,
      logger: run.runtime.logger,
      metricsSink: () => {},
      runDir: run.runDir,
      signal: options.signal,
    });
    if (!handle.single) throw new Error("当前运行工厂不支持单源调用");
    const runId = options.runId ?? generateRunId(run.now);
    manifest = createInitialSingleManifest(run, handle, runId);
    writeManifest(run.runDir, manifest);
    writeRunCheckpoint(run.runDir, {
      runId,
      datasetDigest: run.dataset.digest,
      status: "running",
      plannedRequestIds: run.plannedIds,
      completedRequestIds: [],
      resumeAttempts: 0,
    });
    emitEvent(run.options, { type: "start", runId, runDir: run.runDir });
    record = await executeSingleSourceQuery(run, handle, runId);
  } catch (error) {
    fatal = error;
  } finally {
    await closeHandleSafely(handle);
    if (manifest) {
      const finalized = finalizeSingleRun(run, manifest, record, fatal);
      manifest = finalized.manifest;
      if (finalized.result) return finalized.result;
    }
    if (run.runtime.ownsLogger) run.runtime.logger.close();
  }
  throwSingleFailure(fatal);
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

type MatrixRunResult = { limit: number; runDir: string; result?: RunBenchmarkResult; error?: string };

function validateMatrixLimits(limits: number[]): void {
  for (const limit of limits) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16) {
      throw new Error(`并发槽必须为 1..16 的整数，收到 ${String(limit)}`);
    }
  }
  if (new Set(limits).size !== limits.length) throw new Error("并发矩阵存在重复的并发槽");
}

function resolveMatrixFactory(options: ConcurrencyMatrixOptions, limit: number): SearchRuntimeFactory {
  if (typeof options.factory === "function") return options.factory(limit);
  return options.factory ?? createFormalRuntimeFactory();
}

function matrixEntryFromResult(limit: number, runDir: string, result: RunBenchmarkResult): MatrixRunEntry {
  return {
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
  };
}

const EMPTY_MATRIX_METRICS = {
  successRate: null,
  realtimeUpstreamResultRate: null,
  finalNonEmptyRate: null,
  avgWallMs: null,
  p95WallMs: null,
  avgQueueMs: null,
  requestsPerSecond: null,
};

function matrixFailedEntry(limit: number, runDir: string, missing: number, message: string): MatrixRunEntry {
  return { limit, runDir, status: "failed", completed: 0, missing, ...EMPTY_MATRIX_METRICS, error: message };
}

async function runMatrixLimit(
  options: ConcurrencyMatrixOptions,
  limit: number,
  dataset: BenchmarkDataset,
  outDir: string,
): Promise<{ run: MatrixRunResult; entry: MatrixRunEntry }> {
  const runDir = join(outDir, `concurrency-${limit}`);
  const factory = resolveMatrixFactory(options, limit);
  try {
    const result = await runBenchmark({
      ...options,
      outDir: runDir,
      dataset,
      factory,
      resume: false,
      overrides: { ...(options.overrides ?? {}), concurrency: limit },
    });
    return { run: { limit, runDir, result }, entry: matrixEntryFromResult(limit, runDir, result) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      run: { limit, runDir, error: message },
      entry: matrixFailedEntry(limit, runDir, dataset.queries.length, message),
    };
  }
}

function buildMatrixSummary(
  outDir: string,
  dataset: BenchmarkDataset,
  limits: number[],
  runs: MatrixRunResult[],
  entries: MatrixRunEntry[],
  interrupted: boolean,
): MatrixSummary {
  const first = runs.find((item) => item.result);
  const datasetMeta = first?.result?.manifest.dataset ?? {
    version: dataset.version,
    digest: dataset.digest,
    rounds: dataset.rounds,
    queriesPerRound: dataset.queriesPerRound,
    totalQueries: dataset.queries.length,
  };
  const notes = [
    "矩阵对照需分别记录提交并发量（每轮请求数）与网关实际并发上限。",
    "比较不同并发槽时须核对各子目录清单的配置覆盖项与源可用性差异（可用 bench/cli.ts compare）。",
  ];
  if (interrupted) notes.push("运行被取消：部分并发槽未执行，缺失子运行见 limits - runs。");
  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    outDir,
    dataset: datasetMeta,
    limits,
    submitConcurrency: dataset.queriesPerRound,
    runs: entries,
    notes,
  };
}

export async function runConcurrencyMatrix(options: ConcurrencyMatrixOptions): Promise<{
  outDir: string;
  summary: MatrixSummary;
  summaryPath: string;
  reportPath: string;
  runs: Array<{ limit: number; runDir: string; result?: RunBenchmarkResult; error?: string }>;
}> {
  const limits = options.limits ?? [2, 3, 5];
  validateMatrixLimits(limits);
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const dataset = options.dataset ?? buildStandardDataset(options.rounds ?? STANDARD_ROUNDS);
  const runs: MatrixRunResult[] = [];
  const entries: MatrixRunEntry[] = [];
  let interrupted = false;
  for (const limit of limits) {
    if (options.signal?.aborted) {
      interrupted = true;
      break;
    }
    const outcome = await runMatrixLimit(options, limit, dataset, outDir);
    runs.push(outcome.run);
    entries.push(outcome.entry);
  }
  const summary = buildMatrixSummary(outDir, dataset, limits, runs, entries, interrupted);
  const summaryPath = join(outDir, "matrix-summary.json");
  const reportPath = join(outDir, "matrix-report.md");
  writeJsonAtomic(summaryPath, summary);
  writeTextAtomic(reportPath, renderMatrixReport(summary));
  return { outDir, summary, summaryPath, reportPath, runs };
}
