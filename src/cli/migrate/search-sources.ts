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
import YAML from "yaml";
import { CliError, EXIT } from "../errors.js";
import { loadEngineContext } from "../engines/context.js";
import { asObject, stringArray } from "../engines/shared.js";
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
import { renderSearxngEngineStates, resolveSearxngApiKey } from "../config/searxng.js";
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
    target_path: string;
    action: "copy" | "preserve" | "conflict" | "none";
    from_engine?: string;
    value_source?: "searxng" | "env_ref" | "none";
    env_fallback?: string;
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
    engines: Array<{ name: string; enabled: boolean; mapped_source?: string; risk: boolean }>;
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
  const engines = asObject(search.engines);
  const legacyResident = stringArray(engines.resident);
  const legacyRotating = stringArray(engines.rotating);
  const routing = asObject(search.routing);
  const routingCategories = asObject(routing.categories);
  const generalExisting = asObject(routingCategories.general);
  const hasExistingPolicies = Object.keys(routingCategories).length > 0;
  const env = process.env;
  const warnings: string[] = [];

  const searxngEngineByName = new Map(ctx.searxng.map((engine) => [engine.name, engine]));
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

  // 支持按源分批迁移：之前以 searxng:<旧名> 保留在策略里的商业引擎，可在后续 --only/再次迁移中继续切换。
  const existingResident = stringArray(generalExisting.resident);
  const existingRotating = stringArray(generalExisting.rotating);
  const pendingEntries: Array<{ role: "resident" | "rotating"; name: string; ref: string }> = [];
  for (const [role, list] of [
    ["resident", existingResident],
    ["rotating", existingRotating],
  ] as const) {
    for (const ref of list) {
      if (!ref.startsWith("searxng:")) continue;
      const name = ref.slice("searxng:".length);
      const mapping = MAPPING_BY_LEGACY.get(name.trim().toLowerCase());
      if (!mapping || !onlyAllows(mapping)) continue;
      if (pendingEntries.some((item) => item.ref === ref && item.role === role)) continue;
      pendingEntries.push({ role, name, ref });
    }
  }

  // 凭据计划（与 requires 的 sourceKey 对应）。
  const credentials: MigrationReport["credentials"] = [];
  const credentialWrites: Array<{ path: string[]; value: string }> = [];
  const credentialSourceKeys = new Set<string>();
  for (const entry of [...legacyEntries, ...pendingEntries]) {
    const mapping = MAPPING_BY_LEGACY.get(entry.name.trim().toLowerCase());
    if (mapping) {
      if (!onlyAllows(mapping)) continue;
      credentialSourceKeys.add(mapping.sourceKey);
    }
  }
  // 即使旧列表为空，也检查已启用/配置了凭据的 SearXNG 引擎？
  for (const sourceKey of credentialSourceKeys) {
    const targetPath = ["search", sourceKey, "api_key"];
    const targetPathLabel = legacySecretTargetPath(sourceKey);
    const targetRaw = getYamlPath(secretsDoc.doc, targetPath);
    const mappingEngines = LEGACY_SOURCE_MAPPINGS.filter((m) => m.sourceKey === sourceKey).flatMap(
      (m) => m.searxngEngines,
    );
    const sourcesValues: Array<{ engine: string; raw: string }> = [];
    for (const engineName of [...new Set(mappingEngines)]) {
      const engine = searxngEngineByName.get(engineName);
      if (engine?.apiKey !== undefined && engine.apiKey.trim().length > 0) {
        sourcesValues.push({ engine: engineName, raw: engine.apiKey });
      }
    }
    const envFallbackName = secretEnvNameForPath(targetPath);
    const baseReport = {
      source: sourceKey,
      target_path: targetPathLabel,
      ...(envFallbackName ? { env_fallback: envFallbackName } : {}),
    };
    if (sourcesValues.length === 0) {
      credentials.push({
        ...baseReport,
        action: "none",
        value_source: "none",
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
      });
      warnings.push(
        `SearXNG 引擎 ${first.engine} 与 ${differing.engine} 的凭据不一致；${targetPathLabel} 不会自动选择其一，请人工确认。`,
      );
      continue;
    }
    const migratedRef = toEnvRef(first.raw);
    const isEnvRef = migratedRef.startsWith("env:");
    if (typeof targetRaw === "string" && targetRaw.trim().length > 0) {
      if (resolvedEqual(targetRaw, first.raw, env)) {
        credentials.push({
          ...baseReport,
          action: "preserve",
          from_engine: first.engine,
          value_source: isEnvRef ? "env_ref" : "searxng",
        });
      } else {
        credentials.push({
          ...baseReport,
          action: "conflict",
          from_engine: first.engine,
          value_source: isEnvRef ? "env_ref" : "searxng",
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
      });
    }
  }

  // 路由计划：旧 engines 列表 → search.routing.categories.general（D-07 显式，保留原范围）。
  const routeMappingEntries: Array<{
    role: "resident" | "rotating";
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
    const mapping = MAPPING_BY_LEGACY.get(entry.name.trim().toLowerCase());
    if (mapping && !onlyAllows(mapping)) {
      const preserved = `searxng:${entry.name}`;
      routeMappingEntries.push({
        role: entry.role,
        legacy: entry.name,
        target: preserved,
        mapped: false,
        ...(mapping ? { mapping } : {}),
      });
      sourceReports.push({
        source: entry.name,
        source_id: mapping.sourceId,
        legacy_engines: [entry.name],
        status: "filtered",
        role: entry.role,
        warnings: [`不在本次 --only 范围，保留旧 SearXNG 路径 ${preserved}`],
      });
      continue;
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

  const alreadyMigrated = legacyEntries.length === 0 && pendingEntries.length === 0;
  const shouldWriteConfig = legacyEntries.length > 0 || pendingEntries.length > 0;

  const resident = routeMappingEntries
    .filter((entry) => entry.role === "resident")
    .map((entry) => entry.target);
  const rotating = routeMappingEntries
    .filter((entry) => entry.role === "rotating")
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
  const existingFallback = stringArray(generalExisting.fallback);
  const existingExclude = stringArray(generalExisting.exclude);
  const migratedExistingRefs = new Set<string>();
  for (const ref of [...existingResident, ...existingRotating]) {
    if (!ref.startsWith("searxng:")) continue;
    const name = ref.slice("searxng:".length);
    const mapping = MAPPING_BY_LEGACY.get(name.trim().toLowerCase());
    if (mapping && onlyAllows(mapping)) migratedExistingRefs.add(ref);
  }
  const finalResident = shouldWriteConfig
    ? existingResident.filter((item) => !migratedExistingRefs.has(item))
    : [...existingResident];
  if (shouldWriteConfig) for (const item of resident) if (!finalResident.includes(item)) finalResident.push(item);
  const finalRotating = shouldWriteConfig
    ? existingRotating.filter((item) => !migratedExistingRefs.has(item))
    : [...existingRotating];
  if (shouldWriteConfig) for (const item of rotating) if (!finalRotating.includes(item)) finalRotating.push(item);
  const finalOrder = shouldWriteConfig
    ? stringArray(generalExisting.order).filter((item) => !migratedExistingRefs.has(item))
    : stringArray(generalExisting.order);
  if (shouldWriteConfig) for (const item of order) if (!finalOrder.includes(item)) finalOrder.push(item);

  const afterRoute = {
    mode: "explicit",
    resident: finalResident,
    rotating: finalRotating,
    fallback: existingFallback,
    order: finalOrder,
  };
  const beforeSet = new Set([...beforeRoute.resident, ...beforeRoute.rotating]);
  const afterSet = new Set([...finalResident, ...finalRotating]);
  const mappedTargetOf = (item: string): string | undefined => {
    const legacyName = item.startsWith("searxng:") ? item.slice("searxng:".length) : item;
    return MAPPING_BY_LEGACY.get(legacyName.trim().toLowerCase())?.sourceId;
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

  // SearXNG 重复计费风险检查。
  const searxngDuplicateEngines: MigrationReport["searxng_duplicate_risk"]["engines"] = [];
  const duplicateWarnings: string[] = [];
  const affectedRoutes: string[] = [];
  const settingsFileExists = fs.existsSync(ctx.paths.searxngSettings);
  for (const engine of ctx.searxng) {
    const mapping = MAPPING_BY_LEGACY.get(engine.name.toLowerCase());
    const mappedSource = mapping?.sourceId;
    const willMigrate = mapping
      ? routeMappingEntries.some((entry) => entry.mapped && entry.mapping?.sourceId === mapping.sourceId)
      : false;
    if (!mappedSource && !willMigrate) continue;
    const risk = engine.enabled && willMigrate;
    searxngDuplicateEngines.push({
      name: engine.name,
      enabled: engine.enabled,
      ...(mappedSource ? { mapped_source: mappedSource } : {}),
      risk,
    });
    if (risk) {
      duplicateWarnings.push(
        `本地 SearXNG 引擎 ${engine.name} 仍处于启用状态，而网关已迁移到 ${mappedSource}；应用迁移会停用该重复引擎。`,
      );
      if (!affectedRoutes.includes("general")) affectedRoutes.push("general");
    }
  }
  if (!settingsFileExists && routeMappingEntries.some((entry) => entry.mapped)) {
    duplicateWarnings.push(
      "未能读取本地 SearXNG 配置（settings.yml 不存在），无法确认外部 SearXNG 是否仍启用商业引擎；请检查受影响路由 general 的重复调用风险。",
    );
    affectedRoutes.push("general");
  }

  // 构建候选 config / secrets / searxng 文本。
  const nextConfigDoc = YAML.parseDocument(ctx.config.text) as typeof configDoc;
  if (shouldWriteConfig) {
    // 仅当旧列表/待迁移引用非空时写入新的 general 显式策略（合并已有 general 配置）。
    setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "mode"], "explicit");
    setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "resident"], finalResident);
    setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "rotating"], finalRotating);
    setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "fallback"], existingFallback);
    setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "exclude"], existingExclude);
    setYamlPath(nextConfigDoc, ["search", "routing", "categories", "general", "order"], finalOrder);
    // 启用迁移后的原生源（保留原有 searxng 名称不映射）。
    for (const entry of routeMappingEntries) {
      if (!entry.mapped || !entry.mapping?.enabledPath) continue;
      setYamlPath(nextConfigDoc, [...entry.mapping.enabledPath], true);
    }
    setYamlPath(nextConfigDoc, ["search", "engines", "resident"], []);
    setYamlPath(nextConfigDoc, ["search", "engines", "rotating"], []);
  }
  const nextConfigText = shouldWriteConfig ? documentToText(nextConfigDoc) : undefined;

  const nextSecretsDoc = YAML.parseDocument(secretsDoc.text || "{}") as typeof secretsDoc.doc;
  for (const write of credentialWrites) setYamlPath(nextSecretsDoc, write.path, write.value);
  const nextSecretsText =
    credentialWrites.length > 0 ? documentToText(nextSecretsDoc) : undefined;

  // 停用本地 SearXNG 中已迁移商业引擎（仅 apply 时写；预览也展示计划）。
  let nextSearxngSettingsText: string | undefined;
  if (settingsFileExists && routeMappingEntries.some((entry) => entry.mapped)) {
    const disableNames = new Set<string>();
    for (const entry of routeMappingEntries) {
      if (!entry.mapped || !entry.mapping) continue;
      for (const engineName of entry.mapping.searxngEngines) {
        const engine = searxngEngineByName.get(engineName);
        if (engine && engine.enabled) disableNames.add(engineName);
      }
    }
    if (disableNames.size > 0) {
      const rendered = renderSearxngEngineStates(
        ctx.paths.searxngSettings,
        [...disableNames].map((name) => ({ name, enabled: false })),
      );
      if (rendered.text !== undefined) nextSearxngSettingsText = rendered.text;
    }
  }

  const configChanges: MigrationReport["config_changes"] = [];
  if (shouldWriteConfig) {
    configChanges.push({
      path: "search.routing.categories.general",
      action: "set",
      description: `旧 resident/rotating 列表迁移为显式 general 路由（resident=${resident.length}, rotating=${rotating.length}）`,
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
    configChanges.push({
      path: "search.engines.resident/rotating",
      action: "clear",
      description: "旧引擎列表已迁移，清空避免重复调度",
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
    configChanges.push({
      path: relativeFile(root, ctx.paths.searxngSettings),
      action: "disable_duplicate_engines",
      description: "停用本地 SearXNG 中与原生源重复的商业引擎",
    });
  }
  if (shouldWriteConfig) {
    for (const entry of routeMappingEntries) {
      if (entry.mapping) {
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
    warnings: [...warnings, ...routeWarnings],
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
      warnings: ["预演回滚：将恢复迁移前配置/凭据/SearXNG 配置。"],
    };
  }
  // 恢复备份：先校验配置/凭据，再写回。
  validateConfigTexts({
    configText: state.before.config_text,
    secretsText: state.before.secrets_exists ? state.before.secrets_text : undefined,
  });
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
  return { ...report, changed_files: changed };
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
