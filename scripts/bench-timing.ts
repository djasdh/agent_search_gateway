/**
 * 搜索耗时打点采集：通过 bench/runtime.ts 的正式运行期工厂装配（内部复用
 * createRuntimeSearchService），随正式运行期一起加载插件、对象注册表与插件缓存，
 * 并采集 SearchMetrics。
 *
 * 用法（仓库根目录）：
 *   set -a; . ~/.config/agent-search/secrets.env; set +a
 *   npx tsx scripts/bench-timing.ts
 *   npx tsx scripts/bench-timing.ts --rounds=20  # 同一服务每轮并发 5 条，共 20 轮
 *   加 --distinct 每轮换词，最多 20 轮。
 *
 * 产物：
 *   - stdout：每次运行的 JSON 行（前缀 RUN）+ 摘要
 *   - /tmp/opencode/search-metrics.jsonl：原始指标
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyOverrides,
  createFormalRuntimeFactory,
  defaultLogger,
  loadBenchSettings,
  type BenchLoadOptions,
} from "../bench/runtime.js";
import { collectSecretStrings, redactString, redactValue } from "../bench/redact.js";
import type {
  SearchRuntimeFactory,
  SearchRuntimeHandle,
  Settings,
} from "../bench/types.js";
import type { SearchMetrics } from "../src/search/service.js";
import { EXTRA_QUERIES, QUERIES } from "../bench/queries.js";

const OUT_DIR = "/tmp/opencode";

type EmbeddingDependency = SearchRuntimeHandle["status"]["dependencies"]["embedding"];

interface TimingArgs {
  roundsArg: string | undefined;
  distinct: boolean;
}

interface TimingContext {
  handle: SearchRuntimeHandle;
  settings: Settings;
  metrics: Map<string, SearchMetrics>;
  outDir: string;
  distinct: boolean;
  secretValues: readonly string[];
}

export interface RunBenchTimingOptions {
  argv?: readonly string[];
  factory?: SearchRuntimeFactory;
  outDir?: string;
  load?: BenchLoadOptions;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function parseTimingArgs(argv: readonly string[]): TimingArgs {
  return {
    roundsArg: argv.find((arg) => arg.startsWith("--rounds=")),
    distinct: argv.includes("--distinct"),
  };
}

function parsePositiveRounds(roundsArg: string): number {
  const rounds = Number(roundsArg.split("=")[1]);
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error("轮数须为正整数");
  return rounds;
}

function assertDistinctRounds(distinct: boolean, rounds: number): void {
  if (distinct && rounds > EXTRA_QUERIES.length + 1) throw new Error("独立查询最多 20 轮");
}

function requestedSemantic(settings: Settings): boolean {
  return settings.embedding.enabled && settings.embedding.model.trim().length > 0;
}

function semanticLabel(embedding: EmbeddingDependency, settings: Settings): string {
  if (!embedding?.enabledActual) return "关闭";
  return `${embedding.provider ?? settings.embedding.provider}:${embedding.model ?? settings.embedding.model}`;
}

function printSemanticStatus(
  handle: SearchRuntimeHandle,
  settings: Settings,
  secretValues: readonly string[],
): void {
  const embedding = handle.status.dependencies.embedding;
  if (requestedSemantic(settings) && !embedding?.enabledActual) {
    const detail = embedding?.detail ?? "初始化失败";
    throw new Error(redactString(`embedding 探针失败: ${detail}`, secretValues));
  }
  console.log(redactString(
    `语义层=${semanticLabel(embedding, settings)} maxResults=${settings.search.max_results}`,
    secretValues,
  ));
}

function diagnosticReporter(secretValues: readonly string[]): (message: string) => void {
  const seen = new Set<string>();
  return (message) => {
    const safe = redactString(message, secretValues);
    if (seen.has(safe)) return;
    seen.add(safe);
    console.error(safe);
  };
}

function reportRuntimeDiagnostics(
  handle: SearchRuntimeHandle,
  secretValues: readonly string[],
): void {
  const report = diagnosticReporter(secretValues);
  const warnings = handle.status.warnings;
  for (const warning of warnings) report(warning);
  for (const item of handle.status.dependencies.extensions?.errors ?? []) {
    if (warnings.some((warning) => warning.includes(item.error))) continue;
    report(`扩展 ${item.id} 加载失败：${item.error}`);
  }
}

async function runRoundSlot(
  ctx: TimingContext,
  roundIndex: number,
  slot: number,
): Promise<Record<string, unknown>> {
  const column = (roundIndex + slot) % QUERIES.length;
  const { id, ...params } = QUERIES[column]!;
  if (ctx.distinct && roundIndex > 0) params.query = EXTRA_QUERIES[roundIndex - 1]![column]!;
  const started = performance.now();
  const result = await ctx.handle.search({ ...params, numResults: ctx.settings.search.max_results })
    .catch(() => ({ ok: false as const, code: "exception" }));
  const wallMs = performance.now() - started;
  return {
    round: roundIndex + 1,
    slot,
    id,
    ok: result.ok,
    code: result.ok ? undefined : result.code,
    wallMs,
    ...ctx.metrics.get(params.query),
  };
}

async function runRounds(ctx: TimingContext, roundsArg: string): Promise<void> {
  const rounds = parsePositiveRounds(roundsArg);
  assertDistinctRounds(ctx.distinct, rounds);
  const out = join(ctx.outDir, `search-rounds-${Date.now()}.jsonl`);
  console.log(redactString(`并发槽=${ctx.settings.search.max_concurrent} 输出=${out}`, ctx.secretValues));
  for (let i = 0; i < rounds; i++) {
    ctx.metrics.clear();
    const started = performance.now();
    const rows = await Promise.all(QUERIES.map((_, slot) => runRoundSlot(ctx, i, slot)));
    const roundMs = performance.now() - started;
    const serialized = rows.map((row) =>
      JSON.stringify(redactValue({ ...row, roundMs }, { secretValues: ctx.secretValues })) + "\n",
    ).join("");
    appendFileSync(out, serialized);
    console.log(redactString(
      `第 ${i + 1} 轮 ${round(roundMs)} ms，成功 ${rows.filter((row) => row.ok).length}/${rows.length}`,
      ctx.secretValues,
    ));
  }
}

async function runSingle(ctx: TimingContext): Promise<void> {
  const lines: string[] = [];
  for (const spec of QUERIES) {
    ctx.metrics.clear();
    await ctx.handle.search({
      query: spec.query,
      language: spec.language,
      categories: spec.categories,
      numResults: ctx.settings.search.max_results,
    });
    const captured = ctx.metrics.get(spec.query);
    if (captured) {
      const safe = redactValue({ label: "run", ...captured }, { secretValues: ctx.secretValues });
      lines.push(`RUN ${JSON.stringify(safe)}`);
    }
  }
  const outJsonl = join(ctx.outDir, "search-metrics.jsonl");
  writeFileSync(outJsonl, lines.join("\n") + "\n");
  for (const line of lines) console.log(line);
  console.log(redactString(`\nwrote ${outJsonl} (${lines.length} runs)`, ctx.secretValues));
}

function redactedError(error: Error, secretValues: readonly string[]): Error {
  const cause = error.cause === undefined ? undefined : { cause: redactError(error.cause, secretValues) };
  const safe = new Error(redactString(error.message, secretValues), cause);
  safe.name = redactString(error.name, secretValues);
  if (error.stack !== undefined) safe.stack = redactString(error.stack, secretValues);
  return safe;
}

function redactError(error: unknown, secretValues: readonly string[]): unknown {
  if (error instanceof Error) return redactedError(error, secretValues);
  if (typeof error === "string") return redactString(error, secretValues);
  return redactValue(error, { secretValues });
}

async function executeTiming(ctx: TimingContext, args: TimingArgs): Promise<void> {
  if (args.roundsArg !== undefined) await runRounds(ctx, args.roundsArg);
  else await runSingle(ctx);
}

async function closeTimingRuntime(
  handle: SearchRuntimeHandle | undefined,
  logger: ReturnType<typeof defaultLogger>,
  secretValues: readonly string[],
): Promise<void> {
  try {
    try {
      if (handle) await handle.close();
    } finally {
      logger.close();
    }
  } catch (error) {
    throw redactError(error, secretValues);
  }
}

export async function runBenchTiming(options: RunBenchTimingOptions = {}): Promise<void> {
  const outDir = options.outDir ?? OUT_DIR;
  mkdirSync(outDir, { recursive: true });
  const metrics = new Map<string, SearchMetrics>();
  const loaded = loadBenchSettings(options.load);
  const secretValues = collectSecretStrings(loaded.secrets);
  const { settings, applied } = applyOverrides(loaded.settings, {});
  const factory = options.factory ?? createFormalRuntimeFactory();
  const logger = defaultLogger();
  const args = parseTimingArgs(options.argv ?? process.argv);
  let handle: SearchRuntimeHandle | undefined;
  try {
    handle = await factory.create({
      loaded,
      settings,
      secrets: loaded.secrets,
      overrides: applied,
      logger,
      metricsSink: (record) => metrics.set(record.query, record),
      runDir: outDir,
    });
    reportRuntimeDiagnostics(handle, secretValues);
    printSemanticStatus(handle, settings, secretValues);
    const ctx: TimingContext = {
      handle,
      settings,
      metrics,
      outDir,
      distinct: args.distinct,
      secretValues,
    };
    await executeTiming(ctx, args);
  } catch (error) {
    throw redactError(error, secretValues);
  } finally {
    await closeTimingRuntime(handle, logger, secretValues);
  }
}

const isMain = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href === import.meta.url
  : false;

if (isMain) {
  void runBenchTiming().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
