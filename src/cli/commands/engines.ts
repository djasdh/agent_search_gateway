/**
 * `asg engines list|enable|disable|route|secret`。
 *
 * 统一目录见 `src/cli/engines/`；本命令只负责参数解析、人类输出与一次整栈重启。
 */

import process from "node:process";
import type { CommandFn, CommandResult } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import type { Reporter } from "../output.js";
import { takeFlag, takeValue } from "../args.js";
import { restartForConfig } from "../runtime/stack.js";
import { loadExtensions } from "../../extensions/loader.js";
import { setExternalEngineProviders } from "../../engines/registry.js";
import type { EngineRecord } from "../../engines/types.js";
import type { Logger } from "../../logger.js";
import {
  listEngines,
  parseEngineRef,
  readLocalEngines,
  resolveEngineRecord,
  setEngines,
} from "../engines/catalog.js";
import { loadEngineContext } from "../engines/context.js";
import { parseSearxngSecretRequirement } from "../engines/requirements.js";
import {
  asObject,
  isRetiredCommercialSearxngEngine,
} from "../engines/shared.js";
import type { EngineContext } from "../engines/types.js";
import {
  deleteYamlPath,
  documentToText,
  getYamlPath,
  readTextIfExists,
  readYamlDocument,
  setYamlPath,
  writeConfigFile,
  writeFileAtomic,
} from "../config/gateway.js";
import { renderSearxngEngineApiKey } from "../config/searxng.js";
import { validateConfigTexts } from "../config/validate.js";
import { applyCategoryRoute } from "./categories.js";

const RESTART_NOTICE = "整栈重启会断开所有 MCP 连接。";

type RestartFn = (root: string, reporter: Reporter) => Promise<void>;
type StdinReader = () => Promise<string>;

const defaultRestart: RestartFn = (root, reporter) => restartForConfig(root, reporter);

async function readStdinDefault(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks).toString("utf8");
}

let restart: RestartFn = defaultRestart;
let stdinReader: StdinReader = readStdinDefault;

/** 测试钩子：替换整栈重启，传 null 恢复默认。 */
export function setRestartForTests(fn: RestartFn | null): void {
  restart = fn ?? defaultRestart;
}

/** 测试钩子：替换 stdin 读取，传 null 恢复默认。 */
export function setStdinReaderForTests(fn: StdinReader | null): void {
  stdinReader = fn ?? readStdinDefault;
}

function usage(message: string): never {
  throw new CliError("UNEXPECTED", EXIT.USAGE, message);
}

/** 轻量 logger：扩展告警走 Reporter 事件，不污染 list 的 stdout。 */
function extensionLogger(reporter: Reporter): Logger {
  return {
    debug: () => {},
    info: () => {},
    warn: (message: string) =>
      reporter.event({ event: "log", service: "extensions", level: "warn", message }),
    error: () => {},
    close: () => {},
  } as unknown as Logger;
}

/** 加载已安装扩展的 search 插件；单个坏包只告警，不让 `asg engines` 整体失败。 */
async function applyExtensions(root: string, reporter: Reporter): Promise<void> {
  // 引擎策略/密钥存在 gateway.yaml / secrets.yaml，CLI 也要按用户配置包装插件。
  // 配置可能尚未经过 schema 校验（例如非法 YAML 字段），loader 内部会做防御性读取。
  const ctx = loadEngineContext(root);
  try {
    const loaded = await loadExtensions(root, {
      logger: extensionLogger(reporter),
      extensionConfig: asObject(ctx.configPlain.extensions),
      extensionSecrets: asObject(ctx.secrets.extensions),
    });
    setExternalEngineProviders(loaded.engines);
  } catch (error) {
    setExternalEngineProviders([]);
    reporter.event({
      event: "log",
      service: "extensions",
      level: "warn",
      message: `扩展加载失败，继续使用内置引擎：${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

function renderRoutingCell(routing: readonly string[]): string {
  return routing.length > 0 ? routing.join(",") : "-";
}

function renderRequiresCell(engine: EngineRecord): string {
  const requires = engine.requires ?? [];
  return requires.length > 0 ? requires.join(",") : "-";
}

function renderEngineRow(engine: EngineRecord, withSource: boolean): string[] {
  const row = [
    engine.id,
    engine.kind,
    engine.enabled ? "yes" : "no",
    engine.available ? "yes" : "no",
    renderRoutingCell(engine.routing),
  ];
  if (withSource) row.push(engine.source ?? "-");
  row.push(renderRequiresCell(engine));
  return row;
}

function renderTable(engines: EngineRecord[], withSource: boolean): string {
  const header = withSource
    ? ["ID", "KIND", "ENABLED", "AVAILABLE", "ROUTING", "SOURCE", "REQUIRES"]
    : ["ID", "KIND", "ENABLED", "AVAILABLE", "ROUTING", "REQUIRES"];

  const rows = engines.map((engine) => renderEngineRow(engine, withSource));

  const widths = header.map((title, index) =>
    Math.max(title.length, ...rows.map((row) => row[index]!.length)),
  );
  const format = (row: string[]): string =>
    row.map((cell, index) => cell.padEnd(widths[index]!)).join("  ").trimEnd();

  return [format(header), ...rows.map((row) => format(row))].join("\n");
}

async function runList(root: string, reporter: Reporter, args: string[]): Promise<CommandResult> {
  const all = takeFlag(args, "--all");
  if (args.length > 0) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "用法: asg engines list [--all]");
  }

  await applyExtensions(root, reporter);
  const engines = await listEngines(root, { all });
  return {
    data: { scope: all ? "all" : "local", engines },
    human: renderTable(engines, all),
  };
}

function validateToggleArgs(action: "enable" | "disable", args: string[]): void {
  const usageText = `用法: asg engines ${action} <name|group:name...>`;
  if (args.some((arg) => arg.startsWith("-"))) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, `${usageText}（不接受选项）`);
  }
  if (args.length === 0) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
  }
}

function remoteToggleTarget(
  raw: string,
  localIds: ReadonlySet<string>,
  localNames: ReadonlySet<string>,
): { raw: string; name: string } | undefined {
  const ref = parseEngineRef(raw);
  if (!ref.name) return undefined;
  if (ref.group && ref.group !== "searxng") return undefined;
  const localHit = ref.group ? localIds.has(`${ref.group}:${ref.name}`) : localNames.has(ref.name);
  return localHit ? undefined : { raw, name: ref.name };
}

// 只有 searxng 组（含裸名）可能落在远端默认列表；gateway 组不做远端兜底。
function collectRemoteToggleTargets(
  args: string[],
  localIds: ReadonlySet<string>,
  localNames: ReadonlySet<string>,
): Array<{ raw: string; name: string }> {
  const needsRemote: Array<{ raw: string; name: string }> = [];
  for (const raw of args) {
    const target = remoteToggleTarget(raw, localIds, localNames);
    if (target) needsRemote.push(target);
  }
  return needsRemote;
}

function mapToggleRemoteError(
  error: unknown,
  needsRemote: Array<{ raw: string; name: string }>,
): unknown {
  if (!(error instanceof CliError) || error.code !== "BACKEND_DOWN") return error;
  const names = needsRemote.map((item) => item.raw);
  return new CliError(
    "ENGINE_NOT_FOUND",
    EXIT.INVALID,
    `未知引擎：${names.join(", ")}（searxng 未运行，无法确认默认引擎）`,
    { engines: names },
  );
}

async function listAllEnginesForToggle(
  root: string,
  needsRemote: Array<{ raw: string; name: string }>,
): Promise<EngineRecord[]> {
  try {
    // 本地没有的名字可能是 searxng 默认引擎：在线时用 /config 全量列表校验。
    return await listEngines(root, { all: true });
  } catch (error) {
    throw mapToggleRemoteError(error, needsRemote);
  }
}

function assertRemoteEnginesKnown(
  all: EngineRecord[],
  needsRemote: Array<{ raw: string; name: string }>,
): string[] {
  const known = new Set(
    all.filter((engine) => engine.kind === "searxng").map((engine) => engine.name),
  );
  const missing = needsRemote.filter((item) => !known.has(item.name));
  if (missing.length > 0) {
    const names = missing.map((item) => item.raw);
    throw new CliError("ENGINE_NOT_FOUND", EXIT.INVALID, `未知引擎：${names.join(", ")}`, {
      engines: names,
    });
  }
  return needsRemote.map((item) => item.name);
}

async function resolveKnownSearxng(
  root: string,
  needsRemote: Array<{ raw: string; name: string }>,
): Promise<string[]> {
  if (needsRemote.length === 0) return [];
  const all = await listAllEnginesForToggle(root, needsRemote);
  return assertRemoteEnginesKnown(all, needsRemote);
}

async function runToggle(
  root: string,
  reporter: Reporter,
  action: "enable" | "disable",
  args: string[],
): Promise<CommandResult> {
  validateToggleArgs(action, args);
  await applyExtensions(root, reporter);
  const local = readLocalEngines(root);
  const localIds = new Set(local.map((engine) => engine.id));
  const localNames = new Set(local.map((engine) => engine.name));
  const needsRemote = collectRemoteToggleTargets(args, localIds, localNames);
  const knownSearxng = await resolveKnownSearxng(root, needsRemote);

  const { changed } = setEngines(root, args, action === "enable", { knownSearxng });
  await restart(root, reporter);

  const verb = action === "enable" ? "启用" : "禁用";
  return {
    data: { changed, restart: "all", restarted: true },
    human: [`已${verb}: ${changed.join(", ")}`, "服务已整栈重启并通过健康检查。", RESTART_NOTICE].join("\n"),
  };
}

// ---- route / secret ----

function requireSingleEngine(raw: string | undefined, usageText: string): string {
  if (!raw) usage(usageText);
  return raw;
}

async function resolveTarget(
  root: string,
  reporter: Reporter,
  raw: string,
): Promise<{ ctx: EngineContext; record: EngineRecord }> {
  await applyExtensions(root, reporter);
  const ctx = loadEngineContext(root);
  return { ctx, record: resolveEngineRecord(raw, ctx) };
}

function categoryName(raw: string | undefined, flag: string): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) usage(`${flag} 需要一个非空类别名`);
  if (value.includes(",")) usage(`${flag} 的类别名不能包含逗号`);
  return value;
}

function renderRouting(routing: readonly string[]): string {
  return routing.length > 0 ? routing.join(", ") : "-";
}

function routingFrom(value: unknown): string[] {
  const routing = asObject(value);
  const result: string[] = [];
  if (typeof routing.category === "string" && routing.category.trim()) {
    result.push(`category:${routing.category.trim()}`);
  }
  if (typeof routing.hot_category === "string" && routing.hot_category.trim()) {
    result.push(`category:${routing.hot_category.trim()}`);
  }
  return result;
}

function writeConfigText(ctx: EngineContext, reporter: Reporter, text: string): void {
  const { warnings } = validateConfigTexts({
    configText: text,
    secretsText: readTextIfExists(ctx.paths.secrets),
  });
  for (const warning of warnings) reporter.info(`警告: ${warning}`);
  writeConfigFile(ctx.paths.config, text);
}

function clearGatewaySearchRoute(
  ctx: EngineContext,
  base: string[],
  changed: string[],
): { changed: string[]; routing: string[]; text?: string } {
  if (deleteYamlPath(ctx.config.doc, base)) changed.push(base.join("."));
  return {
    changed,
    routing: [],
    text: changed.length > 0 ? documentToText(ctx.config.doc) : undefined,
  };
}

function setGatewaySearchRouteField(
  ctx: EngineContext,
  base: string[],
  field: string,
  value: string | undefined,
  current: Record<string, unknown>,
  changed: string[],
): void {
  if (value === undefined || current[field] === value) return;
  const path = [...base, field];
  setYamlPath(ctx.config.doc, path, value);
  changed.push(path.join("."));
}

function planGatewaySearchRoute(
  ctx: EngineContext,
  record: EngineRecord,
  category: string | undefined,
  hotCategory: string | undefined,
  clear: boolean,
): { changed: string[]; routing: string[]; text?: string } {
  const base = ["extensions", record.id, "routing"];
  const changed: string[] = [];

  if (clear) return clearGatewaySearchRoute(ctx, base, changed);

  const current = asObject(getYamlPath(ctx.config.doc, base));
  setGatewaySearchRouteField(ctx, base, "category", category, current, changed);
  setGatewaySearchRouteField(ctx, base, "hot_category", hotCategory, current, changed);

  return {
    changed,
    routing: routingFrom(getYamlPath(ctx.config.doc, base)),
    text: changed.length > 0 ? documentToText(ctx.config.doc) : undefined,
  };
}

function throwSearxngRouteError(record: EngineRecord): never {
  if (isRetiredCommercialSearxngEngine(record.name)) {
    throw new CliError(
      "CONFIG_INVALID",
      EXIT.INVALID,
      `SearXNG 商业源 ${record.id} 已退出，不再支持路由；请改用网关原生源`,
      { engine: record.id },
    );
  }
  throw new CliError(
    "ENGINE_NO_ROUTING",
    EXIT.INVALID,
    `${record.id} 请使用 asg categories route ${record.id} --category <类别> <resident|rotating|fallback|exclude> 配置类别策略`,
    { engine: record.id },
  );
}

const NATIVE_ROUTE_ROLES = ["resident", "rotating", "fallback", "exclude"];
const NATIVE_ROLE_USAGE =
  "用法: asg engines route <engine> --category <类别> resident|rotating|fallback|exclude";
const NATIVE_CLEAR_USAGE = "用法: asg engines route <engine> --category <类别> --clear";

function requireNativeClearCategory(
  category: string | undefined,
  role: string | undefined,
): string {
  if (role !== undefined) usage("--clear 不能与角色同时使用");
  if (category === undefined) usage(NATIVE_CLEAR_USAGE);
  return category;
}

function requireNativeRole(
  category: string | undefined,
  role: string | undefined,
): { category: string; role: string } {
  if (
    category === undefined ||
    role === undefined ||
    !NATIVE_ROUTE_ROLES.includes(role)
  ) {
    usage(NATIVE_ROLE_USAGE);
  }
  return { category, role };
}

function validateNativeRouteArgs(
  recordId: string,
  rest: string[],
  category: string | undefined,
  hotCategory: string | undefined,
  clear: boolean,
): { category: string; role: string | undefined } {
  const role = rest.length === 1 ? rest[0] : undefined;
  if (hotCategory !== undefined) usage(`${recordId} 不支持 --hot-category`);
  if (rest.length > 1) usage(clear ? "--clear 不能与角色同时使用" : NATIVE_ROLE_USAGE);
  if (clear) return { category: requireNativeClearCategory(category, role), role: undefined };
  return requireNativeRole(category, role);
}

async function runNativeCategoryRoute(
  root: string,
  reporter: Reporter,
  record: EngineRecord,
  rest: string[],
  category: string | undefined,
  hotCategory: string | undefined,
  clear: boolean,
): Promise<CommandResult> {
  // 内置原生搜索源与通用上游共用类别角色策略（--category <类别> <角色> / --clear）。
  const parsed = validateNativeRouteArgs(record.id, rest, category, hotCategory, clear);
  if (clear) {
    return applyCategoryRoute(root, reporter, record.id, parsed.category, undefined, true, restart);
  }
  return applyCategoryRoute(root, reporter, record.id, parsed.category, parsed.role, false, restart);
}

function isNativeCategoryRouteRecord(record: EngineRecord): boolean {
  return record.group === "gateway.upstream" || (record.group === "gateway.search" && !record.pluginId);
}

function assertPluginRoutePositional(rest: string[]): void {
  if (rest.length > 0) usage("gateway.search 路由只接受 --category / --hot-category / --clear");
}

function assertPluginRouteClearConflicts(
  clear: boolean,
  category: string | undefined,
  hotCategory: string | undefined,
): void {
  if (clear && (category !== undefined || hotCategory !== undefined)) {
    usage("--clear 不能与 --category / --hot-category 同时使用");
  }
}

function assertPluginRouteNeedsTarget(
  clear: boolean,
  category: string | undefined,
  hotCategory: string | undefined,
): void {
  if (!clear && category === undefined && hotCategory === undefined) {
    usage("gateway.search 路由至少需要一个类别或 --clear");
  }
}

function validatePluginSearchRouteArgs(
  rest: string[],
  category: string | undefined,
  hotCategory: string | undefined,
  clear: boolean,
): void {
  assertPluginRoutePositional(rest);
  assertPluginRouteClearConflicts(clear, category, hotCategory);
  assertPluginRouteNeedsTarget(clear, category, hotCategory);
}

function renderGatewaySearchRouteSummary(
  id: string,
  planned: { changed: string[]; routing: string[] },
  clear: boolean,
): string {
  if (planned.changed.length > 0) {
    return clear
      ? `已清除路由: ${id}（回退插件默认）`
      : `已设置路由: ${id} → ${renderRouting(planned.routing)}`;
  }
  return clear
    ? `路由已是默认值: ${id}`
    : `路由未变化: ${id} → ${renderRouting(planned.routing)}`;
}

async function applyPluginSearchRoute(
  root: string,
  reporter: Reporter,
  ctx: EngineContext,
  record: EngineRecord,
  rest: string[],
  category: string | undefined,
  hotCategory: string | undefined,
  clear: boolean,
): Promise<CommandResult> {
  validatePluginSearchRouteArgs(rest, category, hotCategory, clear);

  const planned = planGatewaySearchRoute(ctx, record, category, hotCategory, clear);
  if (planned.text) writeConfigText(ctx, reporter, planned.text);
  await restart(root, reporter);

  const summary = renderGatewaySearchRouteSummary(record.id, planned, clear);
  return {
    data: {
      engine: record.id,
      routing: planned.routing,
      changed: planned.changed,
      restart: "all",
      restarted: true,
    },
    human: [summary, "服务已整栈重启并通过健康检查。", RESTART_NOTICE].join("\n"),
  };
}

async function runRoute(
  root: string,
  reporter: Reporter,
  args: string[],
): Promise<CommandResult> {
  const usageText =
    "用法: asg engines route <engine> --category <name> [--hot-category <name>] [<role>] | --clear";
  const [engineRaw, ...rest] = args;
  const engine = requireSingleEngine(engineRaw, usageText);

  const clear = takeFlag(rest, "--clear");
  const category = categoryName(takeValue(rest, "--category"), "--category");
  const hotCategory = categoryName(takeValue(rest, "--hot-category"), "--hot-category");

  const { ctx, record } = await resolveTarget(root, reporter, engine);

  if (record.group === "searxng") throwSearxngRouteError(record);
  if (isNativeCategoryRouteRecord(record)) {
    return runNativeCategoryRoute(root, reporter, record, rest, category, hotCategory, clear);
  }
  if (record.group === "gateway.search") {
    return applyPluginSearchRoute(
      root,
      reporter,
      ctx,
      record,
      rest,
      category,
      hotCategory,
      clear,
    );
  }

  throw new CliError(
    "ENGINE_NO_ROUTING",
    EXIT.INVALID,
    `${record.id} 不支持路由策略；请使用 asg engines enable/disable 控制 search.reverse_image.sources`,
    { engine: record.id },
  );
}

interface SecretDependency {
  /** requires 里的原始写法：`secrets.a.b` / `secret:name` / `searxng.engines.<name>.api_key`。 */
  raw: string;
  kind: "builtin" | "extension" | "searxng";
  path: string[];
  /** 扩展密钥名（仅 extension）或 searxng 引擎名（仅 searxng）。 */
  name?: string;
}

const EXTENSION_SECRET_NAME = /^[a-z][a-z0-9_-]*$/;

function parseSecretDependency(
  record: EngineRecord,
  requirement: string,
): SecretDependency | undefined {
  if (requirement.startsWith("secrets.")) {
    const path = requirement.slice("secrets.".length).split(".");
    return { raw: requirement, kind: "builtin", path };
  }
  if (requirement.startsWith("secret:")) {
    const name = requirement.slice("secret:".length);
    // 插件私有凭据只按 manifest id 寻址。
    if (!record.pluginId) return undefined;
    return {
      raw: requirement,
      kind: "extension",
      path: ["extensions", record.pluginId, name],
      name,
    };
  }
  const engineName = parseSearxngSecretRequirement(requirement);
  if (engineName === undefined) return undefined;
  return { raw: requirement, kind: "searxng", path: [], name: engineName };
}

function addSecretDependency(
  deps: SecretDependency[],
  seen: Set<string>,
  dep: SecretDependency | undefined,
): void {
  if (!dep || dep.path.some((segment) => segment.length === 0)) return;
  const key = dep.kind === "searxng" ? dep.raw : dep.path.join(".");
  if (seen.has(key)) return;
  seen.add(key);
  deps.push(dep);
}

function secretDependencies(record: EngineRecord): SecretDependency[] {
  const deps: SecretDependency[] = [];
  const seen = new Set<string>();
  for (const requirement of record.requires ?? []) {
    addSecretDependency(deps, seen, parseSecretDependency(record, requirement));
  }
  return deps;
}

function matchesSecretName(dep: SecretDependency, name: string): boolean {
  if (name === dep.raw) return true;
  if (dep.kind === "searxng") return name === "api_key";
  if (dep.kind === "builtin") {
    return name === dep.path.join(".") || name === dep.path[dep.path.length - 1];
  }
  return name === dep.name;
}

function selectSecretDependency(
  record: EngineRecord,
  deps: readonly SecretDependency[],
  name: string | undefined,
): SecretDependency {
  if (name === undefined) {
    if (deps.length === 0) {
      throw new CliError(
        "ENGINE_NO_SECRET",
        EXIT.INVALID,
        `${record.id} 没有可配置的密钥依赖`,
        { engine: record.id },
      );
    }
    if (deps.length > 1) {
      throw new CliError(
        "ENGINE_SECRET_AMBIGUOUS",
        EXIT.INVALID,
        `${record.id} 有多个密钥依赖，请用 --name 指定：${deps.map((dep) => dep.raw).join(", ")}`,
        { engine: record.id, secrets: deps.map((dep) => dep.raw) },
      );
    }
    return deps[0]!;
  }

  const matches = deps.filter((dep) => matchesSecretName(dep, name));
  if (matches.length === 0) {
    throw new CliError(
      "MISSING_SECRET",
      EXIT.INVALID,
      `${record.id} 没有名为 ${name} 的密钥依赖`,
      { engine: record.id, name },
    );
  }
  if (matches.length > 1) {
    throw new CliError(
      "ENGINE_SECRET_AMBIGUOUS",
      EXIT.INVALID,
      `${record.id} 的密钥名 ${name} 命中多个依赖，请使用完整路径`,
      { engine: record.id, secrets: matches.map((dep) => dep.raw) },
    );
  }
  return matches[0]!;
}

interface EngineSecretArgs {
  engine: string;
  clear: boolean;
  name: string | undefined;
}

function validateEngineSecretFlags(
  stdin: boolean,
  clear: boolean,
  rest: string[],
  usageText: string,
): void {
  if (stdin && clear) usage("--stdin 与 --clear 只能二选一");
  if (!stdin && !clear) usage("需要 --stdin（从标准输入读取密钥）或 --clear");
  if (rest.length > 0) usage(usageText);
}

function parseEngineSecretArgs(args: string[]): EngineSecretArgs {
  const usageText =
    "用法: asg engines secret <engine> [--name <name>] --stdin | --clear";
  const [engineRaw, ...rest] = args;
  const engine = requireSingleEngine(engineRaw, usageText);
  const stdin = takeFlag(rest, "--stdin");
  const clear = takeFlag(rest, "--clear");
  const name = takeValue(rest, "--name");
  validateEngineSecretFlags(stdin, clear, rest, usageText);
  return { engine, clear, name };
}

function assertValidExtensionSecretName(dep: SecretDependency): void {
  if (dep.kind !== "extension" || !dep.name || EXTENSION_SECRET_NAME.test(dep.name)) return;
  usage(`密钥名不合法：${dep.name}（要求 [a-z][a-z0-9_-]*）`);
}

function assertSearxngSecretWritable(
  record: EngineRecord,
  dep: SecretDependency,
  isSearxng: boolean,
  clear: boolean,
): void {
  if (!isSearxng || clear) return;
  if (!isRetiredCommercialSearxngEngine(dep.name ?? "")) return;
  throw new CliError(
    "CONFIG_INVALID",
    EXIT.INVALID,
    `SearXNG 商业源 searxng:${dep.name} 已退出，不再支持设置密钥；仅可用 --clear 清理`,
    { engine: record.id },
  );
}

async function readEngineSecretValue(clear: boolean): Promise<string | undefined> {
  if (clear) return undefined;
  const value = (await stdinReader()).replace(/\r?\n$/, "");
  if (value.trim().length === 0) {
    usage("密钥不能为空；如需删除请使用 --clear");
  }
  return value;
}

function writeSearxngEngineSecret(
  ctx: EngineContext,
  dep: SecretDependency,
  value: string | undefined,
  clear: boolean,
): boolean {
  // searxng 的密钥只能写在 settings.yml；清空时保留 api_key 字段，依赖声明不消失。
  const rendered = renderSearxngEngineApiKey(
    ctx.paths.searxngSettings,
    dep.name!,
    clear ? "" : value!,
  );
  if (rendered.text === undefined) return false;
  writeFileAtomic(ctx.paths.searxngSettings, rendered.text);
  return true;
}

function applyEngineSecretDocumentChange(
  secretsDoc: ReturnType<typeof readYamlDocument>,
  secretPath: string[],
  value: string | undefined,
  clear: boolean,
): string | undefined {
  if (clear) {
    if (!deleteYamlPath(secretsDoc.doc, secretPath)) return undefined;
    return documentToText(secretsDoc.doc);
  }
  setYamlPath(secretsDoc.doc, secretPath, value!);
  return documentToText(secretsDoc.doc);
}

function writeEngineSecretFile(
  ctx: EngineContext,
  reporter: Reporter,
  dep: SecretDependency,
  value: string | undefined,
  clear: boolean,
): boolean {
  const secretsDoc = readYamlDocument(ctx.paths.secrets);
  const text = applyEngineSecretDocumentChange(secretsDoc, dep.path, value, clear);
  if (text === undefined) return false;
  // 先校验再写：secrets.yaml 用 0600，避免密钥对 group/other 可读。
  const { warnings } = validateConfigTexts({ configText: ctx.config.text, secretsText: text });
  for (const warning of warnings) reporter.info(`警告: ${warning}`);
  writeConfigFile(ctx.paths.secrets, text, 0o600);
  return true;
}

function engineSecretSummaryLine(
  display: string,
  isSearxng: boolean,
  clear: boolean,
  changed: boolean,
): string {
  if (!changed) return `密钥已是未设置状态: ${display}`;
  if (!clear) return `已更新密钥: ${display}`;
  return `${isSearxng ? "已清空" : "已删除"}密钥: ${display}`;
}

async function runSecret(
  root: string,
  reporter: Reporter,
  args: string[],
): Promise<CommandResult> {
  const { engine, clear, name } = parseEngineSecretArgs(args);

  const { ctx, record } = await resolveTarget(root, reporter, engine);
  const deps = secretDependencies(record);
  const dep = selectSecretDependency(record, deps, name);
  assertValidExtensionSecretName(dep);

  const isSearxng = dep.kind === "searxng";
  const display = isSearxng ? dep.raw : `secrets.${dep.path.join(".")}`;
  assertSearxngSecretWritable(record, dep, isSearxng, clear);

  const value = await readEngineSecretValue(clear);
  const changed = isSearxng
    ? writeSearxngEngineSecret(ctx, dep, value, clear)
    : writeEngineSecretFile(ctx, reporter, dep, value, clear);

  await restart(root, reporter);

  return {
    data: {
      engine: record.id,
      secret: display,
      changed: changed ? [display] : [],
      restart: "all",
      restarted: true,
    },
    human: [
      engineSecretSummaryLine(display, isSearxng, clear, changed),
      "服务已整栈重启并通过健康检查。",
      RESTART_NOTICE,
    ].join("\n"),
  };
}

export const run: CommandFn = async ({ root, reporter, rest }) => {
  const [sub, ...args] = rest;

  switch (sub) {
    case "list":
      return runList(root, reporter, args);
    case "enable":
      return runToggle(root, reporter, "enable", args);
    case "disable":
      return runToggle(root, reporter, "disable", args);
    case "route":
      return runRoute(root, reporter, args);
    case "secret":
      return runSecret(root, reporter, args);
    case undefined:
      throw new CliError(
        "UNEXPECTED",
        EXIT.USAGE,
        "用法: asg engines list|enable|disable|route|secret ...",
      );
    default:
      throw new CliError(
        "UNEXPECTED",
        EXIT.USAGE,
        `未知 engines 子命令：${sub}（可用: list | enable | disable | route | secret）`,
      );
  }
};
