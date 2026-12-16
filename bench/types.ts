/** 测试设施类型：与主线 SearchMetrics / src/search/metrics.ts 的增量接口保持结构兼容。 */

import type { SearchMetrics, SearchOutcome, SearchParams, SearchService } from "../src/search/service.js";
import type { LoadedSettings, Secrets, Settings } from "../src/settings/index.js";
import type { Logger } from "../src/logger.js";

/*
 * 以下源级/关键路径类型对齐主线 src/search/metrics.ts。
 * 本分支基线 2dd6c12 尚未包含该模块，因此用结构等价声明消费 SearchMetrics 的可选增量字段；
 * 合并主线后可直接替换为 `import type { ... } from "../src/search/metrics.js"`。
 */
export type SourceMetricStatus =
  | "skipped"
  | "not_triggered"
  | "success"
  | "empty"
  | "failed"
  | "timeout"
  | "cancelled";

export interface SourceErrorMetric {
  kind: string;
  message: string;
  status?: number;
  upstreamCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  quotaExhausted?: boolean;
  source?: string;
}

export interface SourceBillingMetric {
  calls: number;
  billedCalls?: number;
  estimatedCostUsd?: number;
  billingKnown: boolean;
  quotaExhausted?: boolean;
}

export interface SourceExecutionMetric {
  sourceId: string;
  role: "resident" | "rotating" | "fallback" | "explicit" | "reverse_image" | "searxng";
  batch?: number;
  planned: boolean;
  called: boolean;
  status: SourceMetricStatus;
  skipReason?: string;
  selectedReason?: string;
  queueMs?: number;
  callMs?: number;
  /** 相对请求开始的起止时间（ms），用于复原并发重叠（T-04）。 */
  startedAtMs?: number;
  endedAtMs?: number;
  rawCount?: number;
  cleanedCount?: number;
  /** 按正式去重规则仅由该源提供的候选数。 */
  independentContribution?: number;
  /** 与其他源共享的候选数（不计入独立贡献）。 */
  sharedCandidates?: number;
  error?: SourceErrorMetric;
  billing?: SourceBillingMetric;
}

export interface CriticalPathMetric {
  wallMs: number;
  /** 并行源的调用耗时之和（累计工作量，不是端到端耗时）。 */
  upstreamWorkMs: number;
  /** 并行调用的时间并集跨度。 */
  upstreamSpanMs: number;
  globalQueueMs: number;
  concurrencyPeak: number;
  blockingStage: string;
  blockingSource?: string;
  /** 顶层阶段耗时；子阶段不重复计入上游等待占比。 */
  stages: Record<string, number>;
  sourceIntervals: Array<{ sourceId: string; startMs: number; endMs: number }>;
}

export interface RoutePlanMetricCandidate {
  sourceId: string;
  role: string;
  batch: number;
  priority: number;
  enabled: boolean;
  available: boolean;
  skipReason?: string;
  reason: string;
}

export interface RoutePlanMetric {
  category: string;
  categories: string[];
  mode: string;
  signature: string;
  resident: string[];
  rotatingBatches: Array<{ index: number; sources: string[] }>;
  fallback: string[];
  candidates: RoutePlanMetricCandidate[];
  issues: Array<{ path: string; reason: string; message: string }>;
}

/** 主线 SearchMetrics 的请求级观测增量字段（T-02）。 */
export interface RequestMetricFields {
  requestId?: string;
  category?: string;
  categories?: string[];
  cacheStatus?: "hit" | "miss" | "disabled";
  resultLimit?: number;
  totalBudgetMs?: number;
  routeMs?: number;
  filterMs?: number;
  fusionMs?: number;
  semanticMs?: number;
  semanticStatus?: "disabled" | "ok" | "degraded" | "failed";
  finalCount?: number;
  resultSources?: string[];
  outcome?:
    | "success"
    | "empty"
    | "partial_empty"
    | "local_only"
    | "cache_hit"
    | "invalid"
    | "auth_required"
    | "timeout"
    | "upstream_error"
    | "cancelled"
    | "exception"
    | "no_source";
  errorCode?: string;
  incomplete?: boolean;
  localOnly?: boolean;
  sourceMetrics?: SourceExecutionMetric[];
  routePlan?: RoutePlanMetric;
  criticalPath?: CriticalPathMetric;
}

export type BenchMetrics = SearchMetrics & RequestMetricFields;
export type BenchSearchParams = SearchParams & { timeoutMs?: number };
export type BenchOutcome = SearchOutcome & { cancelled?: boolean; exception?: unknown };

export type MeasurementBoundary = "single-source" | "service" | "mcp" | "cli";

export interface SourceDescriptor {
  id: string;
  group: string;
  name?: string;
  displayName?: string;
  pluginId?: string;
  enabled: boolean | null;
  available: boolean | null;
  routing?: string[];
  origin?: "provider" | "configured-searxng";
  notes?: string[];
}

export interface DependencyStatus {
  searxng?: { url?: string; timeoutMs?: number; configured: boolean; probed?: boolean };
  search?: {
    maxResults?: number;
    maxResultsCap?: number;
    maxConcurrent?: number;
    cacheTtlMs?: number;
    fanoutDefault?: number;
    engines?: { resident: string[]; rotating: string[] };
  };
  embedding?: {
    enabledRequested: boolean;
    enabledActual: boolean;
    provider?: string;
    model?: string;
    probed?: boolean;
    probeOk?: boolean;
    detail?: string;
  };
  corpus?: {
    enabledRequested: boolean;
    enabledActual: boolean;
    path?: string;
    namespace?: string;
    entries?: number;
  };
  extensions?: { loadedFetch: number; loadedEngines: number; errors: Array<{ id: string; error: string }> };
  /** 只记录哪些密钥路径已配置，绝不写入值。 */
  secretsConfigured?: Array<{ path: string; configured: boolean }>;
}

export interface RuntimeStatus {
  boundary: MeasurementBoundary;
  sources: SourceDescriptor[];
  dependencies: DependencyStatus;
  warnings: string[];
}

export interface SingleSourceRequest {
  sourceId: string;
  query: string;
  language?: string;
  categories?: string;
  numResults?: number;
  minScore?: number;
  safeSearch?: string;
  signal?: AbortSignal;
}

export interface SingleSourceResult {
  sourceId: string;
  ok: boolean;
  resultsCount: number;
  rawCount?: number;
  latencyMs: number;
  code?: string;
  errorKind?: string;
  errorStatus?: number;
  errorMessage?: string;
  cancelled?: boolean;
}

export interface RuntimeFactoryInput {
  loaded: LoadedSettings;
  settings: Settings;
  secrets: Secrets;
  overrides: AppliedOverride;
  logger: Logger;
  metricsSink: (metrics: SearchMetrics) => void;
  runDir: string;
  signal?: AbortSignal;
}

export interface SearchRuntimeHandle {
  status: RuntimeStatus;
  search(params: BenchSearchParams, options?: { signal?: AbortSignal }): Promise<BenchOutcome>;
  single?(request: SingleSourceRequest): Promise<SingleSourceResult>;
  close(): Promise<void> | void;
}

export interface SearchRuntimeFactory {
  readonly id: string;
  create(input: RuntimeFactoryInput): Promise<SearchRuntimeHandle>;
}

export interface BenchOverrides {
  cache?: "inherit" | "disable";
  embedding?: "inherit" | "enable" | "disable";
  corpus?: "inherit" | "temp" | "disable" | { path: string };
  concurrency?: number;
}

export interface OverrideRecord {
  path: string;
  requested: string;
  applied: boolean;
  before?: unknown;
  after?: unknown;
  note?: string;
}

export interface AppliedOverride {
  requested: BenchOverrides;
  records: OverrideRecord[];
  warnings: string[];
}

export interface RequestRecord {
  schemaVersion: 1;
  kind: "request" | "single-source";
  runId: string;
  requestId: string;
  queryId: string;
  queryDigest: string;
  queryChars: number;
  round: number | null;
  slot: number | null;
  submitOrder: number;
  language?: string;
  categories?: string;
  categoryKey: string;
  queryKind?: string;
  sourceId?: string;
  submittedAt: string;
  finishedAt: string;
  wallMs: number;
  ok: boolean;
  errorCode?: string;
  errorName?: string;
  errorMessage?: string;
  cacheHit: boolean;
  requestedLimit: number;
  effectiveLimit: number;
  finalCount?: number;
  fullQuota?: boolean;
  localOnly: boolean;
  localRecallCount?: number;
  resultSources?: string[];
  upstreamInvoked: boolean;
  upstreamInvokedReason: string;
  realtimeUpstreamHit: boolean | null;
  degraded: boolean;
  incomplete: boolean;
  semanticStatus: "disabled" | "ok" | "degraded" | "failed" | "unknown";
  semanticFailure: boolean;
  timedOut: boolean;
  rateLimited: boolean;
  quotaExhausted: boolean;
  cancelled: boolean;
  outcomeKind?: string;
  serviceRequestId?: string;
  metrics?: Record<string, unknown>;
  metricsMissing: string[];
  sourceMetrics: SourceExecutionMetric[];
  sourceMetricsOrigin: "metrics" | "legacy" | "single-source" | "none";
  criticalPath: CriticalPathMetric;
  criticalPathOrigin: "metrics" | "legacy" | "single-source";
  criticalPathMissing: string[];
  derivation: string[];
}

export interface RunManifest {
  schemaVersion: 1;
  runId: string;
  createdAt: string;
  updatedAt: string;
  status: "running" | "completed" | "interrupted" | "failed";
  factoryId: string;
  codeVersion: {
    packageVersion: string;
    gatewayVersion?: string;
    gitCommit: string | null;
    gitBranch?: string | null;
    gitDirty: boolean | null;
  };
  testTime: { startedAt: string; finishedAt?: string; timezone: string };
  dataset: {
    version: string;
    digest: string;
    rounds: number;
    queriesPerRound: number;
    totalQueries: number;
  };
  measurementBoundary: MeasurementBoundary;
  parameters: {
    scenario: string;
    rounds: number;
    queriesPerRound: number;
    submitConcurrency: number;
    gatewayConcurrencyLimit: number;
    gatewayConcurrencyConfigured: number;
    matrixConcurrency?: number[];
    numResultsRequested?: number;
    sourceId?: string;
  };
  config: {
    configPath: string;
    secretsPath: string;
    workingDirectory: string;
    configDigest: string;
    effectiveSettings: unknown;
    overrides: OverrideRecord[];
    warnings: string[];
  };
  redaction: { applied: true; policyVersion: number; notes: string[] };
  runtime: {
    sources: SourceDescriptor[];
    enabledSourceIds: string[];
    dependencies: DependencyStatus;
    warnings: string[];
  };
  progress: {
    plannedCount: number;
    completedCount: number;
    missingCount: number;
    updatedAt: string;
  };
  missingRequestIds: string[];
  resumeInfo?: { attempts: number; previousStatus: string; resumedAt: string };
  lastError?: string;
}

export interface Checkpoint {
  schemaVersion: 1;
  runId: string;
  datasetDigest: string;
  status: RunManifest["status"];
  plannedCount: number;
  completedCount: number;
  missingCount: number;
  completedRequestIds: string[];
  missingRequestIds: string[];
  lastCompletedRequestId?: string;
  updatedAt: string;
  resumeAttempts: number;
}

export type { LoadedSettings, Secrets, Settings, Logger, SearchMetrics, SearchService, SearchOutcome, SearchParams };
