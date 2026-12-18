/** 人工可读报告（Markdown）：T-08 清单摘要 + T-09 统计口径与分组。 */

import type { RunManifest } from "./types.js";
import type { NumericStats, RateStat, RequestGroupStats, RunSummary, SourceStats } from "./stats.js";

function fmtNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "N/A";
  return value.toFixed(digits);
}

function fmtPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "N/A";
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtRate(stat: RateStat): string {
  if (stat.denominator === 0) return "N/A（分母为 0）";
  return `${fmtPct(stat.rate)} (${stat.numerator}/${stat.denominator})`;
}

function escapeCell(value: unknown): string {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function table(headers: string[], rows: Array<Array<unknown>>): string[] {
  const lines: string[] = [];
  lines.push(`| ${headers.map(escapeCell).join(" | ")} |`);
  lines.push(`| ${headers.map(() => "---").join(" | ")} |`);
  for (const row of rows) lines.push(`| ${row.map(escapeCell).join(" | ")} |`);
  return lines;
}

function statsRow(label: string, stats: NumericStats): unknown[] {
  return [
    label,
    stats.count,
    stats.missingCount,
    fmtNumber(stats.avg),
    fmtNumber(stats.median),
    fmtNumber(stats.p90),
    fmtNumber(stats.p95),
    fmtNumber(stats.p99),
    fmtNumber(stats.max),
  ];
}

function formatCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (entries.length === 0) return "—";
  return entries.map(([key, value]) => `${key}=${value}`).join(", ");
}

function groupOverviewRow(label: string, stats: RequestGroupStats): unknown[] {
  const wall = stats.latency.wallMs;
  return [
    label,
    stats.sampleCount,
    fmtRate(stats.successRate),
    fmtRate(stats.realtimeUpstreamResultRate),
    fmtRate(stats.finalNonEmptyRate),
    fmtRate(stats.fullQuotaRate),
    fmtRate(stats.timeoutRate),
    fmtRate(stats.rateLimitRate),
    fmtRate(stats.degradedRate),
    fmtRate(stats.cancelRate),
    fmtNumber(wall.avg),
    fmtNumber(wall.median),
    fmtNumber(wall.p95),
    fmtNumber(wall.max),
    fmtNumber(stats.throughput.requestsPerSecond, 3),
    stats.missingMetrics.join(", ") || "—",
  ];
}

function sourceRow(stats: SourceStats): unknown[] {
  const contribution = stats.contribution.known
    ? `独立=${stats.contribution.independentTotal} / 共享=${stats.contribution.sharedTotal}`
    : `独立未知（缺 ${stats.contribution.missingCount}）`;
  return [
    stats.group,
    stats.sampleCount,
    stats.requestCount,
    stats.plannedCount,
    stats.calledCount,
    stats.successCount,
    stats.emptyCount,
    stats.failedCount,
    stats.timeoutCount,
    stats.cancelledCount,
    stats.skippedCount,
    stats.notTriggeredCount,
    stats.rateLimitedCount,
    stats.quotaExhaustedCount,
    fmtNumber(stats.callMs.avg),
    fmtNumber(stats.callMs.median),
    fmtNumber(stats.callMs.p95),
    fmtNumber(stats.callMs.max),
    fmtNumber(stats.queueMs.avg),
    fmtNumber(stats.rawCount.avg),
    fmtNumber(stats.cleanedCount.avg),
    contribution,
    formatCounts(stats.errorKinds),
    stats.missingMetrics.join(", ") || "—",
  ];
}

type RuntimeDependencies = RunManifest["runtime"]["dependencies"];

function formatCodeVersion(manifest: RunManifest): string {
  const cv = manifest.codeVersion;
  const branch = cv.gitBranch ? `@${cv.gitBranch}` : "";
  return (
    `package=${cv.packageVersion} gateway=${cv.gatewayVersion ?? "unknown"} ` +
    `git=${cv.gitCommit ?? "unknown"}${branch} dirty=${String(cv.gitDirty)}`
  );
}

function formatTestTime(manifest: RunManifest): string {
  const finished = manifest.testTime.finishedAt ? ` → ${manifest.testTime.finishedAt}` : "";
  return `${manifest.testTime.startedAt}${finished} (${manifest.testTime.timezone})`;
}

function appendManifestSection(lines: string[], manifest: RunManifest): void {
  lines.push(`# 搜索性能与观测报告：${manifest.runId}`);
  lines.push("");
  lines.push("## 运行清单摘要");
  lines.push("");
  lines.push(`- 状态：**${manifest.status}**　·　运行 ID：\`${manifest.runId}\`　·　工厂：\`${manifest.factoryId}\``);
  lines.push(`- 测量边界：**${manifest.measurementBoundary}**（单源=直接调用单个源，服务层=createSearchService，MCP/CLI=端到端调用）`);
  lines.push(
    `- 数据集：\`${manifest.dataset.version}\`　摘要：\`${manifest.dataset.digest}\`　` +
      `${manifest.dataset.rounds} 轮 × ${manifest.dataset.queriesPerRound} 条 = ${manifest.dataset.totalQueries} 条`,
  );
  lines.push(
    `- 并发：每轮提交并发=${manifest.parameters.submitConcurrency}，网关并发上限=${manifest.parameters.gatewayConcurrencyLimit}` +
      `（配置值 ${manifest.parameters.gatewayConcurrencyConfigured}）`,
  );
  lines.push(`- 代码版本：${formatCodeVersion(manifest)}`);
  lines.push(`- 测试时间：${formatTestTime(manifest)}`);
  lines.push(`- 配置：\`${manifest.config.configPath}\` / 密钥文件：\`${manifest.config.secretsPath}\`　工作目录：\`${manifest.config.workingDirectory}\``);
  lines.push(`- 配置摘要：\`${manifest.config.configDigest}\`　·　脱敏策略版本：${manifest.redaction.policyVersion}`);
  if (manifest.resumeInfo) {
    lines.push(
      `- 断点续跑：第 ${manifest.resumeInfo.attempts} 次尝试，上一状态 ${manifest.resumeInfo.previousStatus}，续跑时间 ${manifest.resumeInfo.resumedAt}`,
    );
  }
  if (manifest.lastError) lines.push(`- 最近错误：${manifest.lastError}`);
  lines.push("");
}

function appendSampleSection(lines: string[], summary: RunSummary): void {
  lines.push("## 样本与吞吐");
  lines.push("");
  const sc = summary.sampleCounts;
  lines.push(`- 计划样本：${sc.planned}　已完成/已记录：${sc.completed}　缺失：${sc.missing}　未完成：${sc.unfinished}`);
  if (sc.missingRequestIds.length > 0) {
    lines.push(`- 缺失样本 ID（${sc.missingRequestIds.length}）：${sc.missingRequestIds.map((id) => `\`${id}\``).join(", ")}`);
  }
  lines.push(
    `- 吞吐量：${fmtNumber(summary.overall.throughput.requestsPerSecond, 3)} req/s` +
      `（已完成 ${summary.overall.throughput.completed} / 墙钟跨度 ${fmtNumber(summary.overall.throughput.wallSpanMs)} ms，未完成 ${summary.overall.throughput.unfinishedCount}）`,
  );
  lines.push(`- 分位数算法：${summary.quantileAlgorithm}`);
  lines.push(`- 缺失指标：${summary.missingMetrics.length > 0 ? summary.missingMetrics.join(", ") : "无"}`);
  lines.push("");
}

function appendOverallSection(lines: string[], summary: RunSummary): void {
  lines.push("## 总体指标");
  lines.push("");
  const overall = summary.overall;
  lines.push(
    ...table(
      ["指标", "值"],
      [
        ["接口成功率", fmtRate(overall.successRate)],
        ["实时上游有结果率", fmtRate(overall.realtimeUpstreamResultRate)],
        ["未发起上游数/原因", `${overall.noUpstreamCount} (${formatCounts(overall.noUpstreamReasons)})`],
        ["最终非空率", fmtRate(overall.finalNonEmptyRate)],
        ["满额率", fmtRate(overall.fullQuotaRate)],
        ["超时", fmtRate(overall.timeoutRate)],
        ["限流", fmtRate(overall.rateLimitRate)],
        ["降级/不完整", `${fmtRate(overall.degradedRate)}；不完整 ${fmtRate(overall.incompleteRate)}`],
        ["取消", fmtRate(overall.cancelRate)],
        ["错误码分布", formatCounts(overall.errorCodes)],
        ["结果类型分布", formatCounts(overall.outcomeKinds)],
        ["语义层状态分布", formatCounts(overall.semanticStatusCounts)],
      ],
    ),
  );
  lines.push("");
  lines.push("注：非空率不能代替相关性或新闻时效性评价；质量评价沿用 `eval/run_eval.py`（hit-rate/precision）。");
  lines.push("");
}

function appendLatencySection(lines: string[], summary: RunSummary): void {
  lines.push("### 延迟与阶段（ms）");
  lines.push("");
  const overall = summary.overall;
  lines.push(
    ...table(
      ["阶段", "样本", "缺失", "平均", "中位数", "P90", "P95", "P99", "最大"],
      [
        statsRow("墙钟 wallMs", overall.latency.wallMs),
        statsRow("totalMs", overall.latency.totalMs),
        statsRow("preMs", overall.latency.preMs),
        statsRow("排队 queueMs", overall.latency.queueMs),
        statsRow("上游 upstreamMs", overall.latency.upstreamMs),
        statsRow("本地过滤/重排 localMs", overall.latency.localMs),
        statsRow("合并 mergeMs", overall.latency.mergeMs),
        statsRow("渲染 renderMs", overall.latency.renderMs),
        statsRow("残差 residualMs", overall.latency.residualMs),
        statsRow("路由 routeMs", overall.latency.routeMs),
        statsRow("过滤 filterMs", overall.latency.filterMs),
        statsRow("融合 fusionMs", overall.latency.fusionMs),
        statsRow("语义 semanticMs", overall.latency.semanticMs),
        statsRow("源累计工作量 upstreamWorkMs", overall.latency.upstreamWorkMs),
        statsRow("源并集跨度 upstreamSpanMs", overall.latency.upstreamSpanMs),
        statsRow("关键路径 wallMs", overall.latency.criticalPathWallMs),
      ],
    ),
  );
  lines.push("");
}

function appendCategorySection(lines: string[], summary: RunSummary): void {
  lines.push("## 按类别分组");
  lines.push("");
  lines.push(
    ...table(
      [
        "类别", "样本", "成功率", "实时上游有结果率", "最终非空率", "满额率",
        "超时", "限流", "降级", "取消", "平均墙钟", "中位墙钟", "P95墙钟", "最大墙钟", "吞吐 req/s", "缺失指标",
      ],
      Object.values(summary.byCategory).map((stats) => groupOverviewRow(stats.group, stats)),
    ),
  );
  lines.push("");
}

function appendSourceSection(lines: string[], summary: RunSummary): void {
  lines.push("## 按源分组");
  lines.push("");
  lines.push(
    ...table(
      [
        "源", "观测", "请求", "计划", "实际调用", "成功", "空", "失败", "超时", "取消", "跳过", "未触发",
        "限流", "额度耗尽", "调用均值", "调用中位", "调用P95", "调用最大", "排队均值",
        "原始均值", "清洗均值", "独立贡献/共享", "错误类型", "缺失指标",
      ],
      Object.values(summary.bySource).map(sourceRow),
    ),
  );
  lines.push("");
}

function appendBatchSection(lines: string[], summary: RunSummary): void {
  lines.push("## 按批次分组");
  lines.push("");
  lines.push(
    ...table(
      [
        "批次", "源", "观测", "请求", "计划", "实际调用", "成功", "空", "失败", "超时", "取消", "跳过", "未触发",
        "限流", "额度耗尽", "调用均值", "调用中位", "调用P95", "调用最大", "排队均值",
        "原始均值", "清洗均值", "独立贡献/共享", "错误类型", "缺失指标",
      ],
      Object.values(summary.byBatch).map((stats) => [stats.group, stats.sourceIds.join(","), ...sourceRow(stats).slice(1)]),
    ),
  );
  lines.push("");
}

function appendCriticalPathSection(lines: string[], cp: RunSummary["criticalPathSummary"]): void {
  lines.push("## 关键路径（T-04）");
  lines.push("");
  lines.push(
    `- 来源：metrics=${cp.metricsOriginCount}，单源=${cp.singleOriginCount}，缺失=${cp.missingOriginCount}` +
      `　·　检测到并发重叠请求数：${cp.overlapDetectedCount}　·　源时间区间数：${cp.sourceIntervalCount}`,
  );
  lines.push("- 口径：墙钟耗时、源调用累计工作量（upstreamWorkMs）与关键路径分别统计；并行源耗时不相加作为端到端耗时；子阶段不重复计入上游等待。");
  lines.push(
    `- 批次依赖：有批次记录请求 ${cp.batchTimeline.recordsWithBatches}，多批次 ${cp.batchTimeline.multiBatchRecords}，` +
      `顺序批次 ${cp.batchTimeline.sequentialBatchRecords}，重叠批次 ${cp.batchTimeline.overlappingBatchRecords}，` +
      `缺少时间区间 ${cp.batchTimeline.unknownBatchOrderRecords}`,
  );
  if (cp.missingMetrics.length > 0) lines.push(`- 关键路径缺失指标：${cp.missingMetrics.join(", ")}`);
  lines.push(`- 阻塞阶段分布：${formatCounts(cp.blockingStageCounts)}`);
  lines.push(`- 阻塞源分布：${formatCounts(cp.blockingSourceCounts)}`);
  lines.push("");
  lines.push(
    ...table(
      ["指标", "样本", "缺失", "平均", "中位数", "P90", "P95", "P99", "最大"],
      [
        statsRow("墙钟 wallMs", cp.wallMs),
        statsRow("源累计工作量 upstreamWorkMs", cp.upstreamWorkMs),
        statsRow("源并集跨度 upstreamSpanMs", cp.upstreamSpanMs),
        statsRow("全局排队 globalQueueMs", cp.globalQueueMs),
        statsRow("并发峰值 concurrencyPeak", cp.concurrencyPeak),
      ],
    ),
  );
  lines.push("");
  if (Object.keys(cp.stageStats).length > 0) {
    lines.push("### 顶层阶段耗时（ms）");
    lines.push("");
    lines.push(
      ...table(
        ["阶段", "样本", "缺失", "平均", "中位数", "P90", "P95", "P99", "最大"],
        Object.entries(cp.stageStats).map(([stage, stats]) => statsRow(stage, stats)),
      ),
    );
    lines.push("");
  }
}

function appendOverridesSection(lines: string[], manifest: RunManifest): void {
  if (manifest.config.overrides.length === 0) {
    lines.push("- 配置覆盖项：无（沿用本地生效配置）");
    return;
  }
  lines.push(
    ...table(
      ["路径", "请求", "已应用", "原值", "新值", "说明"],
      manifest.config.overrides.map((item) => [
        item.path,
        item.requested,
        item.applied,
        JSON.stringify(item.before),
        JSON.stringify(item.after),
        item.note ?? "",
      ]),
    ),
  );
}

function appendWarningsAndEnabledSources(lines: string[], manifest: RunManifest): void {
  if (manifest.config.warnings.length > 0 || manifest.runtime.warnings.length > 0) {
    lines.push("- 配置/运行警告：");
    for (const warning of [...manifest.config.warnings, ...manifest.runtime.warnings]) {
      lines.push(`  - ${warning}`);
    }
  }
  lines.push(`- 启用源（${manifest.runtime.enabledSourceIds.length}）：${manifest.runtime.enabledSourceIds.join(", ") || "—"}`);
}

function appendRuntimeSourcesTable(lines: string[], manifest: RunManifest): void {
  lines.push(
    ...table(
      ["源", "组", "启用", "可用", "路由", "来源"],
      manifest.runtime.sources.map((source) => [
        source.id,
        source.group,
        String(source.enabled),
        String(source.available),
        (source.routing ?? []).join(",") || "—",
        source.origin ?? "—",
      ]),
    ),
  );
}

function searxngDependencyRow(dep: RuntimeDependencies): unknown[] {
  return [
    "searxng",
    `configured=${dep.searxng?.configured ?? "N/A"} url=${dep.searxng?.url ?? "—"} probed=${dep.searxng?.probed ?? "N/A"}`,
  ];
}

function searchDependencyRow(dep: RuntimeDependencies): unknown[] {
  return [
    "search",
    `max_results=${dep.search?.maxResults ?? "—"} cap=${dep.search?.maxResultsCap ?? "—"} ` +
      `max_concurrent=${dep.search?.maxConcurrent ?? "—"}`,
  ];
}

type EmbeddingDependency = NonNullable<RuntimeDependencies["embedding"]>;
type ExtensionsDependency = NonNullable<RuntimeDependencies["extensions"]>;

function embeddingDetailSuffix(embedding: EmbeddingDependency): string {
  if (embedding.detail) return ` detail=${embedding.detail}`;
  return "";
}

function embeddingSummary(embedding: EmbeddingDependency): string {
  return (
    `requested=${embedding.enabledRequested ?? "—"} actual=${embedding.enabledActual ?? "—"} ` +
    `model=${embedding.model ?? "—"} probed=${embedding.probed ?? "—"} ok=${embedding.probeOk ?? "—"}` +
    embeddingDetailSuffix(embedding)
  );
}

function embeddingDependencyRow(dep: RuntimeDependencies): unknown[] {
  const embedding = dep.embedding;
  if (!embedding) return ["embedding", "requested=— actual=— model=— probed=— ok=—"];
  return ["embedding", embeddingSummary(embedding)];
}

function extensionsSummary(extensions: ExtensionsDependency): string {
  const suffix = extensions.errors.length
    ? ` (${extensions.errors.map((e) => `${e.id}: ${e.error}`).join("; ")})`
    : "";
  return (
    `fetch=${extensions.loadedFetch ?? "—"} engines=${extensions.loadedEngines ?? "—"} ` +
    `errors=${extensions.errors.length}${suffix}`
  );
}

function extensionsDependencyRow(dep: RuntimeDependencies): unknown[] {
  const extensions = dep.extensions;
  if (!extensions) return ["extensions", "fetch=— engines=— errors=0"];
  return ["extensions", extensionsSummary(extensions)];
}

function secretsDependencyRow(dep: RuntimeDependencies): unknown[] {
  const secrets = dep.secretsConfigured ?? [];
  return [
    "secrets",
    secrets.map((item) => `${item.path}=${item.configured ? "已配置" : "空"}`).join(", ") || "—",
  ];
}

function dependencyRows(dep: RuntimeDependencies): unknown[][] {
  return [
    searxngDependencyRow(dep),
    searchDependencyRow(dep),
    embeddingDependencyRow(dep),
    extensionsDependencyRow(dep),
    secretsDependencyRow(dep),
  ];
}

function appendDependenciesTable(lines: string[], manifest: RunManifest): void {
  lines.push(...table(["依赖", "状态"], dependencyRows(manifest.runtime.dependencies)));
}

function appendConfigSection(lines: string[], manifest: RunManifest): void {
  lines.push("## 配置覆盖与依赖状态");
  lines.push("");
  appendOverridesSection(lines, manifest);
  lines.push("");
  appendWarningsAndEnabledSources(lines, manifest);
  lines.push("");
  appendRuntimeSourcesTable(lines, manifest);
  lines.push("");
  appendDependenciesTable(lines, manifest);
  lines.push("");
}

function appendRedactionSection(lines: string[], manifest: RunManifest): void {
  lines.push("## 脱敏说明");
  lines.push("");
  for (const note of manifest.redaction.notes) lines.push(`- ${note}`);
  lines.push("");
}

export function renderReport(manifest: RunManifest, summary: RunSummary): string {
  const lines: string[] = [];
  appendManifestSection(lines, manifest);
  appendSampleSection(lines, summary);
  appendOverallSection(lines, summary);
  appendLatencySection(lines, summary);
  appendCategorySection(lines, summary);
  appendSourceSection(lines, summary);
  appendBatchSection(lines, summary);
  appendCriticalPathSection(lines, summary.criticalPathSummary);
  appendConfigSection(lines, manifest);
  appendRedactionSection(lines, manifest);
  return `${lines.join("\n")}\n`;
}
