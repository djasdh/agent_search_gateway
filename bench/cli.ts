#!/usr/bin/env node
/**
 * 测试设施命令行入口：
 *   npx tsx bench/cli.ts run --out <dir> [--rounds=20] [--embedding=disable] ...
 *   npx tsx bench/cli.ts matrix --out <dir> [--concurrency=2,3,5]
 *   npx tsx bench/cli.ts single --source <id> --query <text> [--out <dir>]
 *   npx tsx bench/cli.ts compare --baseline <dir> --candidate <dir> [--out <dir>]
 *   npx tsx bench/cli.ts report --run <dir>
 */

import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runBenchmark, runConcurrencyMatrix, runSingleSource } from "./runner.js";
import { compareRuns, regenerateRunReport, renderComparisonMarkdown, writeComparisonOutputs } from "./compare.js";
import { generateRunId } from "./util.js";
import type { BenchOverrides, RunManifest } from "./types.js";

const USAGE = `用法：
  bench/cli.ts run      --out <dir> [--rounds=20] [--embedding=inherit|enable|disable]
                        [--concurrency=<n>] [--num-results=<n>] [--recall-limit=<n>]
                        [--config=<gateway.yaml>] [--secrets=<secrets.yaml>] [--resume]
  bench/cli.ts matrix   --out <dir> [--concurrency=2,3,5] [--rounds=20] [其他 run 选项]
  bench/cli.ts single   --source <源标识> --query <关键词> [--out <dir>] [--language=<code>] [--categories=<a,b>]
                        [--num-results=<n>] [--recall-limit=<n>] [--config=...] [--secrets=...]
  bench/cli.ts compare  --baseline <dir> --candidate <dir> [--out <dir>]
  bench/cli.ts report   --run <dir>

说明：默认复用正式 gateway.yaml/secrets.yaml 加载链；--embedding 等覆盖项会写入运行清单。
真实联网调用必须显式执行；自动化测试使用注入工厂/fetch stub，不消耗商业额度。`;

interface ParsedArgs {
  values: Map<string, string>;
  flags: Set<string>;
  positionals: string[];
}

const BOOLEAN_FLAGS = new Set(["resume", "help", "h"]);

interface OptionToken {
  key: string;
  value?: string;
}

function splitOptionToken(arg: string): OptionToken {
  const eq = arg.indexOf("=");
  if (eq < 0) return { key: arg.slice(2) };
  return { key: arg.slice(2, eq), value: arg.slice(eq + 1) };
}

function consumeOptionValue(
  argv: string[],
  index: number,
  token: OptionToken,
): { value: string; nextIndex: number } {
  if (token.value !== undefined) return { value: token.value, nextIndex: index + 1 };
  const next = argv[index + 1];
  if (next === undefined) throw new Error(`参数 --${token.key} 缺少值`);
  return { value: next, nextIndex: index + 2 };
}

function parseOptionAt(
  argv: string[],
  index: number,
  values: Map<string, string>,
  flags: Set<string>,
): number {
  const token = splitOptionToken(argv[index]!);
  if (BOOLEAN_FLAGS.has(token.key)) {
    if (token.value !== undefined) throw new Error(`参数 --${token.key} 不接受值`);
    flags.add(token.key);
    return index + 1;
  }
  const consumed = consumeOptionValue(argv, index, token);
  values.set(token.key, consumed.value);
  return consumed.nextIndex;
}

function parseArgv(argv: string[]): ParsedArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      index += 1;
      continue;
    }
    index = parseOptionAt(argv, index, values, flags);
  }
  return { values, flags, positionals };
}

function parseIntArg(values: Map<string, string>, key: string, fallback?: number): number | undefined {
  const raw = values.get(key);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`--${key} 必须为非负整数，收到 ${raw}`);
  return Number(raw);
}

const EMBEDDING_MODES = new Set(["inherit", "enable", "disable"]);

function parseEmbeddingOverride(values: Map<string, string>): BenchOverrides["embedding"] | undefined {
  const raw = values.get("embedding");
  if (raw === undefined) return undefined;
  if (!EMBEDDING_MODES.has(raw)) throw new Error("--embedding 只支持 inherit|enable|disable");
  if (raw === "inherit") return undefined;
  if (raw === "enable") return "enable";
  return "disable";
}

function parseOverrides(values: Map<string, string>, options: { includeConcurrency?: boolean } = {}): BenchOverrides {
  const overrides: BenchOverrides = {};
  const embedding = parseEmbeddingOverride(values);
  if (embedding !== undefined) overrides.embedding = embedding;
  if (options.includeConcurrency !== false) {
    const concurrency = parseIntArg(values, "concurrency");
    if (concurrency !== undefined) overrides.concurrency = concurrency;
  }
  return overrides;
}

function loadOptionsFrom(values: Map<string, string>): { configPath?: string; secretsPath?: string } {
  const out: { configPath?: string; secretsPath?: string } = {};
  const config = values.get("config");
  if (config !== undefined) out.configPath = config;
  const secrets = values.get("secrets");
  if (secrets !== undefined) out.secretsPath = secrets;
  return out;
}

function defaultOutDir(prefix: string): string {
  return join(tmpdir(), "asg-search-bench", `${prefix}-${generateRunId()}`);
}

function setupSignals(): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController();
  let count = 0;
  const onSignal = (signal: NodeJS.Signals) => {
    count += 1;
    if (count === 1) {
      controller.abort(new Error(`收到 ${signal}，完成当前请求后写出断点`));
      console.error(`[bench] 收到 ${signal}，停止提交新请求并保留已完成记录；再次 Ctrl-C 强制退出。`);
    } else {
      process.exit(130);
    }
  };
  const sigint = () => onSignal("SIGINT");
  const sigterm = () => onSignal("SIGTERM");
  process.on("SIGINT", sigint);
  process.on("SIGTERM", sigterm);
  return {
    controller,
    dispose: () => {
      process.off("SIGINT", sigint);
      process.off("SIGTERM", sigterm);
    },
  };
}

function parseRecallLimit(values: Map<string, string>): number | undefined {
  const recallLimit = parseIntArg(values, "recall-limit");
  if (recallLimit === undefined) return undefined;
  if (recallLimit < 1 || recallLimit > 1000) {
    throw new Error("--recall-limit 必须为 1..1000 的整数");
  }
  return recallLimit;
}

function parseConcurrencyLimit(part: string): number {
  const value = Number(part.trim());
  if (!Number.isSafeInteger(value) || value < 1 || value > 16) {
    throw new Error(`--concurrency 列表包含非法并发槽：${part}`);
  }
  return value;
}

function parseConcurrencyLimits(concRaw: string): number[] {
  return concRaw.split(",").map(parseConcurrencyLimit);
}

function runExitCode(status: RunManifest["status"]): number {
  if (status === "interrupted") return 130;
  if (status === "failed") return 1;
  return 0;
}

function matrixExitCode(interrupted: boolean, hasError: boolean): number {
  if (interrupted) return 130;
  if (hasError) return 1;
  return 0;
}

interface SingleOptionalFields {
  language?: string;
  categories?: string;
  safeSearch?: string;
}

function singleOptionalFields(values: Map<string, string>): SingleOptionalFields {
  const fields: SingleOptionalFields = {};
  const language = values.get("language");
  if (language) fields.language = language;
  const categories = values.get("categories");
  if (categories) fields.categories = categories;
  const safeSearch = values.get("safe-search");
  if (safeSearch) fields.safeSearch = safeSearch;
  return fields;
}

function requireSingleSource(values: Map<string, string>): { sourceId: string; query: string } {
  const sourceId = values.get("source");
  const query = values.get("query");
  if (!sourceId || !query) throw new Error("single 需要 --source 与 --query");
  return { sourceId, query };
}

async function runRunCommand(parsed: ParsedArgs, recallLimit: number | undefined): Promise<number> {
  const outDir = resolve(parsed.values.get("out") ?? defaultOutDir("run"));
  const rounds = parseIntArg(parsed.values, "rounds", 20);
  const numResults = parseIntArg(parsed.values, "num-results");
  const signal = setupSignals();
  try {
    const result = await runBenchmark({
      outDir,
      ...(rounds !== undefined ? { rounds } : {}),
      ...(numResults !== undefined ? { numResults } : {}),
      recallLimit,
      overrides: parseOverrides(parsed.values),
      load: loadOptionsFrom(parsed.values),
      resume: parsed.flags.has("resume"),
      signal: signal.controller.signal,
    });
    console.log(
      `[bench] 状态=${result.manifest.status} 边界=${result.manifest.measurementBoundary} ` +
        `完成=${result.summary.sampleCounts.completed}/${result.summary.sampleCounts.planned} ` +
        `缺失=${result.summary.sampleCounts.missing} 目录=${result.runDir}`,
    );
    console.log(`[bench] 报告=${join(result.runDir, "report.md")} 汇总=${join(result.runDir, "summary.json")}`);
    return runExitCode(result.manifest.status);
  } finally {
    signal.dispose();
  }
}

async function runMatrixCommand(parsed: ParsedArgs, recallLimit: number | undefined): Promise<number> {
  const outDir = resolve(parsed.values.get("out") ?? defaultOutDir("matrix"));
  const rounds = parseIntArg(parsed.values, "rounds", 20);
  const numResults = parseIntArg(parsed.values, "num-results");
  const concRaw = parsed.values.get("concurrency") ?? "2,3,5";
  const limits = parseConcurrencyLimits(concRaw);
  const overrides = parseOverrides(parsed.values, { includeConcurrency: false });
  const signal = setupSignals();
  try {
    const result = await runConcurrencyMatrix({
      outDir,
      limits,
      ...(rounds !== undefined ? { rounds } : {}),
      ...(numResults !== undefined ? { numResults } : {}),
      recallLimit,
      overrides,
      load: loadOptionsFrom(parsed.values),
      signal: signal.controller.signal,
    });
    console.log(`[bench] 并发矩阵完成：${result.runs.length} 个子运行；报告=${result.reportPath}`);
    return matrixExitCode(signal.controller.signal.aborted, result.runs.some((r) => r.error));
  } finally {
    signal.dispose();
  }
}

async function runSingleCommand(parsed: ParsedArgs, recallLimit: number | undefined): Promise<number> {
  const { sourceId, query } = requireSingleSource(parsed.values);
  const outDir = resolve(parsed.values.get("out") ?? defaultOutDir("single"));
  const numResults = parseIntArg(parsed.values, "num-results");
  const signal = setupSignals();
  try {
    const result = await runSingleSource({
      outDir,
      sourceId,
      query,
      ...singleOptionalFields(parsed.values),
      ...(numResults !== undefined ? { numResults } : {}),
      recallLimit,
      overrides: parseOverrides(parsed.values),
      load: loadOptionsFrom(parsed.values),
      signal: signal.controller.signal,
    });
    console.log(
      `[bench] 单源 ${result.record.sourceId} 状态=${result.manifest.status} ` +
        `ok=${result.record.ok} 结果=${result.record.finalCount ?? "N/A"} 目录=${result.runDir}`,
    );
    console.log(`[bench] 报告=${join(result.runDir, "report.md")}`);
    return result.record.ok ? 0 : 1;
  } finally {
    signal.dispose();
  }
}

function runCompareCommand(parsed: ParsedArgs): number {
  const baseline = parsed.values.get("baseline");
  const candidate = parsed.values.get("candidate");
  if (!baseline || !candidate) throw new Error("compare 需要 --baseline 与 --candidate");
  const result = compareRuns(resolve(baseline), resolve(candidate));
  const outDirRaw = parsed.values.get("out");
  if (outDirRaw) {
    const outDir = resolve(outDirRaw);
    const paths = writeComparisonOutputs(outDir, result);
    console.log(`[bench] 对比产物：${paths.jsonPath} / ${paths.markdownPath}`);
  } else {
    console.log(renderComparisonMarkdown(result));
  }
  return 0;
}

function runReportCommand(parsed: ParsedArgs): number {
  const runDirRaw = parsed.values.get("run");
  if (!runDirRaw) throw new Error("report 需要 --run <dir>");
  const result = regenerateRunReport(resolve(runDirRaw));
  console.log(
    `[bench] 已重新生成报告：状态=${result.summary.status} 完成=${result.summary.sampleCounts.completed}/${result.summary.sampleCounts.planned}`,
  );
  return 0;
}

function wantsHelp(parsed: ParsedArgs): boolean {
  return parsed.flags.has("help") || parsed.flags.has("h");
}

async function dispatchCommand(command: string, rest: string[]): Promise<number> {
  const parsed = parseArgv(rest);
  if (wantsHelp(parsed)) {
    console.log(USAGE);
    return 0;
  }
  const recallLimit = parseRecallLimit(parsed.values);
  if (command === "run") return runRunCommand(parsed, recallLimit);
  if (command === "matrix") return runMatrixCommand(parsed, recallLimit);
  if (command === "single") return runSingleCommand(parsed, recallLimit);
  if (command === "compare") return runCompareCommand(parsed);
  if (command === "report") return runReportCommand(parsed);
  throw new Error(`未知命令：${command}\n${USAGE}`);
}

function isHelpCommand(
  command: string | undefined,
): command is undefined | "--help" | "-h" | "help" {
  if (!command) return true;
  if (command === "--help") return true;
  if (command === "-h") return true;
  return command === "help";
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  if (isHelpCommand(command)) {
    console.log(USAGE);
    return 0;
  }
  try {
    return await dispatchCommand(command, rest);
  } catch (error) {
    console.error(`[bench] 失败：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

const isMain = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href === import.meta.url : false;
if (isMain) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
