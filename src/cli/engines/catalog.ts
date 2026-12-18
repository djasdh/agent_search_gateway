/**
 * 引擎目录：把多个 EngineStore 聚合成统一的 list / set 语义。
 *
 * - 名字解析支持 `group:name` 限定名；裸名命中多个 group 时报 ENGINE_AMBIGUOUS；
 * - 启用前检查 `requires`（secrets / config），批量全有或全无；
 * - 所有 store 先算写入计划，再统一校验、按顺序落盘，任一步失败恢复已写文件。
 */

import fs from "node:fs";
import { CliError, EXIT } from "../errors.js";
import { readTextIfExists, writeConfigFile, writeFileAtomic } from "../config/gateway.js";
import { validateConfigTexts } from "../config/validate.js";
import { loadEngineContext } from "./context.js";
import { dig, isRetiredCommercialSearxngEngine } from "./shared.js";
import { isSecretRequirement, parseSearxngSecretRequirement } from "./requirements.js";
import { resolveSearxngApiKey } from "../config/searxng.js";
import { resolveSecretValue } from "../../settings/secret-ref.js";
import { secretEnvNameForPath } from "../../settings/secrets.js";
import { GatewayStore } from "./stores/gateway.js";
import { SearxngStore } from "./stores/searxng.js";
import type {
  EngineChange,
  EngineContext,
  EngineGroup,
  EngineRecord,
  EngineStore,
  EngineWrite,
} from "./types.js";

/** 前缀按最长优先匹配。 */
const GROUP_PREFIXES: readonly EngineGroup[] = [
  "gateway.reverse_image",
  "gateway.upstream",
  "gateway.search",
  "searxng",
];

const STORES: readonly EngineStore[] = [new SearxngStore(), new GatewayStore()];

function localRecords(ctx: EngineContext): EngineRecord[] {
  return STORES.flatMap((store) => store.list(ctx));
}

/** 本地视图：只读 gateway.yaml / secrets.yaml / settings.yml，离线可用。 */
export function readLocalEngines(root: string): EngineRecord[] {
  return localRecords(loadEngineContext(root));
}

/**
 * 把单个引擎引用解析成唯一记录（`route` / `secret` 使用）。
 *
 * 与 enable/disable 共用 parseEngineRef + resolveRecords 语义：支持 `group:name`，
 * 裸名命中多个 group 时报 ENGINE_AMBIGUOUS。`knownSearxng` 用于 route 的在线兜底。
 */
export function resolveEngineRecord(
  raw: string,
  ctx: EngineContext,
  knownSearxng: Iterable<string> = [],
): EngineRecord {
  return resolveRecords([raw], localRecords(ctx), new Set(knownSearxng))[0]!;
}

/** 本地列表；`all=true` 时叠加 searxng `/config` 的全量引擎。 */
export async function listEngines(
  root: string,
  options: { all?: boolean } = {},
): Promise<EngineRecord[]> {
  const ctx = loadEngineContext(root);
  const lists = await Promise.all(
    STORES.map((store) =>
      options.all && store.listAll ? store.listAll(ctx) : Promise.resolve(store.list(ctx)),
    ),
  );
  return lists.flat();
}

export function parseEngineRef(raw: string): { group?: EngineGroup; name: string } {
  const trimmed = raw.trim();
  for (const group of GROUP_PREFIXES) {
    const prefix = `${group}:`;
    if (trimmed.startsWith(prefix)) {
      return { group, name: trimmed.slice(prefix.length).trim() };
    }
  }
  return { name: trimmed };
}

function syntheticSearxng(name: string): EngineRecord {
  return {
    id: `searxng:${name}`,
    group: "searxng",
    name,
    kind: "searxng",
    enabled: true,
    available: true,
    routing: [],
  };
}

function notFound(names: readonly string[]): CliError {
  return new CliError("ENGINE_NOT_FOUND", EXIT.INVALID, `未知引擎：${names.join(", ")}`, {
    engines: [...names],
  });
}

function matchRecords(
  ref: { group?: EngineGroup; name: string },
  local: readonly EngineRecord[],
): EngineRecord[] {
  return ref.group
    ? local.filter((record) => record.id === `${ref.group}:${ref.name}`)
    : local.filter((record) => record.name === ref.name);
}

function ambiguousEngine(raw: string, matches: readonly EngineRecord[]): CliError {
  const ids = matches.map((record) => record.id);
  return new CliError(
    "ENGINE_AMBIGUOUS",
    EXIT.INVALID,
    `引擎名冲突：${raw}（${ids.join(", ")}），请使用 group:name 限定`,
    { engines: ids },
  );
}

function resolveMissingRecord(
  ref: { group?: EngineGroup; name: string },
  raw: string,
  knownSearxng: ReadonlySet<string>,
  resolved: EngineRecord[],
  unknown: string[],
): void {
  // 只接受显式 searxng:<name> 的远端默认引擎；裸名不回退。
  if (ref.group === "searxng" && knownSearxng.has(ref.name)) {
    resolved.push(syntheticSearxng(ref.name));
    return;
  }
  unknown.push(raw);
}

function resolveOneRecord(
  raw: string,
  local: readonly EngineRecord[],
  knownSearxng: ReadonlySet<string>,
  resolved: EngineRecord[],
  unknown: string[],
): void {
  const ref = parseEngineRef(raw);
  if (!ref.name) {
    unknown.push(raw);
    return;
  }

  const matches = matchRecords(ref, local);
  if (matches.length === 0) {
    resolveMissingRecord(ref, raw, knownSearxng, resolved, unknown);
    return;
  }
  if (matches.length > 1) throw ambiguousEngine(raw, matches);
  resolved.push(matches[0]!);
}

function resolveRecords(
  requested: readonly string[],
  local: readonly EngineRecord[],
  knownSearxng: ReadonlySet<string>,
): EngineRecord[] {
  const resolved: EngineRecord[] = [];
  const unknown: string[] = [];

  for (const raw of requested) {
    resolveOneRecord(raw, local, knownSearxng, resolved, unknown);
  }

  if (unknown.length > 0) throw notFound(unknown);

  const seen = new Set<string>();
  return resolved.filter((record) => {
    if (seen.has(record.id)) return false;
    seen.add(record.id);
    return true;
  });
}

function dependencyPresent(value: unknown): boolean {
  return (
    value === true ||
    (typeof value === "string" && value.trim().length > 0) ||
    (Array.isArray(value) && value.length > 0)
  );
}

/** 外部插件的 config: 依赖必须按 manifest id 整段寻址，id 本身允许包含点号。 */
function pluginConfigRequirementPath(
  requirement: string,
  pluginId: string,
): string[] | undefined {
  const prefix = `extensions.${pluginId}.config.`;
  const rawPath = requirement.slice("config:".length);
  if (!rawPath.startsWith(prefix)) return undefined;
  const segments = rawPath.slice(prefix.length).split(".");
  if (segments.length === 0 || segments.some((segment) => segment.length === 0)) {
    return undefined;
  }
  return ["extensions", pluginId, "config", ...segments];
}

function resolvedSecretPresent(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  // secrets.yaml 支持 env:NAME；判断“是否配置”必须看解析后的值。
  return typeof value === "string" && resolveSecretValue(value, env).trim().length > 0;
}

function pluginConfigSatisfied(
  requirement: string,
  ctx: EngineContext,
  pluginId: string,
): boolean {
  const path = pluginConfigRequirementPath(requirement, pluginId);
  return path !== undefined && dependencyPresent(dig(ctx.configPlain, path));
}

function pluginSecretSatisfied(
  requirement: string,
  ctx: EngineContext,
  pluginId: string,
): boolean {
  const name = requirement.slice("secret:".length);
  if (!name) return false;
  const value = dig(ctx.secrets, ["extensions", pluginId, name]);
  return resolvedSecretPresent(value);
}

function pluginRequirementSatisfied(
  requirement: string,
  ctx: EngineContext,
  pluginId: string,
): boolean {
  // 外部插件的依赖边界与 loader 一致：只认自己的私有密钥和私有配置。
  if (requirement.startsWith("secret:")) {
    return pluginSecretSatisfied(requirement, ctx, pluginId);
  }
  if (requirement.startsWith("config:")) {
    return pluginConfigSatisfied(requirement, ctx, pluginId);
  }
  return false;
}

function builtinSecretsSatisfied(requirement: string, ctx: EngineContext): boolean {
  const path = requirement.split(".").slice(1);
  const value = dig(ctx.secrets, path);
  if (resolvedSecretPresent(value)) return true;
  // 密钥只放在环境变量里（未写入 secrets.yaml）时也要允许 enable。
  const envName = secretEnvNameForPath(path);
  return envName !== undefined && (process.env[envName] ?? "").trim().length > 0;
}

function searxngKeySatisfied(
  requirement: string,
  ctx: EngineContext,
): boolean | undefined {
  const searxngEngine = parseSearxngSecretRequirement(requirement);
  if (searxngEngine === undefined) return undefined;
  const engine = ctx.searxng.find((item) => item.name === searxngEngine);
  return (
    engine !== undefined &&
    engine.apiKey !== undefined &&
    resolveSearxngApiKey(engine.apiKey).trim().length > 0
  );
}

function builtinConfigSatisfied(requirement: string, ctx: EngineContext): boolean {
  const value = dig(ctx.configPlain, requirement.slice("config:".length).split("."));
  return dependencyPresent(value);
}

function requirementSatisfied(
  requirement: string,
  ctx: EngineContext,
  pluginId?: string,
): boolean {
  if (pluginId) return pluginRequirementSatisfied(requirement, ctx, pluginId);
  if (requirement.startsWith("secrets.")) return builtinSecretsSatisfied(requirement, ctx);
  if (requirement.startsWith("secret:")) return false;
  const searxng = searxngKeySatisfied(requirement, ctx);
  if (searxng !== undefined) return searxng;
  if (requirement.startsWith("config:")) return builtinConfigSatisfied(requirement, ctx);
  return false;
}

function checkRequirements(records: readonly EngineRecord[], ctx: EngineContext): void {
  const missing: Array<{ engine: string; requires: string[] }> = [];
  for (const record of records) {
    const lacks = (record.requires ?? []).filter(
      (requirement) => !requirementSatisfied(requirement, ctx, record.pluginId),
    );
    if (lacks.length > 0) missing.push({ engine: record.id, requires: lacks });
  }
  if (missing.length === 0) return;

  const summary = missing.map((item) => `${item.engine} 需要 ${item.requires.join(", ")}`).join("；");
  const lacksSecret = missing.some((item) => item.requires.some(isSecretRequirement));
  if (lacksSecret) {
    throw new CliError("MISSING_SECRET", EXIT.INVALID, `缺少密钥，拒绝启用：${summary}`, { missing });
  }
  throw new CliError("MISSING_DEPENDENCY", EXIT.INVALID, `缺少依赖，拒绝启用：${summary}`, { missing });
}

function pathRank(file: string, ctx: EngineContext): number {
  if (file === ctx.paths.searxngSettings) return 0;
  if (file === ctx.paths.config) return 1;
  return 2;
}

function normalizeEngineNames(names: readonly string[]): string[] {
  const requested = [...new Set(names.map((name) => name.trim()).filter((name) => name.length > 0))];
  if (requested.length === 0) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "engines enable/disable 至少需要一个引擎名");
  }
  return requested;
}

function assertCanEnable(records: readonly EngineRecord[], ctx: EngineContext): void {
  const retired = records.find(
    (record) => record.group === "searxng" && isRetiredCommercialSearxngEngine(record.name),
  );
  if (retired) {
    throw new CliError(
      "CONFIG_INVALID",
      EXIT.INVALID,
      `SearXNG 商业源 ${retired.id} 已退出，不再支持启用；请改用网关原生源`,
      { engine: retired.id },
    );
  }
  checkRequirements(records, ctx);
}

function planEngineWrites(
  changes: readonly EngineChange[],
  ctx: EngineContext,
): EngineWrite[] {
  const writes: EngineWrite[] = [];
  const seenPaths = new Set<string>();
  for (const store of STORES) {
    const own = changes.filter((change) => store.groups.includes(change.group));
    if (own.length === 0) continue;
    for (const write of store.plan(own, ctx).writes) {
      if (seenPaths.has(write.path)) {
        throw new CliError("CONFIG_INVALID", EXIT.INVALID, `多个引擎写入同一文件：${write.path}`);
      }
      seenPaths.add(write.path);
      writes.push(write);
    }
  }
  return writes;
}

function validateEngineWrites(writes: readonly EngineWrite[], ctx: EngineContext): void {
  const configWrite = writes.find((write) => write.path === ctx.paths.config);
  if (!configWrite) return;
  validateConfigTexts({
    configText: configWrite.text,
    secretsText: readTextIfExists(ctx.paths.secrets),
  });
}

function restoreWrittenFile(
  file: string,
  originals: ReadonlyMap<string, string | undefined>,
): void {
  try {
    const original = originals.get(file);
    if (original === undefined) fs.unlinkSync(file);
    else writeFileAtomic(file, original);
  } catch {
    // 恢复失败不覆盖原始写入错误
  }
}

function writeEngineWrites(ordered: readonly EngineWrite[], ctx: EngineContext): void {
  const originals = new Map<string, string | undefined>();
  for (const write of ordered) originals.set(write.path, readTextIfExists(write.path));

  const written: string[] = [];
  try {
    for (const write of ordered) {
      if (write.path === ctx.paths.config) writeConfigFile(write.path, write.text);
      else writeFileAtomic(write.path, write.text);
      written.push(write.path);
    }
  } catch (error) {
    for (const file of written.reverse()) restoreWrittenFile(file, originals);
    throw error;
  }
}

/**
 * 批量启用/禁用：先解析、校验依赖并生成全部写入计划，任一步失败不写任何文件；
 * 通过后按 searxng settings.yml → gateway.yaml 顺序落盘，任一步写失败恢复已写文件。
 * 调用方负责整栈重启一次。
 */
export function setEngines(
  root: string,
  names: readonly string[],
  enabled: boolean,
  options: { knownSearxng?: Iterable<string> } = {},
): { changed: string[] } {
  const requested = normalizeEngineNames(names);

  const ctx = loadEngineContext(root);
  const knownSearxng = new Set(options.knownSearxng ?? []);
  const records = resolveRecords(requested, localRecords(ctx), knownSearxng);

  if (enabled) assertCanEnable(records, ctx);

  const changes: EngineChange[] = records.map((record) => ({
    group: record.group,
    name: record.name,
    enabled,
  }));

  const writes = planEngineWrites(changes, ctx);
  validateEngineWrites(writes, ctx);

  const ordered = [...writes].sort((a, b) => pathRank(a.path, ctx) - pathRank(b.path, ctx));
  writeEngineWrites(ordered, ctx);

  return { changed: requested };
}
