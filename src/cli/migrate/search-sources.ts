/**
 * 商业搜索源与旧路由配置迁移（K-02 / K-03 / K-04 / D-07）。
 *
 * - 检查/预览：展示迁移前后有效路由差异、未映射旧引擎名、凭据冲突、SearXNG 重复调用风险、额度台账映射；
 * - 应用：幂等写入配置/凭据/停用本地 SearXNG 重复引擎，并保存可回滚快照（0600）；
 * - 回滚：恢复迁移前文件；报告与日志绝不输出密钥值。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import YAML, { isMap, isScalar, isSeq } from "yaml";
import { CliError, EXIT } from "../errors.js";
import { loadEngineContext } from "../engines/context.js";
import { asObject, stringArray } from "../engines/shared.js";
import { isRetiredCommercialSearxngEngine } from "../../engines/searxng-policy.js";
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
import { resolveSearxngApiKey } from "../config/searxng.js";
import { validateConfigTexts } from "../config/validate.js";
import { resolveSecretValue } from "../../settings/secret-ref.js";
import { secretEnvNameForPath } from "../../settings/secrets.js";

export interface LegacyEngineMapping {
  legacy: string;
  sourceId: string;
  sourceKey: string;
  searxngEngines: string[];
  enabledPath?: readonly string[];
}

export const LEGACY_SOURCE_MAPPINGS: readonly LegacyEngineMapping[] = [
  {
    legacy: "exaapi",
    sourceId: "gateway.search:exa",
    sourceKey: "exa",
    searxngEngines: ["exaapi"],
    enabledPath: ["search", "exa", "enabled"],
  },
  {
    legacy: "exa",
    sourceId: "gateway.search:exa",
    sourceKey: "exa",
    searxngEngines: ["exaapi"],
    enabledPath: ["search", "exa", "enabled"],
  },
  {
    legacy: "tavily",
    sourceId: "gateway.search:tavily",
    sourceKey: "tavily",
    searxngEngines: ["tavily"],
    enabledPath: ["search", "tavily", "enabled"],
  },
  {
    legacy: "firecrawl",
    sourceId: "gateway.search:firecrawl",
    sourceKey: "firecrawl",
    searxngEngines: ["firecrawl"],
    enabledPath: ["search", "firecrawl", "enabled"],
  },
  {
    legacy: "zhihu",
    sourceId: "gateway.search:zhihu",
    sourceKey: "zhihu",
    searxngEngines: ["zhihu"],
    enabledPath: ["search", "zhihu", "site", "enabled"],
  },
  {
    legacy: "zhihu web",
    sourceId: "gateway.search:zhihu_web",
    sourceKey: "zhihu",
    searxngEngines: ["zhihu web"],
    enabledPath: ["search", "zhihu", "web", "enabled"],
  },
  {
    legacy: "zhihu_web",
    sourceId: "gateway.search:zhihu_web",
    sourceKey: "zhihu",
    searxngEngines: ["zhihu web"],
    enabledPath: ["search", "zhihu", "web", "enabled"],
  },
  {
    legacy: "zhihu-web",
    sourceId: "gateway.search:zhihu_web",
    sourceKey: "zhihu",
    searxngEngines: ["zhihu web"],
    enabledPath: ["search", "zhihu", "web", "enabled"],
  },
];

const MAPPING_BY_LEGACY = new Map(
  LEGACY_SOURCE_MAPPINGS.map((mapping) => [mapping.legacy.toLowerCase(), mapping]),
);
const MAPPING_BY_SOURCE = new Map<string, LegacyEngineMapping>();
for (const mapping of LEGACY_SOURCE_MAPPINGS) {
  if (!MAPPING_BY_SOURCE.has(mapping.sourceId)) MAPPING_BY_SOURCE.set(mapping.sourceId, mapping);
}

function normalizeRetiredEngineName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_\s]+/g, " ");
}

const MAPPING_BY_NORMALIZED_LEGACY = new Map<string, LegacyEngineMapping>();
for (const mapping of LEGACY_SOURCE_MAPPINGS) {
  MAPPING_BY_NORMALIZED_LEGACY.set(normalizeRetiredEngineName(mapping.legacy), mapping);
}

function mappingForLegacyEngineName(name: string): LegacyEngineMapping | undefined {
  return (
    MAPPING_BY_LEGACY.get(name.trim().toLowerCase()) ??
    MAPPING_BY_NORMALIZED_LEGACY.get(normalizeRetiredEngineName(name))
  );
}

function mappingForRetiredEngine(
  name: string,
  engine: string,
): LegacyEngineMapping | undefined {
  for (const value of [name, engine]) {
    if (!value.trim() || !isRetiredCommercialSearxngEngine(value)) continue;
    const mapping = mappingForLegacyEngineName(value);
    if (mapping) return mapping;
  }
  return undefined;
}

function isRetiredQuotaPluginName(name: string): boolean {
  return /(?:^|[./_-])quota(?:[./_-]|$)|QuotaPlugin/i.test(name);
}

function scalarString(node: unknown): string | undefined {
  if (typeof node === "string") return node;
  if (isScalar(node) && typeof node.value === "string") return node.value;
  return undefined;
}

interface ManagedRetiredEngineInfo {
  name: string;
  engine?: string;
  enabled: boolean;
  action: "disable" | "remove";
  moduleMissing: boolean;
  hadApiKey: boolean;
  /** 仅内部用于规划凭据迁移/清理，绝不进入报告。 */
  apiKeyRaw?: string;
  mappedSourceKey?: string;
  mappedSourceId?: string;
}

interface ManagedSearxngCleanupPlan {
  exists: boolean;
  changed: boolean;
  nextText?: string;
  settingsLabel: string;
  entries: ManagedRetiredEngineInfo[];
  pluginsRemoved: string[];
  warnings: string[];
}

/**
 * 项目托管本地 settings.yml 的离线清理计划：
 * - 所有历史商业适配器（按 searxng-policy 判定，含 youcom）停用并删除本地 api_key；
 * - 若源码树中对应自定义适配器文件已删除，则删除该引擎条目，避免 SearXNG 启动失败；
 * - 删除已移除的旧 quota 插件条目；不改外部 SearXNG 服务。
 */
function planManagedSearxngCleanup(
  root: string,
  settingsFile: string,
): ManagedSearxngCleanupPlan {
  const settingsLabel = relativeFile(root, settingsFile);
  if (!fs.existsSync(settingsFile)) {
    return { exists: false, changed: false, settingsLabel, entries: [], pluginsRemoved: [], warnings: [] };
  }
  const { doc } = readYamlDocument(settingsFile);
  let changed = false;
  const entries: ManagedRetiredEngineInfo[] = [];
  const sourceEnginesDir = path.join(root, "data", "deps", "searxng", "src", "searx", "engines");
  const sourceDirExists = fs.existsSync(sourceEnginesDir);

  const enginesNode = doc.get("engines", true) as unknown;
  if (isSeq(enginesNode)) {
    const kept: unknown[] = [];
    for (const item of enginesNode.items) {
      if (!isMap(item)) {
        kept.push(item);
        continue;
      }
      const rawName = item.get("name");
      const rawEngine = item.get("engine");
      const name = typeof rawName === "string" ? rawName.trim() : "";
      const engineName = typeof rawEngine === "string" ? rawEngine.trim() : "";
      const retired =
        (name.length > 0 && isRetiredCommercialSearxngEngine(name)) ||
        (engineName.length > 0 && isRetiredCommercialSearxngEngine(engineName));
      if (!retired) {
        kept.push(item);
        continue;
      }
      const enabled = item.get("disabled") !== true;
      const hadApiKey = item.has("api_key");
      const apiKeyNode = item.get("api_key");
      const apiKeyRaw =
        typeof apiKeyNode === "string"
          ? apiKeyNode
          : apiKeyNode === undefined || apiKeyNode === null
            ? ""
            : String(apiKeyNode);
      const moduleName = engineName || name;
      const moduleMissing =
        sourceDirExists &&
        moduleName.length > 0 &&
        !fs.existsSync(path.join(sourceEnginesDir, `${moduleName}.py`));
      const mapping = mappingForRetiredEngine(name, engineName);
      entries.push({
        name: name || engineName,
        ...(engineName ? { engine: engineName } : {}),
        enabled,
        action: moduleMissing ? "remove" : "disable",
        moduleMissing,
        hadApiKey,
        ...(hadApiKey ? { apiKeyRaw } : {}),
        ...(mapping ? { mappedSourceKey: mapping.sourceKey, mappedSourceId: mapping.sourceId } : {}),
      });
      if (moduleMissing) {
        changed = true;
        continue;
      }
      if (item.get("disabled") !== true) {
        item.set("disabled", true);
        changed = true;
      }
      if (hadApiKey) {
        item.delete("api_key");
        changed = true;
      }
      kept.push(item);
    }
    if (kept.length !== enginesNode.items.length) {
      enginesNode.items = kept;
      changed = true;
    }
  }

  const pluginsRemoved: string[] = [];
  const pluginsNode = doc.get("plugins", true) as unknown;
  if (isMap(pluginsNode)) {
    const keptPairs = [];
    for (const pair of pluginsNode.items) {
      const key = scalarString(pair.key) ?? "";
      if (isRetiredQuotaPluginName(key)) {
        pluginsRemoved.push(key);
        changed = true;
        continue;
      }
      keptPairs.push(pair);
    }
    if (keptPairs.length !== pluginsNode.items.length) pluginsNode.items = keptPairs;
  } else if (isSeq(pluginsNode)) {
    const keptItems = [];
    for (const item of pluginsNode.items) {
      const names: string[] = [];
      const direct = scalarString(item);
      if (direct !== undefined) names.push(direct);
      else if (isMap(item)) {
        for (const pair of item.items) {
          const key = scalarString(pair.key);
          if (key !== undefined) names.push(key);
        }
      }
      if (names.some(isRetiredQuotaPluginName)) {
        pluginsRemoved.push(...names);
        changed = true;
        continue;
      }
      keptItems.push(item);
    }
    if (keptItems.length !== pluginsNode.items.length) pluginsNode.items = keptItems;
  }

  const warnings: string[] = [];
  for (const entry of entries) {
    if (!(entry.enabled || entry.hadApiKey || entry.action === "remove")) continue;
    const actionText =
      entry.action === "remove" ? "删除该历史商业适配器条目" : "停用该历史商业引擎";
    const credText = entry.hadApiKey ? "并清除其本地凭据（不输出值）" : "";
    const mappedText = entry.mappedSourceId
      ? `；网关原生源 ${entry.mappedSourceId} 仅在旧路由选中时迁移，不会因本地凭据自动启用或覆盖现有密钥`
      : "";
    warnings.push(
      `本地 SearXNG 托管配置发现历史商业引擎 ${entry.name}${
        entry.engine && entry.engine !== entry.name ? `（engine=${entry.engine}）` : ""
      }：应用迁移会${actionText}${credText}${mappedText}。`,
    );
  }
  if (pluginsRemoved.length > 0) {
    warnings.push(
      `本地 SearXNG 托管配置发现旧 quota 插件 ${[...new Set(pluginsRemoved)].join("、")}：应用迁移会移除该插件条目，避免升级后因插件文件已删除而启动失败。`,
    );
  }

  return {
    exists: true,
    changed,
    ...(changed && doc ? { nextText: documentToText(doc) } : {}),
    settingsLabel,
    entries,
    pluginsRemoved,
    warnings,
  };
}

const LEGACY_SEARCH_THRESHOLD_KEYS = ["resident_quota_floor", "quota_tight_threshold"] as const;

/** 回滚恢复旧格式配置时提示所需的兼容程序版本（不承诺新运行时可读）。 */
const LEGACY_ROLLBACK_COMPAT_WARNING =
  "回滚恢复的是迁移前的旧格式配置（含旧 search.engines 等已废弃键）；该格式需要兼容版本（升级前的 0.4.x 网关）才能加载，当前新运行时不再承诺兼容旧格式。";

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.resolve(os.homedir(), p.slice(2));
  return p;
}

function toEnvRef(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("env:")) return trimmed;
  const match = trimmed.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (match) return `env:${match[1]}`;
  return raw;
}

function resolvedEqual(a: string, b: string, env: NodeJS.ProcessEnv): boolean {
  const ra = resolveSearxngApiKey(toEnvRef(a), env);
  const rb = resolveSecretValue(toEnvRef(b), env);
  if (ra.length > 0 && rb.length > 0) return ra === rb;
  return toEnvRef(a).trim() === toEnvRef(b).trim();
}

export interface MigrationReport {
  action: "check" | "apply" | "rollback";
  dry_run: boolean;
  id?: string;
  already_migrated?: boolean;
  already_rolled_back?: boolean;
  changed_files: string[];
  config_changes: Array<{ path: string; action: string; description: string }>;
  sources: Array<{
    source: string;
    source_id?: string;
    legacy_engines: string[];
    status: "mapped" | "unmapped" | "filtered";
    role?: string;
    warnings: string[];
  }>;
  credentials: Array<{
    source: string;
    source_id?: string;
    target_path: string;
    action: "copy" | "preserve" | "conflict" | "none";
    from_engine?: string;
    value_source?: "searxng" | "env_ref" | "gateway" | "none";
    env_fallback?: string;
    /** 是否出现在本次迁移的旧路由选择范围内；false 仅作预检报告，不启用也不改写。 */
    authorized?: boolean;
  }>;
  route_diff: Array<{
    category: string;
    before: { mode: string; resident: string[]; rotating: string[]; fanout: number };
    after: { mode: string; resident: string[]; rotating: string[]; fallback: string[]; order: string[] };
    added_sources: string[];
    removed_sources: string[];
    warnings: string[];
  }>;
  searxng_duplicate_risk: {
    engines: Array<{
      name: string;
      enabled: boolean;
      mapped_source?: string;
      risk: boolean;
      retired?: boolean;
      action?: "disable" | "remove";
      credential_cleared?: boolean;
    }>;
    warnings: string[];
    affected_routes: string[];
  };
  quota: {
    ledger_path: string;
    tracked: Array<{ account: string; legacy_keys: string[]; present: boolean }>;
    preserved: boolean;
  };
  warnings: string[];
}

export interface MigrationState {
  schema: 1;
  id: string;
  created_at: string;
  status: "applied" | "rolled_back";
  rolled_back_at?: string;
  source_filter?: string[];
  before: {
    config_text: string;
    secrets_exists: boolean;
    secrets_text: string;
    searxng_settings_exists: boolean;
    searxng_settings_text: string;
  };
  summary: {
    config_changes: string[];
    credential_actions: Array<{ source: string; target_path: string; action: string }>;
    warnings: string[];
  };
}

function migrationsDir(root: string): string {
  return path.join(root, "data", "migrations", "search-sources");
}

function writeSecureFile(file: string, text: string, mode: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    /* ignore */
  }
  fs.renameSync(tmp, file);
}

function relativeFile(root: string, file: string): string {
  return path.relative(root, file) || file;
}

interface PlanInternal {
  report: MigrationReport;
  nextConfigText?: string;
  nextSecretsText?: string;
  nextSearxngSettingsText?: string;
  changedFiles: string[];
}

function planMigration(root: string, onlySources: string[] | undefined): PlanInternal {
  const ctx = loadEngineContext(root);
  const configDoc = ctx.config.doc;
  const secretsDoc = readYamlDocument(ctx.paths.secrets);
  const search = asObject(ctx.configPlain.search);
  const legacyEnginesRaw = search.engines;
  const hasLegacyEnginesKey = Object.prototype.hasOwnProperty.call(search, "engines");
  const legacyResident: string[] = [];
  const legacyRotating: string[] = [];
  if (Array.isArray(legacyEnginesRaw)) {
    // 旧版平铺数组等价于「全部轮换、resident 为空」。
    legacyRotating.push(
      ...stringArray(legacyEnginesRaw)
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    );
  } else {
    const engines = asObject(legacyEnginesRaw);
    legacyResident.push(
      ...stringArray(engines.resident)
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    );
    legacyRotating.push(
      ...stringArray(engines.rotating)
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    );
  }
  const presentLegacyThresholds = LEGACY_SEARCH_THRESHOLD_KEYS.filter((key) =>
    Object.prototype.hasOwnProperty.call(search, key),
  );
  const routing = asObject(search.routing);
  const routingCategories = asObject(routing.categories);
  const generalExisting = asObject(routingCategories.general);
  const hasExistingPolicies = Object.keys(routingCategories).length > 0;
  const env = process.env;
  const warnings: string[] = [];

  const settingsCleanup = planManagedSearxngCleanup(root, ctx.paths.searxngSettings);
  const cleanupByName = new Map(settingsCleanup.entries.map((entry) => [entry.name, entry]));
  const quotaLedgerPathRaw =
    typeof search.quota_ledger_path === "string" && search.quota_ledger_path
      ? search.quota_ledger_path
      : "~/.config/agent-search/quota.json";
  const quotaLedgerPath = expandHome(quotaLedgerPathRaw);
  const quotaEntries: Record<string, unknown> = (() => {
    try {
      const parsed = JSON.parse(fs.readFileSync(quotaLedgerPath, "utf8")) as Record<string, unknown>;
      return asObject(parsed.engines);
    } catch {
      return {};
    }
  })();

  const accountOfSource: Record<string, string> = {
    "gateway.search:exa": "exa",
    "gateway.search:tavily": "tavily",
    "gateway.search:firecrawl": "firecrawl",
    "gateway.search:zhihu": "zhihu",
    "gateway.search:zhihu_web": "zhihu",
  };
  const only = onlySources && onlySources.length > 0 ? new Set(onlySources) : undefined;
  const onlyAllows = (mapping: LegacyEngineMapping | undefined): boolean => {
    if (!mapping) return true;
    if (!only) return true;
    return only.has(mapping.sourceId) || only.has(mapping.sourceKey);
  };
  const quota = {
    ledger_path: quotaLedgerPath,
    tracked: Object.entries(accountOfSource)
      .filter(([sourceId]) => {
        if (!onlySources || onlySources.length === 0) return true;
        if (onlySources.includes(sourceId)) return true;
        return LEGACY_SOURCE_MAPPINGS.some(
          (mapping) => mapping.sourceId === sourceId && onlyAllows(mapping),
        );
      })
      .map(([sourceId, account]) => {
        const legacyKeys: string[] = [];
        for (const mapping of LEGACY_SOURCE_MAPPINGS) {
          if (mapping.sourceId === sourceId) {
            for (const legacyKey of [mapping.legacy, ...mapping.searxngEngines]) {
              if (!legacyKeys.includes(legacyKey)) legacyKeys.push(legacyKey);
            }
          }
        }
        return {
          account,
          legacy_keys: [...new Set(legacyKeys)],
          present: legacyKeys.some((key) => Object.prototype.hasOwnProperty.call(quotaEntries, key)),
        };
      }),
    preserved: true,
  };

  const legacyEntries: Array<{ role: "resident" | "rotating"; name: string }> = [
    ...legacyResident.map((name) => ({ role: "resident" as const, name })),
    ...legacyRotating.map((name) => ({ role: "rotating" as const, name })),
  ];
  const legacySecretTargetPath = (sourceKey: string) => `secrets.search.${sourceKey}.api_key`;

  // 旧商业引擎若已退出且没有网关原生替代（如 youcom），拒绝保留为可用的 searxng:<name>。
  for (const entry of legacyEntries) {
    if (!isRetiredCommercialSearxngEngine(entry.name)) continue;
    if (mappingForLegacyEngineName(entry.name)) continue;
    throw new CliError(
      "CONFIG_INVALID",
      EXIT.INVALID,
      `旧商业引擎 ${entry.name} 已退出 SearXNG 且没有网关原生替代；拒绝迁移为可用的 searxng:${entry.name}，请先从旧配置移除该引擎。`,
    );
  }

  // 之前以 searxng:<旧名> 留在策略里的商业引擎，可继续切换到原生源。
  const existingResident = stringArray(generalExisting.resident);
  const existingRotating = stringArray(generalExisting.rotating);
  const existingFallback = stringArray(generalExisting.fallback);
  const existingOrder = stringArray(generalExisting.order);
  for (const ref of [...existingResident, ...existingRotating, ...existingFallback, ...existingOrder]) {
    if (!ref.startsWith("searxng:")) continue;
    const name = ref.slice("searxng:".length);
    if (!isRetiredCommercialSearxngEngine(name)) continue;
    if (mappingForLegacyEngineName(name)) continue;
    throw new CliError(
      "CONFIG_INVALID",
      EXIT.INVALID,
      `旧路由仍引用已退出且无网关原生替代的商业引擎 searxng:${name}；拒绝保留为可用路径，请先从旧配置移除。`,
    );
  }
  if (only) {
    const blocked = new Set<string>();
    for (const entry of legacyEntries) {
      const mapping = mappingForLegacyEngineName(entry.name);
      if (mapping && !onlyAllows(mapping)) blocked.add(entry.name);
    }
    for (const ref of [...existingResident, ...existingRotating, ...existingFallback, ...existingOrder]) {
      if (!ref.startsWith("searxng:")) continue;
      const name = ref.slice("searxng:".length);
      const mapping = mappingForLegacyEngineName(name);
      if (mapping && !onlyAllows(mapping)) blocked.add(name);
    }
    if (blocked.size > 0) {
      throw new CliError(
        "CONFIG_INVALID",
        EXIT.INVALID,
        `--only 不能继续保留商业源的旧 SearXNG 路径，本次迁移不完整：未选择的商业源 ${[...blocked].join("、")}。请将它们一并加入 --only，或去掉 --only 执行完整迁移。`,
      );
    }
  }
  const pendingEntries: Array<{ role: "resident" | "rotating" | "fallback"; name: string; ref: string }> = [];
  for (const [role, list] of [
    ["resident", existingResident],
    ["rotating", existingRotating],
    ["fallback", existingFallback],
  ] as const) {
    for (const ref of list) {
      if (!ref.startsWith("searxng:")) continue;
      const name = ref.slice("searxng:".length);
      const mapping = mappingForLegacyEngineName(name);
      if (!mapping || !onlyAllows(mapping)) continue;
      if (pendingEntries.some((item) => item.ref === ref && item.role === role)) continue;
      pendingEntries.push({ role, name, ref });
    }
  }

  // 凭据预检（与 requires 的 sourceKey 对应）：
  // - 选中迁移的源：规划 copy/preserve/conflict；
  // - 旧列表外（或未选中）但已配置凭据的商业源：只报告，不启用、不改写、不写 secrets。
  const credentials: MigrationReport["credentials"] = [];
  const credentialWrites: Array<{ path: string[]; value: string }> = [];
  const allCredentialSourceKeys = [...new Set(LEGACY_SOURCE_MAPPINGS.map((m) => m.sourceKey))];
  const sourceIdByKey = new Map<string, string>();
  for (const mapping of LEGACY_SOURCE_MAPPINGS) {
    if (!sourceIdByKey.has(mapping.sourceKey)) sourceIdByKey.set(mapping.sourceKey, mapping.sourceId);
  }
  const listedSourceKeys = new Set<string>();
  const credentialSourceKeys = new Set<string>();
  for (const entry of [...legacyEntries, ...pendingEntries]) {
    const mapping = mappingForLegacyEngineName(entry.name);
    if (mapping) {
      listedSourceKeys.add(mapping.sourceKey);
      if (onlyAllows(mapping)) credentialSourceKeys.add(mapping.sourceKey);
    }
  }
  for (const sourceKey of allCredentialSourceKeys) {
    const targetPath = ["search", sourceKey, "api_key"];
    const targetPathLabel = legacySecretTargetPath(sourceKey);
    const targetRaw = getYamlPath(secretsDoc.doc, targetPath);
    const sourcesValues: Array<{ engine: string; raw: string }> = [];
    for (const info of settingsCleanup.entries) {
      if (info.mappedSourceKey !== sourceKey) continue;
      if (info.apiKeyRaw === undefined || info.apiKeyRaw.trim().length === 0) continue;
      if (sourcesValues.some((item) => item.engine === info.name)) continue;
      sourcesValues.push({ engine: info.name, raw: info.apiKeyRaw });
    }
    const envFallbackName = secretEnvNameForPath(targetPath);
    const sourceId = sourceIdByKey.get(sourceKey);
    const baseReport = {
      source: sourceKey,
      ...(sourceId ? { source_id: sourceId } : {}),
      target_path: targetPathLabel,
      ...(envFallbackName ? { env_fallback: envFallbackName } : {}),
    };
    const targetHasValue = typeof targetRaw === "string" && targetRaw.trim().length > 0;
    if (!credentialSourceKeys.has(sourceKey)) {
      if (sourcesValues.length === 0 && !targetHasValue) continue;
      const first = sourcesValues[0];
      const valueSource: "env_ref" | "searxng" | "gateway" = first
        ? toEnvRef(first.raw).startsWith("env:")
          ? "env_ref"
          : "searxng"
        : "gateway";
      credentials.push({
        ...baseReport,
        action: "none",
        ...(first ? { from_engine: first.engine } : {}),
        value_source: valueSource,
        authorized: false,
      });
      warnings.push(
        `发现商业源 ${sourceKey} 的已配置凭据（${targetPathLabel}），但该源${
          listedSourceKeys.has(sourceKey) ? "不在本次 --only 范围" : "不在旧 search.engines 列表中"
        }；发现凭据不等于授权启用，迁移不会启用、加入路由或改写该源凭据。`,
      );
      continue;
    }
    if (sourcesValues.length === 0) {
      credentials.push({
        ...baseReport,
        action: "none",
        value_source: "none",
        authorized: true,
      });
      continue;
    }
    // 多个旧引擎指向同一账户（zhihu / zhihu web）且值不同 → 冲突，不覆盖。
    const first = sourcesValues[0]!;
    const differing = sourcesValues.find((item) => !resolvedEqual(item.raw, first.raw, env));
    if (differing) {
      credentials.push({
        ...baseReport,
        action: "conflict",
        from_engine: first.engine,
        value_source: "searxng",
        authorized: true,
      });
      warnings.push(
        `SearXNG 引擎 ${first.engine} 与 ${differing.engine} 的凭据不一致；${targetPathLabel} 不会自动选择其一，请人工确认。`,
      );
      continue;
    }
    const migratedRef = toEnvRef(first.raw);
    const isEnvRef = migratedRef.startsWith("env:");
    if (targetHasValue) {
      if (resolvedEqual(targetRaw, first.raw, env)) {
        credentials.push({
          ...baseReport,
          action: "preserve",
          from_engine: first.engine,
          value_source: isEnvRef ? "env_ref" : "searxng",
          authorized: true,
        });
      } else {
        credentials.push({
          ...baseReport,
          action: "conflict",
          from_engine: first.engine,
          value_source: isEnvRef ? "env_ref" : "searxng",
          authorized: true,
        });
        warnings.push(
          `${targetPathLabel} 已存在不同有效值，未覆盖；保留现有网关密钥。`,
        );
      }
    } else {
      credentialWrites.push({ path: targetPath, value: migratedRef });
      credentials.push({
        ...baseReport,
        action: "copy",
        from_engine: first.engine,
        value_source: isEnvRef ? "env_ref" : "searxng",
        authorized: true,
      });
    }
  }
  // 无网关原生替代的历史商业适配器（如 youcom）：仅在托管 settings.yml 中预检并清除本地凭据，
  // 不映射到任何网关源，也不写 secrets.yaml。
  const reportedSettingsCredentialSources = new Set<string>();
  for (const info of settingsCleanup.entries) {
    if (info.mappedSourceKey) continue;
    if (info.apiKeyRaw === undefined || info.apiKeyRaw.trim().length === 0) continue;
    const sourceLabel =
      info.engine && isRetiredCommercialSearxngEngine(info.engine)
        ? normalizeRetiredEngineName(info.engine)
        : normalizeRetiredEngineName(info.name);
    if (reportedSettingsCredentialSources.has(sourceLabel)) continue;
    reportedSettingsCredentialSources.add(sourceLabel);
    credentials.push({
      source: sourceLabel,
      target_path: `${settingsCleanup.settingsLabel}#engines.${info.name}.api_key`,
      action: "none",
      from_engine: info.name,
      value_source: toEnvRef(info.apiKeyRaw).startsWith("env:") ? "env_ref" : "searxng",
      authorized: false,
    });
    warnings.push(
      `托管本地 SearXNG 配置中发现历史商业源 ${sourceLabel} 的凭据（${settingsCleanup.settingsLabel} 的引擎 ${info.name}）；迁移只清除本地适配器凭据，不会启用网关源或改写 secrets.yaml。`,
    );
  }

  // 路由计划：旧 engines 列表 → search.routing.categories.general（D-07 显式，保留原范围）。
  const routeMappingEntries: Array<{
    role: "resident" | "rotating" | "fallback";
    legacy: string;
    target: string;
    mapped: boolean;
    mapping?: LegacyEngineMapping;
  }> = [];
  const sourceReports: MigrationReport["sources"] = [];
  const routeWarnings: string[] = [];
  const seenSourceRoles = new Map<string, string>();

  const workEntries = [
    ...legacyEntries,
    ...pendingEntries.map((entry) => ({ role: entry.role, name: entry.name })),
  ];
  for (const entry of workEntries) {
    const mapping = mappingForLegacyEngineName(entry.name);
    if (mapping && !onlyAllows(mapping)) {
      // 上面已拒绝保留商业 SearXNG 路径；这里仅作防御，避免静默扩大或保留旧路径。
      throw new CliError(
        "CONFIG_INVALID",
        EXIT.INVALID,
        `--only 不能继续保留商业源的旧 SearXNG 路径，本次迁移不完整：${entry.name} 未被选中。`,
      );
    }
    if (mapping) {
      const existingRole = seenSourceRoles.get(mapping.sourceId);
      if (existingRole && existingRole !== entry.role) {
        routeWarnings.push(
          `旧配置将源 ${mapping.sourceId}（${entry.name}）同时列入 ${existingRole} 与 ${entry.role}，迁移后保留首次角色 ${existingRole}，请人工确认。`,
        );
        continue;
      }
      seenSourceRoles.set(mapping.sourceId, entry.role);
      routeMappingEntries.push({
        role: entry.role,
        legacy: entry.name,
        target: mapping.sourceId,
        mapped: true,
        mapping,
      });
      sourceReports.push({
        source: entry.name,
        source_id: mapping.sourceId,
        legacy_engines: [entry.name],
        status: "mapped",
        role: entry.role,
        warnings: [],
      });
    } else {
      const preserved = `searxng:${entry.name}`;
      routeMappingEntries.push({
        role: entry.role,
        legacy: entry.name,
        target: preserved,
        mapped: false,
      });
      routeWarnings.push(
        `旧引擎名 "${entry.name}" 无法映射到网关原生源，已保留为 ${preserved}（不静默丢弃，也不会改调其他商业源）。`,
      );
      sourceReports.push({
        source: entry.name,
        legacy_engines: [entry.name],
        status: "unmapped",
        role: entry.role,
        warnings: [`无法映射，保留为 ${preserved}`],
      });
    }
  }

  const needsLegacyListWrite = legacyEntries.length > 0;
  const needsRoleWrite = needsLegacyListWrite || pendingEntries.length > 0;
  const mappedExistingOrder = existingOrder
    .map((item) => {
      if (!item.startsWith("searxng:")) return item;
      const name = item.slice("searxng:".length);
      const mapping = mappingForLegacyEngineName(name);
      return mapping && onlyAllows(mapping) ? mapping.sourceId : item;
    })
    .filter((value, index, list) => list.indexOf(value) === index);
  const needsOrderWrite =
    mappedExistingOrder.length !== existingOrder.length ||
    mappedExistingOrder.some((item, index) => item !== existingOrder[index]);
  const needsRouteWrite = needsRoleWrite || needsOrderWrite;
  const needsLegacyCleanup = hasLegacyEnginesKey || presentLegacyThresholds.length > 0;
  const alreadyMigrated =
    !needsRouteWrite && !needsLegacyCleanup && !settingsCleanup.changed;
  const shouldWriteConfig = needsRouteWrite || needsLegacyCleanup;

  const resident = routeMappingEntries
    .filter((entry) => entry.role === "resident")
    .map((entry) => entry.target);
  const rotating = routeMappingEntries
    .filter((entry) => entry.role === "rotating")
    .map((entry) => entry.target);
  const fallbackTargets = routeMappingEntries
    .filter((entry) => entry.role === "fallback")
    .map((entry) => entry.target);
  const order = [
    ...resident,
    ...rotating,
  ].filter((value, index, list) => list.indexOf(value) === index);

  const beforeRoute = {
    mode: legacyResident.length > 0 || legacyRotating.length > 0 ? "legacy" : "explicit",
    resident: legacyResident.length > 0 ? [...legacyResident] : [...existingResident],
    rotating: legacyRotating.length > 0 ? [...legacyRotating] : [...existingRotating],
    fanout: typeof search.fanout_default === "number" ? search.fanout_default : 1,
  };
  const existingExclude = stringArray(generalExisting.exclude);
  const migratedExistingRefs = new Set<string>();
  for (const ref of [...existingResident, ...existingRotating, ...existingFallback]) {
    if (!ref.startsWith("searxng:")) continue;
    const name = ref.slice("searxng:".length);
    const mapping = mappingForLegacyEngineName(name);
    if (mapping && onlyAllows(mapping)) migratedExistingRefs.add(ref);
  }
  const finalResident = needsRoleWrite
    ? existingResident.filter((item) => !migratedExistingRefs.has(item))
    : [...existingResident];
  if (needsRoleWrite) for (const item of resident) if (!finalResident.includes(item)) finalResident.push(item);
  const finalRotating = needsRoleWrite
    ? existingRotating.filter((item) => !migratedExistingRefs.has(item))
    : [...existingRotating];
  if (needsRoleWrite) for (const item of rotating) if (!finalRotating.includes(item)) finalRotating.push(item);
  const finalFallback = needsRoleWrite
    ? existingFallback.filter((item) => !migratedExistingRefs.has(item))
    : [...existingFallback];
  if (needsRoleWrite) for (const item of fallbackTargets) if (!finalFallback.includes(item)) finalFallback.push(item);
  const finalOrder = needsRoleWrite
    ? mappedExistingOrder.filter((item) => !migratedExistingRefs.has(item))
    : [...mappedExistingOrder];
  if (needsRoleWrite) for (const item of order) if (!finalOrder.includes(item)) finalOrder.push(item);

  const afterRoute = {
    mode: needsLegacyListWrite
      ? "explicit"
      : typeof generalExisting.mode === "string"
        ? generalExisting.mode
        : "auto",
    resident: finalResident,
    rotating: finalRotating,
    fallback: finalFallback,
    order: finalOrder,
  };
  const beforeSet = new Set([...beforeRoute.resident, ...beforeRoute.rotating]);
  const afterSet = new Set([...finalResident, ...finalRotating]);
  const mappedTargetOf = (item: string): string | undefined => {
    const legacyName = item.startsWith("searxng:") ? item.slice("searxng:".length) : item;
    return mappingForLegacyEngineName(legacyName)?.sourceId;
  };
  const routeDiff: MigrationReport["route_diff"] = [
    {
      category: "general",
      before: beforeRoute,
      after: afterRoute,
      added_sources: finalOrder.filter(
        (item) => !beforeSet.has(item) && !beforeSet.has(item.replace(/^searxng:/, "")),
      ),
      removed_sources: [...beforeSet].filter(
        (item) =>
          !afterSet.has(item) &&
          !finalOrder.some((entry) => entry === item || entry === `searxng:${item}` || entry === mappedTargetOf(item)),
      ),
      warnings: [...routeWarnings],
    },
  ];

  // SearXNG 重复计费 / 历史商业适配器清理检查。
  const searxngDuplicateEngines: MigrationReport["searxng_duplicate_risk"]["engines"] = [];
  const duplicateWarnings: string[] = [];
  const affectedRoutes: string[] = [];
  for (const engine of ctx.searxng) {
    const info = cleanupByName.get(engine.name);
    const mapping =
      mappingForLegacyEngineName(engine.name) ??
      (info?.engine ? mappingForLegacyEngineName(info.engine) : undefined);
    const mappedSource = mapping?.sourceId ?? info?.mappedSourceId;
    const retired = info !== undefined || isRetiredCommercialSearxngEngine(engine.name);
    const willMigrate = mappedSource
      ? routeMappingEntries.some(
          (entry) => entry.mapped && entry.mapping?.sourceId === mappedSource,
        )
      : false;
    if (!mappedSource && !willMigrate && !retired) continue;
    const risk = engine.enabled && (willMigrate || retired || Boolean(mappedSource));
    searxngDuplicateEngines.push({
      name: engine.name,
      enabled: engine.enabled,
      ...(mappedSource ? { mapped_source: mappedSource } : {}),
      risk,
      ...(retired ? { retired: true } : {}),
      ...(info ? { action: info.action, credential_cleared: info.hadApiKey } : {}),
    });
    if (willMigrate && engine.enabled) {
      const actionText =
        info?.action === "remove" ? "删除该历史商业适配器条目" : "停用该重复引擎";
      const credText = info?.hadApiKey ? "并清除其本地凭据" : "";
      duplicateWarnings.push(
        `本地 SearXNG 引擎 ${engine.name} 仍处于启用状态，而网关已迁移到 ${mappedSource}；应用迁移会${actionText}${credText}。`,
      );
      if (!affectedRoutes.includes("general")) affectedRoutes.push("general");
    } else if (retired && info && (engine.enabled || info.hadApiKey || info.action === "remove")) {
      const actionText =
        info.action === "remove" ? "删除该历史商业适配器条目" : "停用该历史商业引擎";
      const credText = info.hadApiKey ? "并清除其本地凭据" : "";
      duplicateWarnings.push(
        `本地 SearXNG 历史商业引擎 ${engine.name} 将在迁移中${actionText}${credText}。`,
      );
      if (!affectedRoutes.includes("general")) affectedRoutes.push("general");
    }
  }
  if (!settingsCleanup.exists && routeMappingEntries.some((entry) => entry.mapped)) {
    duplicateWarnings.push(
      "未能读取本地 SearXNG 配置（settings.yml 不存在），无法确认外部 SearXNG 是否仍启用商业引擎；请检查受影响路由 general 的重复调用风险。",
    );
    affectedRoutes.push("general");
  }

  // 构建候选 config / secrets / searxng 文本。
  const nextConfigDoc = YAML.parseDocument(ctx.config.text) as typeof configDoc;
  if (shouldWriteConfig) {
    if (needsRoleWrite) {
      // 仅旧列表迁移写入新的 general 显式策略（D-07）；既有类别策略内的引用替换保留原 mode。
      if (needsLegacyListWrite) {
        setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "mode"], "explicit");
      }
      setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "resident"], finalResident);
      setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "rotating"], finalRotating);
      setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "fallback"], finalFallback);
      setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "exclude"], existingExclude);
      setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "order"], finalOrder);
      // 启用本次已选迁移的原生源；旧列表外仅发现凭据的商业源不会被隐式启用。
      for (const entry of routeMappingEntries) {
        if (!entry.mapped || !entry.mapping?.enabledPath) continue;
        setYamlPath(nextConfigDoc, [...entry.mapping.enabledPath], true);
      }
    } else if (needsOrderWrite) {
      setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "order"], finalOrder);
    }
    // 删除旧路由键与旧专用阈值键，而不是清空后留壳。
    if (hasLegacyEnginesKey) deleteYamlPath(nextConfigDoc, ["search", "engines"]);
    for (const key of presentLegacyThresholds) deleteYamlPath(nextConfigDoc, ["search", key]);
  }
  const nextConfigText = shouldWriteConfig ? documentToText(nextConfigDoc) : undefined;

  const nextSecretsDoc = YAML.parseDocument(secretsDoc.text || "{}") as typeof secretsDoc.doc;
  for (const write of credentialWrites) setYamlPath(nextSecretsDoc, write.path, write.value);
  const nextSecretsText =
    credentialWrites.length > 0 ? documentToText(nextSecretsDoc) : undefined;

  // 清理项目托管本地 SearXNG：停用/删除历史商业适配器、清除本地凭据与旧 quota 插件。
  const nextSearxngSettingsText = settingsCleanup.changed
    ? settingsCleanup.nextText
    : undefined;

  const configChanges: MigrationReport["config_changes"] = [];
  if (needsRoleWrite) {
    configChanges.push({
      path: "search.routing.categories.general",
      action: "set",
      description: needsLegacyListWrite
        ? `旧 resident/rotating 列表迁移为显式 general 路由（resident=${resident.length}, rotating=${rotating.length}）`
        : `既有 general 策略中的旧商业 SearXNG 引用替换为网关原生源（resident=${resident.length}, rotating=${rotating.length}, fallback=${fallbackTargets.length}）`,
    });
    for (const entry of routeMappingEntries) {
      if (entry.mapped && entry.mapping?.enabledPath) {
        configChanges.push({
          path: entry.mapping.enabledPath.join("."),
          action: "set",
          description: `启用迁移后的原生源 ${entry.mapping.sourceId}`,
        });
      }
    }
  } else if (needsOrderWrite) {
    configChanges.push({
      path: "search.routing.categories.general.order",
      action: "set",
      description: "迁移类别优先顺序中残留的 searxng: 商业引擎引用为网关原生源",
    });
  }
  if (hasLegacyEnginesKey) {
    configChanges.push({
      path: "search.engines",
      action: "delete",
      description: "删除旧 search.engines 键，避免新运行时隐式读取已废弃路由",
    });
  }
  for (const key of presentLegacyThresholds) {
    configChanges.push({
      path: `search.${key}`,
      action: "delete",
      description: `删除旧路由专用阈值 ${key}`,
    });
  }
  for (const write of credentialWrites) {
    configChanges.push({
      path: `secrets.${write.path.join(".")}`,
      action: "set",
      description: "从 SearXNG 配置迁移凭据引用（不输出值）",
    });
  }
  if (nextSearxngSettingsText !== undefined) {
    const retiredNames = [...new Set(settingsCleanup.entries.map((entry) => entry.name))];
    const pluginNote =
      settingsCleanup.pluginsRemoved.length > 0
        ? `，旧 quota 插件：${[...new Set(settingsCleanup.pluginsRemoved)].join("、")}`
        : "";
    configChanges.push({
      path: relativeFile(root, ctx.paths.searxngSettings),
      action: "disable_duplicate_engines",
      description:
        `清理本地 SearXNG 历史商业适配器与旧插件（停用/删除并清除本地凭据，不输出密钥值）` +
        `${retiredNames.length > 0 ? `；引擎：${retiredNames.join("、")}` : ""}${pluginNote}`,
    });
  }
  if (needsRoleWrite) {
    for (const entry of routeMappingEntries) {
      if (entry.mapped && entry.mapping) {
        configChanges.push({
          path: `search.routing.categories.general.${entry.role}`,
          action: "add",
          description: `加入 ${entry.mapping.sourceId}`,
        });
      }
    }
  }

  const report: MigrationReport = {
    action: "check",
    dry_run: true,
    ...(alreadyMigrated ? { already_migrated: true } : {}),
    changed_files: [],
    config_changes: configChanges,
    sources: sourceReports,
    credentials,
    route_diff: routeDiff,
    searxng_duplicate_risk: {
      engines: searxngDuplicateEngines,
      warnings: duplicateWarnings,
      affected_routes: affectedRoutes,
    },
    quota,
    warnings: [...settingsCleanup.warnings, ...warnings, ...routeWarnings],
  };

  if (alreadyMigrated) {
    return { report, changedFiles: [] };
  }

  // 若配置/凭据有写入，先跑正式 schema 校验（不落盘）。
  if (nextConfigText !== undefined || nextSecretsText !== undefined) {
    validateConfigTexts({
      configText: nextConfigText ?? ctx.config.text,
      secretsText:
        nextSecretsText ?? (secretsDoc.exists ? secretsDoc.text : undefined),
    });
  }

  const changedFiles: string[] = [];
  if (nextConfigText !== undefined) changedFiles.push(ctx.paths.config);
  if (nextSecretsText !== undefined) changedFiles.push(ctx.paths.secrets);
  if (nextSearxngSettingsText !== undefined) changedFiles.push(ctx.paths.searxngSettings);
  report.changed_files = changedFiles.map((file) => relativeFile(root, file));

  return {
    report,
    ...(nextConfigText !== undefined ? { nextConfigText } : {}),
    ...(nextSecretsText !== undefined ? { nextSecretsText } : {}),
    ...(nextSearxngSettingsText !== undefined ? { nextSearxngSettingsText } : {}),
    changedFiles,
  };
}

export function listMigrationStates(root: string): MigrationState[] {
  const dir = migrationsDir(root);
  if (!fs.existsSync(dir)) return [];
  const entries = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const states: MigrationState[] = [];
  for (const name of entries) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as MigrationState;
      if (parsed && parsed.schema === 1 && typeof parsed.id === "string") states.push(parsed);
    } catch {
      /* 损坏状态文件忽略，不影响读取其它记录 */
    }
  }
  return states;
}

function summarizeState(state: MigrationState): MigrationReport {
  return {
    action: "rollback",
    dry_run: false,
    id: state.id,
    ...(state.status === "rolled_back" ? { already_rolled_back: true } : {}),
    changed_files: [],
    config_changes: [],
    sources: [],
    credentials: [],
    route_diff: [],
    searxng_duplicate_risk: { engines: [], warnings: [], affected_routes: [] },
    quota: { ledger_path: "", tracked: [], preserved: true },
    warnings: [],
  };
}

export function rollbackSearchSourceMigration(
  root: string,
  options: { id?: string; dryRun?: boolean } = {},
): MigrationReport {
  const ctx = loadEngineContext(root);
  const states = listMigrationStates(root);
  let state: MigrationState | undefined;
  if (options.id) {
    state = states.find((item) => item.id === options.id);
  } else {
    state = [...states].reverse().find((item) => item.status === "applied");
  }
  if (!state) {
    throw new CliError(
      "CONFIG_INVALID",
      EXIT.INVALID,
      options.id ? `未找到迁移记录：${options.id}` : "没有可回滚的搜索源迁移记录",
    );
  }
  const report = summarizeState(state);
  if (state.status === "rolled_back") {
    return { ...report, warnings: ["该迁移已回滚，未重复修改文件。"] };
  }
  if (options.dryRun) {
    return {
      ...report,
      dry_run: true,
      warnings: [
        LEGACY_ROLLBACK_COMPAT_WARNING,
        "预演回滚：将恢复迁移前配置/凭据/SearXNG 配置。",
      ],
    };
  }
  // 旧格式配置不由当前 schema 校验（新运行时可能已拒绝旧键）；直接恢复快照，
  // 并通过 warning 明确需要升级前的兼容版本才能读取。
  writeFileAtomic(ctx.paths.config, state.before.config_text);
  if (state.before.secrets_exists) {
    writeSecureFile(ctx.paths.secrets, state.before.secrets_text, 0o600);
  } else if (fs.existsSync(ctx.paths.secrets)) {
    fs.unlinkSync(ctx.paths.secrets);
  }
  if (state.before.searxng_settings_exists) {
    writeFileAtomic(ctx.paths.searxngSettings, state.before.searxng_settings_text);
  }
  state.status = "rolled_back";
  state.rolled_back_at = new Date().toISOString();
  const stateFile = path.join(migrationsDir(root), `${state.id}.json`);
  writeSecureFile(stateFile, JSON.stringify(state, null, 2) + "\n", 0o600);
  const changed = [
    relativeFile(root, ctx.paths.config),
    ...(state.before.secrets_exists || fs.existsSync(ctx.paths.secrets) ? [relativeFile(root, ctx.paths.secrets)] : []),
    ...(state.before.searxng_settings_exists ? [relativeFile(root, ctx.paths.searxngSettings)] : []),
  ];
  return {
    ...report,
    changed_files: changed,
    warnings: [
      LEGACY_ROLLBACK_COMPAT_WARNING,
      "已回滚迁移前的旧配置；若要在当前版本继续使用旧格式，请换用兼容版本或重新执行迁移。",
    ],
  };
}

export function applySearchSourceMigration(
  root: string,
  options: { onlySources?: string[]; dryRun?: boolean } = {},
): MigrationReport {
  const plan = planMigration(root, options.onlySources);
  if (options.dryRun || plan.report.already_migrated || plan.changedFiles.length === 0) {
    return { ...plan.report, action: "check", dry_run: true };
  }
  const ctx = loadEngineContext(root);
  const secretsDoc = readYamlDocument(ctx.paths.secrets);
  const id = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`;
  const state: MigrationState = {
    schema: 1,
    id,
    created_at: new Date().toISOString(),
    status: "applied",
    ...(options.onlySources && options.onlySources.length > 0
      ? { source_filter: [...options.onlySources] }
      : {}),
    before: {
      config_text: ctx.config.text,
      secrets_exists: secretsDoc.exists,
      secrets_text: secretsDoc.text,
      searxng_settings_exists: fs.existsSync(ctx.paths.searxngSettings),
      searxng_settings_text: readTextIfExists(ctx.paths.searxngSettings) ?? "",
    },
    summary: {
      config_changes: plan.report.config_changes.map((item) => `${item.action}:${item.path}`),
      credential_actions: plan.report.credentials.map((item) => ({
        source: item.source,
        target_path: item.target_path,
        action: item.action,
      })),
      warnings: [...plan.report.warnings],
    },
  };
  const dir = migrationsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  writeSecureFile(path.join(dir, `${id}.json`), JSON.stringify(state, null, 2) + "\n", 0o600);

  const written: Array<{ file: string; original: string | undefined; existed: boolean }> = [];
  try {
    if (plan.nextConfigText !== undefined) {
      written.push({ file: ctx.paths.config, original: ctx.config.text, existed: true });
      writeConfigFile(ctx.paths.config, plan.nextConfigText);
    }
    if (plan.nextSecretsText !== undefined) {
      written.push({
        file: ctx.paths.secrets,
        original: secretsDoc.exists ? secretsDoc.text : undefined,
        existed: secretsDoc.exists,
      });
      writeSecureFile(ctx.paths.secrets, plan.nextSecretsText, 0o600);
    }
    if (plan.nextSearxngSettingsText !== undefined) {
      written.push({
        file: ctx.paths.searxngSettings,
        original: readTextIfExists(ctx.paths.searxngSettings),
        existed: fs.existsSync(ctx.paths.searxngSettings),
      });
      writeFileAtomic(ctx.paths.searxngSettings, plan.nextSearxngSettingsText);
    }
  } catch (error) {
    for (const item of written.reverse()) {
      try {
        if (item.existed && item.original !== undefined) writeFileAtomic(item.file, item.original);
        else if (!item.existed && fs.existsSync(item.file)) fs.unlinkSync(item.file);
      } catch {
        /* 恢复失败不覆盖原始写入错误 */
      }
    }
    throw error;
  }
  return { ...plan.report, action: "apply", dry_run: false, id };
}

export function checkSearchSourceMigration(
  root: string,
  options: { onlySources?: string[] } = {},
): MigrationReport {
  return planMigration(root, options.onlySources).report;
}

export { deleteYamlPath };
