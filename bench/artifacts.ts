/** 运行产物：清单、检查点、逐请求记录 JSONL 的读写与断点恢复基础。 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GATEWAY_VERSION } from "../src/version.js";
import type { LoadedSettings, RuntimeStatus, Settings } from "./types.js";
import type {
  AppliedOverride,
  Checkpoint,
  RequestRecord,
  RunManifest,
} from "./types.js";
import type { BenchmarkDataset } from "./queries.js";
import { collectSecretStrings, redactString, redactValue } from "./redact.js";
import { readJsonFile, sha256Hex, stableStringify, writeJsonAtomic, writeTextAtomic } from "./util.js";

export const RUN_FILES = {
  manifest: "manifest.json",
  checkpoint: "checkpoint.json",
  records: "records.jsonl",
  summary: "summary.json",
  report: "report.md",
} as const;

export function runFilePath(runDir: string, file: keyof typeof RUN_FILES): string {
  return join(runDir, RUN_FILES[file]);
}

function readPackageVersion(cwd: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

function gitOutput(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function readGitState(cwd: string): {
  gitCommit: string | null;
  gitBranch: string | null;
  gitDirty: boolean | null;
} {
  const state: {
    gitCommit: string | null;
    gitBranch: string | null;
    gitDirty: boolean | null;
  } = { gitCommit: null, gitBranch: null, gitDirty: null };
  try {
    state.gitCommit = gitOutput(cwd, ["rev-parse", "HEAD"]).trim() || null;
    state.gitBranch = gitOutput(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim() || null;
    state.gitDirty = gitOutput(cwd, ["status", "--porcelain"]).trim().length > 0;
  } catch {
    /* 非 git 环境允许缺省 */
  }
  return state;
}

export function detectCodeVersion(cwd = process.cwd()): RunManifest["codeVersion"] {
  const packageVersion = readPackageVersion(cwd);
  const { gitCommit, gitBranch, gitDirty } = readGitState(cwd);
  return {
    packageVersion,
    gatewayVersion: GATEWAY_VERSION,
    gitCommit,
    ...(gitBranch ? { gitBranch } : {}),
    gitDirty,
  };
}

export interface ManifestInput {
  runId: string;
  startedAt: string;
  status?: RunManifest["status"];
  factoryId: string;
  codeVersion?: RunManifest["codeVersion"];
  dataset: BenchmarkDataset;
  totalQueries: number;
  boundary: RunManifest["measurementBoundary"];
  parameters: RunManifest["parameters"];
  loaded: LoadedSettings;
  effectiveSettings: Settings;
  applied: AppliedOverride;
  runtime: RuntimeStatus;
  plannedRequestIds: string[];
  resumeInfo?: RunManifest["resumeInfo"];
}

export function configDigestOf(settings: Settings, secrets: LoadedSettings["secrets"]): string {
  const secretValues = collectSecretStrings(secrets);
  return sha256Hex(stableStringify(redactValue(settings, { secretValues })));
}

export function createManifest(input: ManifestInput): RunManifest {
  const secretValues = collectSecretStrings(input.loaded.secrets);
  const effective = redactValue(input.effectiveSettings, { secretValues });
  const configDigest = configDigestOf(input.effectiveSettings, input.loaded.secrets);
  const now = input.startedAt;
  const manifest: RunManifest = {
    schemaVersion: 1,
    runId: input.runId,
    createdAt: now,
    updatedAt: now,
    status: input.status ?? "running",
    factoryId: input.factoryId,
    codeVersion: input.codeVersion ?? detectCodeVersion(),
    testTime: { startedAt: now, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
    dataset: {
      version: input.dataset.version,
      digest: input.dataset.digest,
      rounds: input.dataset.rounds,
      queriesPerRound: input.dataset.queriesPerRound,
      totalQueries: input.totalQueries,
    },
    measurementBoundary: input.boundary,
    parameters: input.parameters,
    config: {
      configPath: resolve(input.loaded.configPath),
      secretsPath: resolve(input.loaded.secretsPath),
      workingDirectory: process.cwd(),
      configDigest,
      effectiveSettings: effective,
      overrides: input.applied.records,
      warnings: input.loaded.warnings.map((warning) => redactString(warning, secretValues)),
    },
    redaction: {
      applied: true,
      policyVersion: 1,
      notes: [
        "密钥/鉴权头/查询正文与结果正文不落盘；查询只保存摘要与字符数",
        "配置树按键名与常见凭据格式脱敏，secrets 只记录路径是否已配置",
        "错误文案经过密钥值替换与常见 Bearer/URL 凭据擦除",
      ],
    },
    runtime: {
      sources: input.runtime.sources,
      enabledSourceIds: input.runtime.sources
        .filter((source) => source.enabled === true)
        .map((source) => source.id),
      dependencies: input.runtime.dependencies,
      warnings: input.runtime.warnings.map((warning) => redactString(warning, secretValues)),
    },
    progress: {
      plannedCount: input.plannedRequestIds.length,
      completedCount: 0,
      missingCount: input.plannedRequestIds.length,
      updatedAt: now,
    },
    missingRequestIds: [...input.plannedRequestIds],
    ...(input.resumeInfo ? { resumeInfo: input.resumeInfo } : {}),
  };
  return redactValue(manifest, { secretValues });
}

export function writeManifest(runDir: string, manifest: RunManifest): void {
  writeJsonAtomic(runFilePath(runDir, "manifest"), manifest);
}

export function readManifest(runDir: string): RunManifest {
  return readJsonFile<RunManifest>(runFilePath(runDir, "manifest"));
}

export function writeCheckpoint(runDir: string, checkpoint: Checkpoint): void {
  writeJsonAtomic(runFilePath(runDir, "checkpoint"), checkpoint);
}

export function readCheckpoint(runDir: string): Checkpoint | undefined {
  const path = runFilePath(runDir, "checkpoint");
  if (!existsSync(path)) return undefined;
  return readJsonFile<Checkpoint>(path);
}

export function buildCheckpoint(params: {
  runId: string;
  datasetDigest: string;
  status: RunManifest["status"];
  plannedRequestIds: readonly string[];
  completedRequestIds: Iterable<string>;
  resumeAttempts: number;
  lastCompletedRequestId?: string;
}): Checkpoint {
  const completed = new Set(params.completedRequestIds);
  const completedList = params.plannedRequestIds.filter((id) => completed.has(id));
  const missing = params.plannedRequestIds.filter((id) => !completed.has(id));
  return {
    schemaVersion: 1,
    runId: params.runId,
    datasetDigest: params.datasetDigest,
    status: params.status,
    plannedCount: params.plannedRequestIds.length,
    completedCount: completedList.length,
    missingCount: missing.length,
    completedRequestIds: completedList,
    missingRequestIds: missing,
    ...(params.lastCompletedRequestId ? { lastCompletedRequestId: params.lastCompletedRequestId } : {}),
    updatedAt: new Date().toISOString(),
    resumeAttempts: params.resumeAttempts,
  };
}

export interface ReadRecordsResult {
  records: RequestRecord[];
  malformedLines: number;
  truncatedTail: boolean;
  needsSeparator: boolean;
}

function emptyReadRecordsResult(): ReadRecordsResult {
  return { records: [], malformedLines: 0, truncatedTail: false, needsSeparator: false };
}

function parseRecordLine(line: string): RequestRecord {
  const value = JSON.parse(line) as RequestRecord;
  if (!value || typeof value !== "object" || typeof value.requestId !== "string") {
    throw new Error("记录缺少 requestId");
  }
  return value;
}

function mergeParsedRecord(
  records: RequestRecord[],
  seen: Map<string, number>,
  value: RequestRecord,
): void {
  const existingIndex = seen.get(value.requestId);
  if (existingIndex !== undefined) {
    records[existingIndex] = value;
    return;
  }
  seen.set(value.requestId, records.length);
  records.push(value);
}

export function readRecords(runDir: string): ReadRecordsResult {
  const path = runFilePath(runDir, "records");
  if (!existsSync(path)) return emptyReadRecordsResult();
  const raw = readFileSync(path, "utf8");
  if (raw.length === 0) return emptyReadRecordsResult();
  const lines = raw.split("\n");
  const needsSeparator = !raw.endsWith("\n");
  const records: RequestRecord[] = [];
  let malformedLines = 0;
  let truncatedTail = false;
  const seen = new Map<string, number>();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (line.length === 0) continue;
    try {
      mergeParsedRecord(records, seen, parseRecordLine(line));
    } catch {
      malformedLines += 1;
      if (index === lines.length - 1) truncatedTail = true;
    }
  }
  return { records, malformedLines, truncatedTail, needsSeparator };
}

export function ensureRecordsSeparator(runDir: string): void {
  const path = runFilePath(runDir, "records");
  if (!existsSync(path)) return;
  const raw = readFileSync(path, "utf8");
  if (raw.length > 0 && !raw.endsWith("\n")) appendFileSync(path, "\n", "utf8");
}

export function appendRecord(runDir: string, record: RequestRecord): void {
  mkdirSync(runDir, { recursive: true });
  appendFileSync(runFilePath(runDir, "records"), `${JSON.stringify(record)}\n`, "utf8");
}

export function writeSummary(runDir: string, summary: unknown): void {
  writeJsonAtomic(runFilePath(runDir, "summary"), summary);
}

export function writeReport(runDir: string, markdown: string): void {
  writeTextAtomic(runFilePath(runDir, "report"), markdown);
}

export function runDirExistsForNewRun(runDir: string): boolean {
  return Object.values(RUN_FILES).some((file) => existsSync(join(runDir, file)));
}
