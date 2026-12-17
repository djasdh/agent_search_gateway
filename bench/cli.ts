#!/usr/bin/env node
/**
 * 测试设施命令行入口：
 *   npx tsx bench/cli.ts run --out <dir> [--rounds=20] [--cache=disable] ...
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
import type { BenchOverrides } from "./types.js";

const USAGE = `用法：
  bench/cli.ts run      --out <dir> [--rounds=20] [--cache=inherit|disable] [--embedding=inherit|enable|disable]
                        [--corpus=inherit|temp|disable|path:<file>] [--concurrency=<n>] [--num-results=<n>] [--recall-limit=<n>]
                        [--config=<gateway.yaml>] [--secrets=<secrets.yaml>] [--resume]
  bench/cli.ts matrix   --out <dir> [--concurrency=2,3,5] [--rounds=20] [其他 run 选项]
  bench/cli.ts single   --source <源标识> --query <关键词> [--out <dir>] [--language=<code>] [--categories=<a,b>]
                        [--num-results=<n>] [--recall-limit=<n>] [--config=...] [--secrets=...]
  bench/cli.ts compare  --baseline <dir> --candidate <dir> [--out <dir>]
  bench/cli.ts report   --run <dir>

说明：默认复用正式 gateway.yaml/secrets.yaml 加载链；--cache=disable 等覆盖项会写入运行清单。
真实联网调用必须显式执行；自动化测试使用注入工厂/fetch stub，不消耗商业额度。`;

interface ParsedArgs {
  values: Map<string, string>;
  flags: Set<string>;
  positionals: string[];
}

const BOOLEAN_FLAGS = new Set(["resume", "help", "h"]);

function parseArgv(argv: string[]): ParsedArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const rawKey = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (BOOLEAN_FLAGS.has(rawKey)) {
      if (eq >= 0) throw new Error(`参数 --${rawKey} 不接受值`);
      flags.add(rawKey);
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined) throw new Error(`参数 --${rawKey} 缺少值`);
    values.set(rawKey, value);
  }
  return { values, flags, positionals };
}

function parseIntArg(values: Map<string, string>, key: string, fallback?: number): number | undefined {
  const raw = values.get(key);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`--${key} 必须为非负整数，收到 ${raw}`);
  return Number(raw);
}

function parseOverrides(values: Map<string, string>, options: { includeConcurrency?: boolean } = {}): BenchOverrides {
  const overrides: BenchOverrides = {};
  const cache = values.get("cache");
  if (cache !== undefined) {
    if (cache !== "inherit" && cache !== "disable") throw new Error("--cache 只支持 inherit|disable");
    if (cache === "disable") overrides.cache = cache;
  }
  const embedding = values.get("embedding");
  if (embedding !== undefined) {
    if (embedding !== "inherit" && embedding !== "enable" && embedding !== "disable") {
      throw new Error("--embedding 只支持 inherit|enable|disable");
    }
    if (embedding !== "inherit") overrides.embedding = embedding;
  }
  const corpus = values.get("corpus");
  if (corpus !== undefined) {
    if (corpus === "inherit") {
      /* 不覆盖 */
    } else if (corpus === "temp" || corpus === "disable") {
      overrides.corpus = corpus;
    } else if (corpus.startsWith("path:") && corpus.length > 5) {
      overrides.corpus = { path: corpus.slice(5) };
    } else {
      throw new Error("--corpus 只支持 inherit|temp|disable|path:<file>");
    }
  }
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

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return 0;
  }
  try {
    const parsed = parseArgv(rest);
    if (parsed.flags.has("help") || parsed.flags.has("h")) {
      console.log(USAGE);
      return 0;
    }
    const recallLimit = parseIntArg(parsed.values, "recall-limit");
    if (recallLimit !== undefined && (recallLimit < 1 || recallLimit > 1000)) {
      throw new Error("--recall-limit 必须为 1..1000 的整数");
    }
    if (command === "run") {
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
        return result.manifest.status === "interrupted" ? 130 : result.manifest.status === "failed" ? 1 : 0;
      } finally {
        signal.dispose();
      }
    }
    if (command === "matrix") {
      const outDir = resolve(parsed.values.get("out") ?? defaultOutDir("matrix"));
      const rounds = parseIntArg(parsed.values, "rounds", 20);
      const numResults = parseIntArg(parsed.values, "num-results");
      const concRaw = parsed.values.get("concurrency") ?? "2,3,5";
      const limits = concRaw.split(",").map((part) => {
        const value = Number(part.trim());
        if (!Number.isSafeInteger(value) || value < 1 || value > 16) {
          throw new Error(`--concurrency 列表包含非法并发槽：${part}`);
        }
        return value;
      });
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
        const interrupted = signal.controller.signal.aborted;
        return interrupted ? 130 : result.runs.some((r) => r.error) ? 1 : 0;
      } finally {
        signal.dispose();
      }
    }
    if (command === "single") {
      const sourceId = parsed.values.get("source");
      const query = parsed.values.get("query");
      if (!sourceId || !query) throw new Error("single 需要 --source 与 --query");
      const outDir = resolve(parsed.values.get("out") ?? defaultOutDir("single"));
      const numResults = parseIntArg(parsed.values, "num-results");
      const minScoreRaw = parsed.values.get("min-score");
      const minScore = minScoreRaw === undefined ? undefined : Number(minScoreRaw);
      if (minScore !== undefined && (!Number.isFinite(minScore) || minScore < 0 || minScore > 1)) {
        throw new Error("--min-score 须在 0..1");
      }
      const signal = setupSignals();
      try {
        const result = await runSingleSource({
          outDir,
          sourceId,
          query,
          ...(parsed.values.get("language") ? { language: parsed.values.get("language")! } : {}),
          ...(parsed.values.get("categories") ? { categories: parsed.values.get("categories")! } : {}),
          ...(numResults !== undefined ? { numResults } : {}),
          recallLimit,
          ...(minScore !== undefined ? { minScore } : {}),
          ...(parsed.values.get("safe-search") ? { safeSearch: parsed.values.get("safe-search")! } : {}),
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
    if (command === "compare") {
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
    if (command === "report") {
      const runDirRaw = parsed.values.get("run");
      if (!runDirRaw) throw new Error("report 需要 --run <dir>");
      const result = regenerateRunReport(resolve(runDirRaw));
      console.log(
        `[bench] 已重新生成报告：状态=${result.summary.status} 完成=${result.summary.sampleCounts.completed}/${result.summary.sampleCounts.planned}`,
      );
      return 0;
    }
    throw new Error(`未知命令：${command}\n${USAGE}`);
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
