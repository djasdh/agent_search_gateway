/** 测试设施类型：直接复用生产 SearchMetrics / src/search/metrics.ts 类型。 */

import type { SearchMetrics, SearchOutcome, SearchParams, SearchService } from "../src/search/service.js";
import type {
  CriticalPathMetric,
  RoutePlanMetric,
  RoutePlanMetricCandidate,
  SourceBillingMetric,
  SourceErrorMetric,
  SourceExecutionMetric,
  SourceMetricStatus,
} from "../src/search/metrics.js";
import type { LoadedSettings, Secrets, Settings } from "../src/settings/index.js";
import type { Logger } from "../src/logger.js";

export type {
  CriticalPathMetric,
  RoutePlanMetric,
  RoutePlanMetricCandidate,
  SearchMetrics,
  SearchOutcome,
  SearchParams,
  SearchService,
  SourceBillingMetric,
  SourceErrorMetric,
  SourceExecutionMetric,
  SourceMetricStatus,
  LoadedSettings,
  Secrets,
  Settings,
  Logger,
};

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
    /** 历史报告兼容字段（旧 `search.engines`）；新运行不再写入，仅保留读取。 */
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
  recallLimit?: number;
  minScore?: number;
  safeSearch?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SingleSourceResult {
  sourceId: string;
  ok: boolean;
  resultsCount: number;
  recallLimit?: number;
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
  search(params: SearchParams): Promise<SearchOutcome>;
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
    recallLimitRequested?: number;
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
