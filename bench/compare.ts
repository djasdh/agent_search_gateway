/** 基线对比：列出负载/配置/缓存/源可用性差异，并禁止把快速空返回当作性能提升。 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RequestRecord, RunManifest } from "./types.js";
import { computeSummary, type RunSummary } from "./stats.js";
import { readJsonFile, writeJsonAtomic, writeTextAtomic } from "./util.js";
import { readManifest, readRecords, runFilePath, writeSummary, writeReport } from "./artifacts.js";
import { renderReport } from "./report.js";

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
    cache: DiffEntry[];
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

function deepLeafDiff(
  baseline: unknown,
  candidate: unknown,
  path: string,
  out: DiffEntry[],
): void {
  if (baseline === undefined && candidate === undefined) return;
  if (
    baseline === null ||
    candidate === null ||
    typeof baseline !== "object" ||
    typeof candidate !== "object" ||
    Array.isArray(baseline) !== Array.isArray(candidate)
  ) {
    if (JSON.stringify(baseline) !== JSON.stringify(candidate)) out.push({ path, baseline, candidate });
    return;
  }
  if (Array.isArray(baseline) && Array.isArray(candidate)) {
    if (JSON.stringify(baseline) !== JSON.stringify(candidate)) {
      out.push({ path, baseline, candidate });
    }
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

function sourceMap(manifest: RunManifest): Map<string, { enabled: boolean | null; available: boolean | null; routing?: string[]; group: string }> {
  const map = new Map<string, { enabled: boolean | null; available: boolean | null; routing?: string[]; group: string }>();
  for (const source of manifest.runtime.sources) {
    map.set(source.id, {
      enabled: source.enabled,
      available: source.available,
      ...(source.routing ? { routing: [...source.routing] } : {}),
      group: source.group,
    });
  }
  return map;
}

function collectSourceAvailabilityDiff(baseline: RunManifest, candidate: RunManifest): DiffEntry[] {
  const diffs: DiffEntry[] = [];
  const bSources = sourceMap(baseline);
  const cSources = sourceMap(candidate);
  for (const id of [...new Set([...bSources.keys(), ...cSources.keys()])].sort()) {
    const b = bSources.get(id);
    const c = cSources.get(id);
    if (JSON.stringify(b) !== JSON.stringify(c)) {
      diffs.push({ path: `sources.${id}`, baseline: b ?? null, candidate: c ?? null });
    }
  }
  if (JSON.stringify(baseline.runtime.dependencies) !== JSON.stringify(candidate.runtime.dependencies)) {
    const depPaths = [
      "searxng.configured",
      "embedding.enabledActual",
      "embedding.probed",
      "embedding.probeOk",
      "corpus.enabledActual",
      "extensions.loadedFetch",
      "extensions.loadedEngines",
      "extensions.errors",
      "secretsConfigured",
    ] as const;
    for (const depPath of depPaths) {
      const get = (manifest: RunManifest): unknown => {
        const [head, child] = depPath.split(".") as [keyof RunManifest["runtime"]["dependencies"], string];
        const node = manifest.runtime.dependencies[head] as unknown;
        if (child === undefined) return node;
        if (!node || typeof node !== "object") return undefined;
        return (node as Record<string, unknown>)[child];
      };
      const b = get(baseline);
      const c = get(candidate);
      if (JSON.stringify(b) !== JSON.stringify(c)) {
        diffs.push({ path: `dependencies.${depPath}`, baseline: b, candidate: c });
      }
    }
  }
  return diffs;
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

function metricDelta(metric: string, baseline: number | null | undefined, candidate: number | null | undefined): MetricDelta {
  const b = baseline ?? null;
  const c = candidate ?? null;
  const delta = b !== null && c !== null ? c - b : null;
  const percent = b !== null && c !== null && Math.abs(b) > 1e-12 ? (delta! / Math.abs(b)) * 100 : null;
  return { metric, baseline: b, candidate: c, delta, percent };
}

function collectMetricDeltas(baseline: RunSummary, candidate: RunSummary): MetricDelta[] {
  const deltas: MetricDelta[] = [];
  const rates = [
    ["overall.successRate", baseline.overall.successRate.rate, candidate.overall.successRate.rate],
    ["overall.realtimeUpstreamResultRate", baseline.overall.realtimeUpstreamResultRate.rate, candidate.overall.realtimeUpstreamResultRate.rate],
    ["overall.finalNonEmptyRate", baseline.overall.finalNonEmptyRate.rate, candidate.overall.finalNonEmptyRate.rate],
    ["overall.fullQuotaRate", baseline.overall.fullQuotaRate.rate, candidate.overall.fullQuotaRate.rate],
    ["overall.cacheHitRate", baseline.overall.cacheHitRate.rate, candidate.overall.cacheHitRate.rate],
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
    "generalWaitMs",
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

export function compareRuns(baselineDir: string, candidateDir: string): ComparisonResult {
  const baseline = loadRun(baselineDir);
  const candidate = loadRun(candidateDir);
  const bm = baseline.manifest;
  const cm = candidate.manifest;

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
  for (const [path, b, c] of loadPairs) {
    if (JSON.stringify(b) !== JSON.stringify(c)) load.push({ path, baseline: b, candidate: c });
  }

  const configuration: DiffEntry[] = [];
  const bParams = {
    gatewayConcurrencyLimit: bm.parameters.gatewayConcurrencyLimit,
    gatewayConcurrencyConfigured: bm.parameters.gatewayConcurrencyConfigured,
    numResultsRequested: bm.parameters.numResultsRequested,
    recallLimitRequested: bm.parameters.recallLimitRequested,
    sourceId: bm.parameters.sourceId,
  };
  const cParams = {
    gatewayConcurrencyLimit: cm.parameters.gatewayConcurrencyLimit,
    gatewayConcurrencyConfigured: cm.parameters.gatewayConcurrencyConfigured,
    numResultsRequested: cm.parameters.numResultsRequested,
    recallLimitRequested: cm.parameters.recallLimitRequested,
    sourceId: cm.parameters.sourceId,
  };
  deepLeafDiff(bParams, cParams, "parameters", configuration);
  const bSettings = flattenEffectiveSettings(bm, baselineDir);
  const cSettings = flattenEffectiveSettings(cm, candidateDir);
  deepLeafDiff(bSettings, cSettings, "effectiveSettings", configuration);
  const bOverrides = bm.config.overrides.map((item) => ({
    ...item,
    before: normalizedStringForRun(item.before, baselineDir),
    after: normalizedStringForRun(item.after, baselineDir),
  }));
  const cOverrides = cm.config.overrides.map((item) => ({
    ...item,
    before: normalizedStringForRun(item.before, candidateDir),
    after: normalizedStringForRun(item.after, candidateDir),
  }));
  if (JSON.stringify(bOverrides) !== JSON.stringify(cOverrides)) {
    configuration.push({ path: "config.overrides", baseline: bOverrides, candidate: cOverrides });
  }

  const cache: DiffEntry[] = [];
  const bTtl = (bm.config.effectiveSettings as { search?: { cache_ttl_ms?: number } })?.search?.cache_ttl_ms;
  const cTtl = (cm.config.effectiveSettings as { search?: { cache_ttl_ms?: number } })?.search?.cache_ttl_ms;
  if (bTtl !== cTtl) cache.push({ path: "effectiveSettings.search.cache_ttl_ms", baseline: bTtl, candidate: cTtl });
  const bCacheOverride = bm.config.overrides.find((o) => o.path === "search.cache_ttl_ms");
  const cCacheOverride = cm.config.overrides.find((o) => o.path === "search.cache_ttl_ms");
  if (JSON.stringify(bCacheOverride) !== JSON.stringify(cCacheOverride)) {
    cache.push({ path: "config.overrides.search.cache_ttl_ms", baseline: bCacheOverride ?? null, candidate: cCacheOverride ?? null });
  }
  if (baseline.summary.overall.cacheHitRate.rate !== candidate.summary.overall.cacheHitRate.rate) {
    cache.push({
      path: "summary.overall.cacheHitRate.rate",
      baseline: baseline.summary.overall.cacheHitRate.rate,
      candidate: candidate.summary.overall.cacheHitRate.rate,
    });
  }

  const sourceAvailability = collectSourceAvailabilityDiff(bm, cm);
  const reasons: string[] = [];
  if (load.length > 0) reasons.push("负载或测量边界存在差异");
  if (configuration.length > 0) reasons.push("配置存在差异");
  if (cache.length > 0) reasons.push("缓存配置或命中率存在差异");
  if (sourceAvailability.length > 0) reasons.push("源可用性或依赖状态存在差异");
  if (bm.status !== "completed" || cm.status !== "completed") reasons.push("至少一侧运行未完成");
  if (baseline.summary.sampleCounts.completed !== candidate.summary.sampleCounts.completed) {
    reasons.push("完成样本数不同");
  }

  const warnings: string[] = [];
  if (load.length > 0) warnings.push("负载或测量边界不一致，不能直接比较性能。");
  if (configuration.length > 0) warnings.push("配置不一致，比较前需先核对配置覆盖项。");
  if (cache.length > 0) warnings.push("缓存配置或缓存命中率不一致，定量结果不可直接对照。");
  if (sourceAvailability.length > 0) warnings.push("源可用性或依赖状态不一致（可能由引擎失效/缺密钥/扩展变化导致）。");
  if (bm.status !== "completed" || cm.status !== "completed") warnings.push("运行状态不是 completed，存在缺失样本，比较仅供参考。");

  const bAvgWall = baseline.summary.overall.latency.wallMs.avg;
  const cAvgWall = candidate.summary.overall.latency.wallMs.avg;
  const faster = bAvgWall !== null && cAvgWall !== null && cAvgWall < bAvgWall - 0.0001;
  const candidateResultWorse =
    (baseline.summary.overall.successRate.rate ?? 1) > (candidate.summary.overall.successRate.rate ?? 1) ||
    (baseline.summary.overall.realtimeUpstreamResultRate.rate ?? 1) >
      (candidate.summary.overall.realtimeUpstreamResultRate.rate ?? 1) ||
    (baseline.summary.overall.finalNonEmptyRate.rate ?? 1) > (candidate.summary.overall.finalNonEmptyRate.rate ?? 1) ||
    (candidate.summary.overall.degradedRate.rate ?? 0) > (baseline.summary.overall.degradedRate.rate ?? 0) ||
    (candidate.summary.overall.timeoutRate.rate ?? 0) > (baseline.summary.overall.timeoutRate.rate ?? 0) ||
    (candidate.summary.overall.rateLimitRate.rate ?? 0) > (baseline.summary.overall.rateLimitRate.rate ?? 0) ||
    (candidate.summary.overall.incompleteRate.rate ?? 0) > (baseline.summary.overall.incompleteRate.rate ?? 0);
  if (faster && candidateResultWorse) {
    warnings.push(
      "候选耗时更低但成功率/实时上游结果率/最终非空率下降或超时、限流、降级增加；不能解释为性能提升（引擎失效导致的快速空返回不等于性能提升）。",
    );
  } else if (candidateResultWorse) {
    warnings.push("候选结果率/成功率下降或失败/降级增加，需先核对源可用性与错误分布，不能只看耗时。");
  }

  const comparable = reasons.length === 0;
  const conclusion = comparable
    ? "负载、配置、缓存与源可用性未发现差异；可按本报告所列指标对照，但非空率不能代替相关性/时效性，且性能差异不构成因果结论。"
    : "存在差异，不能直接得出性能提升或回退结论；请先核对上述差异，且不得将引擎失效导致的快速空返回解释为性能提升。";
  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    baseline: { runDir: baselineDir, runId: bm.runId, status: bm.status, boundary: bm.measurementBoundary },
    candidate: { runDir: candidateDir, runId: cm.runId, status: cm.status, boundary: cm.measurementBoundary },
    sampleCounts: { baseline: baseline.summary.sampleCounts, candidate: candidate.summary.sampleCounts },
    differences: { load, configuration, cache, sourceAvailability },
    comparability: { comparable, reasons },
    metricDeltas: collectMetricDeltas(baseline.summary, candidate.summary),
    warnings,
    conclusion,
  };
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

export function renderComparisonMarkdown(result: ComparisonResult): string {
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
    ["缓存差异", result.differences.cache],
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
    "overall.cacheHitRate",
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
    "overall.latency.generalWaitMs.avg",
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
  const report = renderReport(manifest, summary);
  writeSummary(runDir, summary);
  writeReport(runDir, report);
  return { summary, report };
}

export function writeComparisonOutputs(outDir: string, result: ComparisonResult): { jsonPath: string; markdownPath: string } {
  const jsonPath = join(outDir, "comparison.json");
  const markdownPath = join(outDir, "comparison.md");
  writeJsonAtomic(jsonPath, result);
  writeTextAtomic(markdownPath, renderComparisonMarkdown(result));
  return { jsonPath, markdownPath };
}
