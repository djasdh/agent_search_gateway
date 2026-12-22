/** `asg extensions repo ...` 与适配器仓库安装/搜索的 CLI 适配层。
 *
 * CLI 只负责参数校验、调用本地仓库/持久化 API 与输出；不加载运行时插件。
 */

import { takeValue } from "../args.js";
import type { CommandResult } from "../context.js";
import { CliError, EXIT, asCliError, type ErrorCode, type ExitCode } from "../errors.js";
import type { Reporter } from "../output.js";
import { isValidExtensionId } from "../../extensions/manifest.js";
import {
  addRepository,
  getRepository,
  listRepositories,
  readRepository,
  removeRepository,
  setRepositoryEnabled,
} from "../../extensions/repository/index.js";
import { discoverRepository } from "../../extensions/repository/discovery.js";
import { ensurePersisted } from "../../extensions/adapter-install.js";
import { redactString } from "../../utils/redact.js";

type Repository = Awaited<ReturnType<typeof getRepository>>;
type RepositorySnapshot = Awaited<ReturnType<typeof readRepository>>;
type PersistedAdapter = Awaited<ReturnType<typeof ensurePersisted>>;
type CapabilitySearchResult = Awaited<ReturnType<typeof discoverRepository>>;
type SearchResultItem = CapabilitySearchResult["results"][number];

const REPOSITORY_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED_ADAPTER_IDS = new Set(["web", "file"]);

export const REPO_USAGE = `用法: asg extensions repo <list|add|remove|enable|disable|update> ...

  list                              列出已配置的适配器仓库
  add <name> <source> [--ref <ref>] 添加仓库；source 为 owner/repo、https URL 或本地目录
  remove <name>                     删除仓库
  enable <name> / disable <name>    启用或禁用仓库
  update [name]                     刷新指定仓库或全部仓库的索引缓存`;

const ADAPTER_ERROR_EXITS: Readonly<Record<string, ExitCode>> = {
  REPOSITORY_NOT_FOUND: EXIT.MISSING,
  ADAPTER_NOT_FOUND: EXIT.MISSING,
  REPOSITORY_UNAVAILABLE: EXIT.FAIL,
  REPOSITORY_INVALID: EXIT.INVALID,
  ADAPTER_CONFLICT: EXIT.INVALID,
  ADAPTER_SNAPSHOT_CHANGED: EXIT.INVALID,
  ADAPTER_INCOMPATIBLE: EXIT.INVALID,
  ADAPTER_INTEGRITY_FAILED: EXIT.INVALID,
  ADAPTER_CONFIG_INVALID: EXIT.INVALID,
  ADAPTER_INSTALL_FAILED: EXIT.FAIL,
  ADAPTER_LOAD_FAILED: EXIT.FAIL,
};

function usage(message: string = REPO_USAGE): never {
  throw new CliError("UNEXPECTED", EXIT.USAGE, message);
}

function errorCodeOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function toAdapterCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const code = errorCodeOf(error);
  const exitCode = code === undefined ? undefined : ADAPTER_ERROR_EXITS[code];
  if (code === undefined || exitCode === undefined) return asCliError(error);
  const message = error instanceof Error ? error.message : String(error);
  const cliError = new CliError(code as ErrorCode, exitCode, message);
  cliError.cause = error;
  return cliError;
}

async function adapterCall<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toAdapterCliError(error);
  }
}

function validateAdapterId(adapterId: string): void {
  if (!isValidExtensionId(adapterId) || RESERVED_ADAPTER_IDS.has(adapterId)) {
    usage(`适配器 id 不合法：${adapterId}`);
  }
}

/** 解析 `[repo:]adapterId`；仓库名省略时由仓库层按 official 处理。 */
export function parseAdapterTarget(value: string): {
  repository?: string;
  adapterId: string;
} {
  const parts = value.split(":");
  if (parts.length > 2) usage(`安装目标格式应为 [repo:]adapterId：${value}`);
  if (parts.length === 1) {
    validateAdapterId(parts[0]!);
    return { adapterId: parts[0]! };
  }
  const [repository, adapterId] = parts;
  if (!REPOSITORY_NAME_RE.test(repository!)) {
    usage(`仓库名不合法：${repository}（要求 [a-z][a-z0-9_-]{0,31}）`);
  }
  validateAdapterId(adapterId!);
  return { repository: repository!, adapterId: adapterId! };
}

function stripGlobals(args: string[]): string[] {
  return args.filter((arg) => arg !== "--json" && arg !== "--jsonl");
}

function assertNoFlags(args: readonly string[]): void {
  const bad = args.find((arg) => arg.startsWith("-"));
  if (bad !== undefined) usage(`未知选项：${bad}\n\n${REPO_USAGE}`);
}

function requirePositionals(args: string[], count: number): string[] {
  const positional = stripGlobals(args);
  assertNoFlags(positional);
  if (positional.length !== count) usage(REPO_USAGE);
  return positional;
}

function makeWarn(reporter: Reporter): (message: string) => void {
  return (message) => {
    const text = message.startsWith("警告") ? message : `警告: ${message}`;
    reporter.info(redactString(text));
  };
}

function describeOrigin(repository: Repository): string {
  const origin = repository.origin;
  if (origin.type === "github") return origin.repo;
  if (origin.type === "https") return origin.url;
  return origin.path;
}

function repositoryRow(repository: Repository): string[] {
  return [
    repository.name,
    repository.enabled ? "yes" : "no",
    repository.origin.type,
    describeOrigin(repository),
    repository.ref ?? "-",
  ];
}

function formatRows(header: string[], rows: string[][]): string {
  const widths = header.map((title, index) =>
    Math.max(title.length, ...rows.map((row) => row[index]!.length)),
  );
  const format = (row: string[]): string =>
    row.map((cell, index) => cell.padEnd(widths[index]!)).join("  ").trimEnd();
  return [format(header), ...rows.map(format)].join("\n");
}

function renderRepositories(repositories: readonly Repository[]): string {
  if (repositories.length === 0) return "（未配置任何适配器仓库）";
  const header = ["NAME", "ENABLED", "TYPE", "SOURCE", "REF"];
  return formatRows(header, repositories.map(repositoryRow));
}

function renderRepositorySearch(results: readonly SearchResultItem[]): string {
  if (results.length === 0) return "仓库中没有匹配的适配器能力。";
  return results.map(renderRepositoryResult).join("\n\n");
}

function orDash(value: string | undefined): string {
  return value ?? "-";
}

function capabilityLabel(result: SearchResultItem): string {
  if (result.tool === "search") return result.capability.category;
  if (result.tool === "fetch") return result.capability.name;
  return result.capability.type;
}

function renderRepositoryResult(result: SearchResultItem): string {
  const label = result.available ? "可用" : "不可用";
  const revision = [
    orDash(result.repository),
    `${orDash(result.adapterId)} v${orDash(result.version)}`,
  ].join(":");
  const head = `${revision}（${result.verification ?? "untested"}，${label}）`;
  const capability = [
    orDash(result.tool),
    orDash(result.sourceId),
    capabilityLabel(result),
  ].join(" ");
  return `${head}\n  ${orDash(result.displayName)} — ${capability}`;
}

function adapterInstallData(installed: PersistedAdapter) {
  const { receipt, dir, manifest, requires, changed } = installed;
  return {
    id: receipt.id,
    repository: receipt.repository,
    version: receipt.version,
    packageSha256: receipt.packageSha256,
    origin: receipt.origin,
    revision: receipt.revision,
    name: manifest.name,
    installed: true,
    loaded: false,
    availability: "none",
    changed,
    dir,
    requires,
    receipt,
    restarted: false,
  };
}

function requireCell(values: readonly string[]): string {
  return values.length > 0 ? values.join(", ") : "-";
}

function renderAdapterInstall(installed: PersistedAdapter): string {
  const { receipt, dir, manifest, requires, changed } = installed;
  const action = changed ? "已安装" : "已复用";
  return [
    `${action}适配器 ${manifest.name} (${receipt.id}) v${receipt.version}`,
    `来源: ${receipt.repository}（${receipt.origin.type}）`,
    `包摘要: ${receipt.packageSha256}`,
    `状态: ${changed ? "本次写入持久化安装" : "已存在有效安装，未重复写入"}`,
    `路径: ${dir}`,
    `依赖命令: ${requireCell(requires.commands)}`,
    `依赖凭据: ${requireCell(requires.credentials)}`,
    `CLI 不注册运行时；已运行的网关进程可执行 install("${receipt.repository}:${receipt.id}") ` +
      "复用该安装，新进程启动后生效。",
  ].join("\n");
}

/** `asg extensions install [repo:]adapterId`：幂等持久化并报告版本与状态。 */
export async function runAdapterInstall(
  root: string,
  target: string,
  reporter: Reporter,
): Promise<CommandResult> {
  const installed = await adapterCall(() =>
    ensurePersisted(root, target, undefined, undefined, makeWarn(reporter)),
  );
  return {
    data: adapterInstallData(installed),
    human: renderAdapterInstall(installed),
  };
}

/** `asg extensions search --repo <name>`：从仓库索引发现能力，不执行包。 */
export async function runRepositorySearch(
  root: string,
  reporter: Reporter,
  repository: string,
  query: string,
  limit: number | undefined,
): Promise<CommandResult> {
  const params = {
    repository,
    ...(query ? { query } : {}),
    ...(limit === undefined ? {} : { limit }),
  };
  const result = await adapterCall(() =>
    discoverRepository(root, params, undefined, undefined, makeWarn(reporter)),
  );
  return {
    data: {
      repository,
      query: query || null,
      total: result.total,
      results: result.results,
    },
    human: renderRepositorySearch(result.results),
  };
}

async function runRepoList(root: string, args: string[]): Promise<CommandResult> {
  requirePositionals(args, 0);
  const repositories = await adapterCall(() => listRepositories(root));
  return {
    data: { repositories },
    human: renderRepositories(repositories),
  };
}

async function runRepoAdd(root: string, args: string[]): Promise<CommandResult> {
  const ref = takeValue(args, "--ref");
  const [name, source] = requirePositionals(args, 2);
  const repository = await adapterCall(() => addRepository(root, name!, source!, ref));
  return {
    data: { repository },
    human:
      `已添加仓库 ${name}（${repository.origin.type}: ${describeOrigin(repository)}` +
      `${repository.ref ? ` @ ${repository.ref}` : ""}）`,
  };
}

async function runRepoRemove(root: string, args: string[]): Promise<CommandResult> {
  const [name] = requirePositionals(args, 1);
  await adapterCall(() => removeRepository(root, name!));
  return {
    data: { name, removed: true },
    human: `已删除仓库 ${name}。`,
  };
}

async function runRepoToggle(
  root: string,
  args: string[],
  enabled: boolean,
): Promise<CommandResult> {
  const [name] = requirePositionals(args, 1);
  await adapterCall(() => setRepositoryEnabled(root, name!, enabled));
  return {
    data: { name, enabled },
    human: `${enabled ? "已启用" : "已禁用"}仓库 ${name}。`,
  };
}

interface RepoUpdateSummary {
  name: string;
  revision: string | null;
  entries: number;
}

type RepoUpdateReport =
  | (RepoUpdateSummary & { status: "updated"; fallback: false })
  | (RepoUpdateSummary & { status: "fallback"; fallback: true })
  | {
      name: string;
      status: "failed";
      error: { code: string; message: string };
    };

interface RepoUpdateAttempt {
  report: RepoUpdateReport;
  error?: CliError;
}

function snapshotSummary(snapshot: RepositorySnapshot): RepoUpdateSummary {
  return {
    name: snapshot.repository.name,
    revision: snapshot.revision ?? null,
    entries: snapshot.entries.length,
  };
}

function formatRevision(revision: string | null): string {
  return revision ? `，修订 ${revision}` : "";
}

function updatedReport(summary: RepoUpdateSummary, fallback: boolean): RepoUpdateReport {
  if (fallback) return { ...summary, status: "fallback", fallback: true };
  return { ...summary, status: "updated", fallback: false };
}

function failedReport(name: string, error: CliError): RepoUpdateReport {
  return {
    name,
    status: "failed",
    error: { code: error.code, message: error.message },
  };
}

function renderUpdateReport(report: RepoUpdateReport): string {
  if (report.status === "failed") {
    return `更新仓库 ${report.name} 失败（${report.error.code}）：${report.error.message}`;
  }
  if (report.status === "fallback") {
    return (
      `刷新仓库 ${report.name} 失败，已回退旧缓存：${report.entries} 个入口` +
      `${formatRevision(report.revision)}`
    );
  }
  return `已更新仓库 ${report.name}：${report.entries} 个入口${formatRevision(report.revision)}`;
}

async function readRepositoryFresh(
  root: string,
  repository: Repository,
  reporter: Reporter,
): Promise<RepositorySnapshot> {
  return adapterCall(() =>
    readRepository(root, repository, { refresh: true, warn: makeWarn(reporter) }),
  );
}

async function attemptRepositoryRefresh(
  root: string,
  repository: Repository,
  reporter: Reporter,
): Promise<RepoUpdateAttempt> {
  try {
    const snapshot = await readRepositoryFresh(root, repository, reporter);
    return {
      report: updatedReport(snapshotSummary(snapshot), snapshot.fallback === true),
    };
  } catch (error) {
    const cliError = toAdapterCliError(error);
    return {
      report: failedReport(repository.name, cliError),
      error: cliError,
    };
  }
}

function allRefreshFailed(attempts: readonly RepoUpdateAttempt[]): boolean {
  return attempts.length > 0 && attempts.every((attempt) => attempt.error !== undefined);
}

function firstRefreshError(attempts: readonly RepoUpdateAttempt[]): CliError | undefined {
  return attempts.find((attempt) => attempt.error !== undefined)?.error;
}

async function runRepoUpdateNamed(
  root: string,
  name: string,
  reporter: Reporter,
): Promise<CommandResult> {
  const repository = await adapterCall(() => getRepository(root, name));
  const snapshot = await readRepositoryFresh(root, repository, reporter);
  const report = updatedReport(snapshotSummary(snapshot), snapshot.fallback === true);
  return {
    data: report,
    human: renderUpdateReport(report),
  };
}

async function runRepoUpdateAll(root: string, reporter: Reporter): Promise<CommandResult> {
  const repositories = await adapterCall(() => listRepositories(root));
  const attempts: RepoUpdateAttempt[] = [];
  for (const repository of repositories) {
    if (!repository.enabled) continue;
    attempts.push(await attemptRepositoryRefresh(root, repository, reporter));
  }
  if (allRefreshFailed(attempts)) throw firstRefreshError(attempts);
  const reports = attempts.map((attempt) => attempt.report);
  const human =
    reports.length === 0
      ? "未配置已启用的适配器仓库。"
      : reports.map(renderUpdateReport).join("\n");
  return {
    data: { repositories: reports },
    human,
  };
}

async function runRepoUpdate(
  root: string,
  reporter: Reporter,
  args: string[],
): Promise<CommandResult> {
  const positional = stripGlobals(args);
  assertNoFlags(positional);
  if (positional.length > 1) usage(REPO_USAGE);
  const name = positional[0];
  return name === undefined
    ? runRepoUpdateAll(root, reporter)
    : runRepoUpdateNamed(root, name, reporter);
}

interface RepoHandlerContext {
  root: string;
  reporter: Reporter;
  args: string[];
}

type RepoHandler = (context: RepoHandlerContext) => Promise<CommandResult>;

const REPO_COMMANDS = new Map<string, RepoHandler>([
  ["list", ({ root, args }) => runRepoList(root, args)],
  ["add", ({ root, args }) => runRepoAdd(root, args)],
  ["remove", ({ root, args }) => runRepoRemove(root, args)],
  ["enable", ({ root, args }) => runRepoToggle(root, args, true)],
  ["disable", ({ root, args }) => runRepoToggle(root, args, false)],
  ["update", ({ root, reporter, args }) => runRepoUpdate(root, reporter, args)],
]);

function repoHelp(): CommandResult {
  return { data: { usage: REPO_USAGE }, human: REPO_USAGE };
}

/** 分派 `asg extensions repo <subcommand>`。 */
export async function runRepositoryCommand(
  root: string,
  reporter: Reporter,
  args: string[],
): Promise<CommandResult> {
  const [subcommand, ...rest] = args;
  if (subcommand === "-h" || subcommand === "--help") return repoHelp();
  const handler = subcommand === undefined ? undefined : REPO_COMMANDS.get(subcommand);
  if (handler === undefined) {
    const message =
      subcommand === undefined
        ? REPO_USAGE
        : `未知 repo 子命令：${subcommand}（可用: list | add | remove | enable | disable | update）`;
    throw new CliError("UNEXPECTED", EXIT.USAGE, message);
  }
  return handler({ root, reporter, args: rest });
}
