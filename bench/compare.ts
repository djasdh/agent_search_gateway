/** 基线对比：列出负载/配置/源可用性差异，并禁止把快速空返回当作性能提升。 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RequestRecord, RunManifest } from "./types.js";
import { computeSummary, type RateStat, type RunSummary } from "./stats.js";
import { readJsonFile, writeJsonAtomic, writeTextAtomic } from "./util.js";
import { readManifest, readRecords, runFilePath, writeSummary, writeReport } from "./artifacts.js";
import { renderReport } from "./report.js";
import { isSensitiveKey, redactValue } from "./redact.js";

export interface DiffEntry {
  path: string;
  baseline: unknown;
  candidate: unknown;
}

export interface MetricDelta {
  metric: string;
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  percent: number | null;
}

export interface ComparisonResult {
  schemaVersion: 1;
  createdAt: string;
  baseline: { runDir: string; runId: string; status: string; boundary: string };
  candidate: { runDir: string; runId: string; status: string; boundary: string };
  sampleCounts: {
    baseline: RunSummary["sampleCounts"];
    candidate: RunSummary["sampleCounts"];
  };
  differences: {
    load: DiffEntry[];
    configuration: DiffEntry[];
    sourceAvailability: DiffEntry[];
  };
  comparability: { comparable: boolean; reasons: string[] };
  metricDeltas: MetricDelta[];
  warnings: string[];
  conclusion: string;
}

export interface LoadedRun {
  runDir: string;
  manifest: RunManifest;
  records: RequestRecord[];
  summary: RunSummary;
}

export function loadRun(runDir: string): LoadedRun {
  const manifest = readManifest(runDir);
  const { records } = readRecords(runDir);
  const summaryPath = runFilePath(runDir, "summary");
  const summary = existsSync(summaryPath)
    ? readJsonFile<RunSummary>(summaryPath)
    : computeSummary(manifest, records);
  return { runDir, manifest, records, summary };
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function pushJsonDiff(out: DiffEntry[], path: string, baseline: unknown, candidate: unknown): void {
  if (!jsonEqual(baseline, candidate)) out.push({ path, baseline, candidate });
}

function isLeafPair(baseline: unknown, candidate: unknown): boolean {
  if (baseline === null || candidate === null) return true;
  if (typeof baseline !== "object" || typeof candidate !== "object") return true;
  return Array.isArray(baseline) !== Array.isArray(candidate);
}

function deepLeafDiff(
  baseline: unknown,
  candidate: unknown,
  path: string,
  out: DiffEntry[],
): void {
  if (baseline === undefined && candidate === undefined) return;
  if (isLeafPair(baseline, candidate)) {
    pushJsonDiff(out, path, baseline, candidate);
    return;
  }
  if (Array.isArray(baseline)) {
    pushJsonDiff(out, path, baseline, candidate);
    return;
  }
  const bObj = baseline as Record<string, unknown>;
  const cObj = candidate as Record<string, unknown>;
  const keys = new Set([...Object.keys(bObj), ...Object.keys(cObj)]);
  for (const key of [...keys].sort()) {
    deepLeafDiff(bObj[key], cObj[key], path ? `${path}.${key}` : key, out);
  }
}

function normalizedStringForRun(value: unknown, runDir: string): unknown {
  if (typeof value === "string") return value.split(runDir).join("<RUN>");
  return value;
}

interface SourceSnapshot {
  enabled: boolean | null;
  available: boolean | null;
  routing?: string[];
  provider?: string;
  skipReason?: string;
  group: string;
}

function sourceMap(manifest: RunManifest): Map<string, SourceSnapshot> {
  const map = new Map<string, SourceSnapshot>();
  for (const source of manifest.runtime.sources) {
    map.set(source.id, {
      enabled: source.enabled,
      available: source.available,
      ...(source.routing ? { routing: [...source.routing] } : {}),
      ...(source.provider ? { provider: source.provider } : {}),
      ...(source.skipReason ? { skipReason: source.skipReason } : {}),
      group: source.group,
    });
  }
  return map;
}

const DEPENDENCY_DIFF_PATHS = [
  "embedding.enabledActual",
  "embedding.probed",
  "embedding.probeOk",
  "extensions.loadedFetch",
  "extensions.loadedEngines",
  "extensions.errors",
  "secretsConfigured",
] as const;

function collectSourceDiff(baseline: RunManifest, candidate: RunManifest): DiffEntry[] {
  const diffs: DiffEntry[] = [];
  const bSources = sourceMap(baseline);
  const cSources = sourceMap(candidate);
  const ids = [...new Set([...bSources.keys(), ...cSources.keys()])].sort();
  for (const id of ids) {
    const b = bSources.get(id);
    const c = cSources.get(id);
    if (!jsonEqual(b, c)) {
      diffs.push({ path: `sources.${id}`, baseline: b ?? null, candidate: c ?? null });
    }
  }
  return diffs;
}

function dependencyValue(
  manifest: RunManifest,
  depPath: (typeof DEPENDENCY_DIFF_PATHS)[number],
): unknown {
  const [head, child] = depPath.split(".") as [
    keyof RunManifest["runtime"]["dependencies"],
    string | undefined,
  ];
  const node = manifest.runtime.dependencies[head] as unknown;
  if (child === undefined) return node;
  if (!node || typeof node !== "object") return undefined;
  return (node as Record<string, unknown>)[child];
}

function collectDependencyDiff(baseline: RunManifest, candidate: RunManifest): DiffEntry[] {
  const diffs: DiffEntry[] = [];
  if (jsonEqual(baseline.runtime.dependencies, candidate.runtime.dependencies)) return diffs;
  for (const depPath of DEPENDENCY_DIFF_PATHS) {
    const b = dependencyValue(baseline, depPath);
    const c = dependencyValue(candidate, depPath);
    pushJsonDiff(diffs, `dependencies.${depPath}`, b, c);
  }
  return diffs;
}

function collectSourceAvailabilityDiff(baseline: RunManifest, candidate: RunManifest): DiffEntry[] {
  return [...collectSourceDiff(baseline, candidate), ...collectDependencyDiff(baseline, candidate)];
}

function flattenEffectiveSettings(manifest: RunManifest, runDir: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (value: unknown, prefix: string): void => {
    if (value === null || typeof value !== "object") {
      out[prefix] = normalizedStringForRun(value, runDir);
      return;
    }
    if (Array.isArray(value)) {
      out[prefix] = value.map((item) => normalizedStringForRun(item, runDir));
      return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      walk(child, prefix ? `${prefix}.${key}` : key);
    }
  };
  walk(manifest.config.effectiveSettings, "");
  return out;
}

function computeMetricDelta(b: number | null, c: number | null): number | null {
  if (b === null || c === null) return null;
  return c - b;
}

function computeMetricPercent(b: number | null, c: number | null, delta: number | null): number | null {
  if (b === null || c === null || delta === null) return null;
  if (!(Math.abs(b) > 1e-12)) return null;
  return (delta / Math.abs(b)) * 100;
}

function metricDelta(metric: string, baseline: number | null | undefined, candidate: number | null | undefined): MetricDelta {
  const b = baseline ?? null;
  const c = candidate ?? null;
  const delta = computeMetricDelta(b, c);
  const percent = computeMetricPercent(b, c, delta);
  return { metric, baseline: b, candidate: c, delta, percent };
}

function collectMetricDeltas(baseline: RunSummary, candidate: RunSummary): MetricDelta[] {
  const deltas: MetricDelta[] = [];
  const rates = [
    ["overall.successRate", baseline.overall.successRate.rate, candidate.overall.successRate.rate],
    ["overall.realtimeUpstreamResultRate", baseline.overall.realtimeUpstreamResultRate.rate, candidate.overall.realtimeUpstreamResultRate.rate],
    ["overall.finalNonEmptyRate", baseline.overall.finalNonEmptyRate.rate, candidate.overall.finalNonEmptyRate.rate],
    ["overall.fullQuotaRate", baseline.overall.fullQuotaRate.rate, candidate.overall.fullQuotaRate.rate],
    ["overall.timeoutRate", baseline.overall.timeoutRate.rate, candidate.overall.timeoutRate.rate],
    ["overall.rateLimitRate", baseline.overall.rateLimitRate.rate, candidate.overall.rateLimitRate.rate],
    ["overall.degradedRate", baseline.overall.degradedRate.rate, candidate.overall.degradedRate.rate],
    ["overall.cancelRate", baseline.overall.cancelRate.rate, candidate.overall.cancelRate.rate],
    ["overall.incompleteRate", baseline.overall.incompleteRate.rate, candidate.overall.incompleteRate.rate],
  ] as const;
  for (const [name, b, c] of rates) deltas.push(metricDelta(name, b, c));
  deltas.push(
    metricDelta(
      "overall.throughput.requestsPerSecond",
      baseline.overall.throughput.requestsPerSecond,
      candidate.overall.throughput.requestsPerSecond,
    ),
  );
  const latencyKeys = [
    "wallMs",
    "totalMs",
    "queueMs",
    "upstreamMs",
    "localMs",
    "mergeMs",
    "renderMs",
    "upstreamWorkMs",
    "upstreamSpanMs",
    "criticalPathWallMs",
  ] as const;
  for (const key of latencyKeys) {
    const b = baseline.overall.latency[key];
    const c = candidate.overall.latency[key];
    if (!b || !c) continue;
    for (const stat of ["avg", "median", "p90", "p95", "p99", "max"] as const) {
      deltas.push(metricDelta(`overall.latency.${key}.${stat}`, b[stat], c[stat]));
    }
  }
  return deltas;
}

interface ParameterSnapshot {
  gatewayConcurrencyLimit: number;
  gatewayConcurrencyConfigured: number;
  numResultsRequested?: number;
  recallLimitRequested?: number;
  sourceId?: string;
}

function parameterSnapshot(manifest: RunManifest): ParameterSnapshot {
  const p = manifest.parameters;
  return {
    gatewayConcurrencyLimit: p.gatewayConcurrencyLimit,
    gatewayConcurrencyConfigured: p.gatewayConcurrencyConfigured,
    numResultsRequested: p.numResultsRequested,
    recallLimitRequested: p.recallLimitRequested,
    sourceId: p.sourceId,
  };
}

function normalizedOverrides(manifest: RunManifest, runDir: string): RunManifest["config"]["overrides"] {
  return manifest.config.overrides.map((item) => ({
    ...item,
    before: normalizedStringForRun(item.before, runDir),
    after: normalizedStringForRun(item.after, runDir),
  }));
}

function collectLoadDifferences(bm: RunManifest, cm: RunManifest): DiffEntry[] {
  const load: DiffEntry[] = [];
  const loadPairs: Array<[string, unknown, unknown]> = [
    ["dataset.version", bm.dataset.version, cm.dataset.version],
    ["dataset.digest", bm.dataset.digest, cm.dataset.digest],
    ["dataset.rounds", bm.dataset.rounds, cm.dataset.rounds],
    ["dataset.queriesPerRound", bm.dataset.queriesPerRound, cm.dataset.queriesPerRound],
    ["dataset.totalQueries", bm.dataset.totalQueries, cm.dataset.totalQueries],
    ["measurementBoundary", bm.measurementBoundary, cm.measurementBoundary],
    ["parameters.submitConcurrency", bm.parameters.submitConcurrency, cm.parameters.submitConcurrency],
    ["parameters.scenario", bm.parameters.scenario, cm.parameters.scenario],
  ];
  for (const [path, b, c] of loadPairs) pushJsonDiff(load, path, b, c);
  return load;
}

function pathIsSensitive(path: string): boolean {
  return path.split(".").some((segment) => isSensitiveKey(segment));
}

function sanitizeDiffEntry(entry: DiffEntry): DiffEntry {
  if (entry.path === "config.configDigest") return entry;
  if (pathIsSensitive(entry.path)) {
    return { ...entry, baseline: "[REDACTED]", candidate: "[REDACTED]" };
  }
  return { ...entry, baseline: redactValue(entry.baseline), candidate: redactValue(entry.candidate) };
}

function collectConfigurationDifferences(
  bm: RunManifest,
  cm: RunManifest,
  baselineDir: string,
  candidateDir: string,
): DiffEntry[] {
  const configuration: DiffEntry[] = [];
  pushJsonDiff(configuration, "config.configDigest", bm.config.configDigest, cm.config.configDigest);
  deepLeafDiff(parameterSnapshot(bm), parameterSnapshot(cm), "parameters", configuration);
  deepLeafDiff(
    flattenEffectiveSettings(bm, baselineDir),
    flattenEffectiveSettings(cm, candidateDir),
    "effectiveSettings",
    configuration,
  );
  const bOverrides = normalizedOverrides(bm, baselineDir);
  const cOverrides = normalizedOverrides(cm, candidateDir);
  if (!jsonEqual(bOverrides, cOverrides)) {
    configuration.push({ path: "config.overrides", baseline: bOverrides, candidate: cOverrides });
  }
  return configuration.map(sanitizeDiffEntry);
}

function collectDifferenceReasons(differences: ComparisonResult["differences"]): string[] {
  const reasons: string[] = [];
  if (differences.load.length > 0) reasons.push("负载或测量边界存在差异");
  if (differences.configuration.length > 0) reasons.push("配置存在差异");
  if (differences.sourceAvailability.length > 0) reasons.push("源可用性或依赖状态存在差异");
  return reasons;
}

function appendCompletionReasons(
  reasons: string[],
  bm: RunManifest,
  cm: RunManifest,
  baseline: LoadedRun,
  candidate: LoadedRun,
): void {
  if (bm.status !== "completed" || cm.status !== "completed") reasons.push("至少一侧运行未完成");
  if (baseline.summary.sampleCounts.completed !== candidate.summary.sampleCounts.completed) {
    reasons.push("完成样本数不同");
  }
}

function collectComparabilityReasons(
  bm: RunManifest,
  cm: RunManifest,
  baseline: LoadedRun,
  candidate: LoadedRun,
  differences: ComparisonResult["differences"],
): string[] {
  const reasons = collectDifferenceReasons(differences);
  appendCompletionReasons(reasons, bm, cm, baseline, candidate);
  return reasons;
}

function collectBaseWarnings(
  bm: RunManifest,
  cm: RunManifest,
  differences: ComparisonResult["differences"],
): string[] {
  const warnings: string[] = [];
  if (differences.load.length > 0) warnings.push("负载或测量边界不一致，不能直接比较性能。");
  if (differences.configuration.length > 0) warnings.push("配置不一致，比较前需先核对配置覆盖项。");
  if (differences.sourceAvailability.length > 0) {
    warnings.push("源可用性或依赖状态不一致（可能由引擎失效/缺密钥/扩展变化导致）。");
  }
  if (bm.status !== "completed" || cm.status !== "completed") {
    warnings.push("运行状态不是 completed，存在缺失样本，比较仅供参考。");
  }
  return warnings;
}

function rateValue(stat: RateStat, fallback: number): number {
  return stat.rate ?? fallback;
}

function isResultRateWorse(baselineStat: RateStat, candidateStat: RateStat): boolean {
  return rateValue(baselineStat, 1) > rateValue(candidateStat, 1);
}

function isFailureRateHigher(candidateStat: RateStat, baselineStat: RateStat): boolean {
  return rateValue(candidateStat, 0) > rateValue(baselineStat, 0);
}

function candidateRatesWorse(baseline: RunSummary, candidate: RunSummary): boolean {
  const b = baseline.overall;
  const c = candidate.overall;
  if (isResultRateWorse(b.successRate, c.successRate)) return true;
  if (isResultRateWorse(b.realtimeUpstreamResultRate, c.realtimeUpstreamResultRate)) return true;
  if (isResultRateWorse(b.finalNonEmptyRate, c.finalNonEmptyRate)) return true;
  return false;
}

function candidateFailureRatesWorse(baseline: RunSummary, candidate: RunSummary): boolean {
  const b = baseline.overall;
  const c = candidate.overall;
  if (isFailureRateHigher(c.degradedRate, b.degradedRate)) return true;
  if (isFailureRateHigher(c.timeoutRate, b.timeoutRate)) return true;
  if (isFailureRateHigher(c.rateLimitRate, b.rateLimitRate)) return true;
  if (isFailureRateHigher(c.incompleteRate, b.incompleteRate)) return true;
  return false;
}

function candidateResultWorse(baseline: RunSummary, candidate: RunSummary): boolean {
  return candidateRatesWorse(baseline, candidate) || candidateFailureRatesWorse(baseline, candidate);
}

function isCandidateFaster(baseline: RunSummary, candidate: RunSummary): boolean {
  const bAvgWall = baseline.overall.latency.wallMs.avg;
  const cAvgWall = candidate.overall.latency.wallMs.avg;
  if (bAvgWall === null || cAvgWall === null) return false;
  return cAvgWall < bAvgWall - 0.0001;
}

function appendPerformanceWarnings(
  warnings: string[],
  baseline: RunSummary,
  candidate: RunSummary,
): void {
  const faster = isCandidateFaster(baseline, candidate);
  const candidateWorse = candidateResultWorse(baseline, candidate);
  if (faster && candidateWorse) {
    warnings.push(
      "候选耗时更低但成功率/实时上游结果率/最终非空率下降或超时、限流、降级增加；不能解释为性能提升（引擎失效导致的快速空返回不等于性能提升）。",
    );
    return;
  }
  if (candidateWorse) {
    warnings.push("候选结果率/成功率下降或失败/降级增加，需先核对源可用性与错误分布，不能只看耗时。");
  }
}

function collectWarnings(
  bm: RunManifest,
  cm: RunManifest,
  differences: ComparisonResult["differences"],
  baseline: LoadedRun,
  candidate: LoadedRun,
): string[] {
  const warnings = collectBaseWarnings(bm, cm, differences);
  appendPerformanceWarnings(warnings, baseline.summary, candidate.summary);
  return warnings;
}

function comparisonConclusion(comparable: boolean): string {
  if (comparable) {
    return "负载、配置与源可用性未发现差异；可按本报告所列指标对照，但非空率不能代替相关性/时效性，且性能差异不构成因果结论。";
  }
  return "存在差异，不能直接得出性能提升或回退结论；请先核对上述差异，且不得将引擎失效导致的快速空返回解释为性能提升。";
}

export function compareRuns(baselineDir: string, candidateDir: string): ComparisonResult {
  const baseline = loadRun(baselineDir);
  const candidate = loadRun(candidateDir);
  const bm = baseline.manifest;
  const cm = candidate.manifest;
  const differences: ComparisonResult["differences"] = {
    load: collectLoadDifferences(bm, cm),
    configuration: collectConfigurationDifferences(bm, cm, baselineDir, candidateDir),
    sourceAvailability: collectSourceAvailabilityDiff(bm, cm),
  };
  const reasons = collectComparabilityReasons(bm, cm, baseline, candidate, differences);
  const warnings = collectWarnings(bm, cm, differences, baseline, candidate);
  const comparable = reasons.length === 0;
  const conclusion = comparisonConclusion(comparable);
  return redactValue({
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    baseline: { runDir: baselineDir, runId: bm.runId, status: bm.status, boundary: bm.measurementBoundary },
    candidate: { runDir: candidateDir, runId: cm.runId, status: cm.status, boundary: cm.measurementBoundary },
    sampleCounts: { baseline: baseline.summary.sampleCounts, candidate: candidate.summary.sampleCounts },
    differences,
    comparability: { comparable, reasons },
    metricDeltas: collectMetricDeltas(baseline.summary, candidate.summary),
    warnings,
    conclusion,
  });
}

function fmtMetric(value: number | null, metric: string): string {
  if (value === null) return "N/A";
  if (metric.endsWith(".rate")) return `${(value * 100).toFixed(1)}%`;
  return value.toFixed(3);
}

function comparisonTable(headers: string[], rows: Array<Array<unknown>>): string[] {
  const line = (values: unknown[]) => `| ${values.map((v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ")).join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line)];
}

export function renderComparisonMarkdown(rawResult: ComparisonResult): string {
  const result = redactValue(rawResult);
  const lines: string[] = [];
  lines.push(`# 基线对比：${result.baseline.runId} → ${result.candidate.runId}`);
  lines.push("");
  lines.push(`- 基线：\`${result.baseline.runDir}\` (${result.baseline.status}, ${result.baseline.boundary})`);
  lines.push(`- 候选：\`${result.candidate.runDir}\` (${result.candidate.status}, ${result.candidate.boundary})`);
  lines.push(`- 可比较：**${result.comparability.comparable ? "是" : "否"}**${result.comparability.reasons.length ? `（${result.comparability.reasons.join("；")}）` : ""}`);
  lines.push(`- 结论：${result.conclusion}`);
  lines.push("");
  if (result.warnings.length > 0) {
    lines.push("## 警告");
    lines.push("");
    for (const warning of result.warnings) lines.push(`- ${warning}`);
    lines.push("");
  }
  const sections: Array<[string, DiffEntry[]]> = [
    ["负载差异", result.differences.load],
    ["配置差异", result.differences.configuration],
    ["源可用性差异", result.differences.sourceAvailability],
  ];
  for (const [title, entries] of sections) {
    lines.push(`## ${title}`);
    lines.push("");
    if (entries.length === 0) {
      lines.push("无差异。");
    } else {
      lines.push(...tableDiff(entries));
    }
    lines.push("");
  }
  lines.push("## 指标差异（候选 − 基线）");
  lines.push("");
  const important = new Set([
    "overall.successRate",
    "overall.realtimeUpstreamResultRate",
    "overall.finalNonEmptyRate",
    "overall.fullQuotaRate",
    "overall.timeoutRate",
    "overall.rateLimitRate",
    "overall.degradedRate",
    "overall.cancelRate",
    "overall.incompleteRate",
    "overall.throughput.requestsPerSecond",
    "overall.latency.wallMs.avg",
    "overall.latency.wallMs.median",
    "overall.latency.wallMs.p95",
    "overall.latency.queueMs.avg",
    "overall.latency.upstreamMs.avg",
    "overall.latency.upstreamWorkMs.avg",
    "overall.latency.upstreamSpanMs.avg",
    "overall.latency.criticalPathWallMs.avg",
  ]);
  const rows = result.metricDeltas
    .filter((d) => important.has(d.metric))
    .map((d) => [
      d.metric,
      fmtMetric(d.baseline, d.metric),
      fmtMetric(d.candidate, d.metric),
      d.delta === null ? "N/A" : d.metric.endsWith(".rate") ? `${(d.delta * 100).toFixed(1)}pp` : d.delta.toFixed(3),
      d.percent === null ? "N/A" : `${d.percent.toFixed(1)}%`,
    ]);
  lines.push(...comparisonTable(["指标", "基线", "候选", "差值", "变化率"], rows));
  lines.push("");
  lines.push("完整指标差异见同目录 comparison.json；相关性/时效性质量评估请使用 `eval/run_eval.py`。");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function tableDiff(entries: DiffEntry[]): string[] {
  const lines: string[] = [];
  lines.push("| 路径 | 基线 | 候选 |");
  lines.push("| --- | --- | --- |");
  for (const entry of entries) {
    lines.push(
      `| ${entry.path.replace(/\|/g, "\\|")} | ${JSON.stringify(entry.baseline).replace(/\|/g, "\\|")} | ${JSON.stringify(entry.candidate).replace(/\|/g, "\\|")} |`,
    );
  }
  return lines;
}

/** 重新生成已有运行目录的 summary.json / report.md（用于中断后或手工修复）。 */
export function regenerateRunReport(runDir: string): { summary: RunSummary; report: string } {
  const { manifest, records } = loadRun(runDir);
  const summary = computeSummary(manifest, records);
  const report = renderReport(redactValue(manifest), summary);
  writeSummary(runDir, summary);
  writeReport(runDir, report);
  return { summary, report };
}

export function writeComparisonOutputs(outDir: string, rawResult: ComparisonResult): { jsonPath: string; markdownPath: string } {
  const result = redactValue(rawResult);
  const jsonPath = join(outDir, "comparison.json");
  const markdownPath = join(outDir, "comparison.md");
  writeJsonAtomic(jsonPath, result);
  writeTextAtomic(markdownPath, renderComparisonMarkdown(result));
  return { jsonPath, markdownPath };
}
