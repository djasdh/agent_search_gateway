/**
 * `asg categories list|explain|route|clear`：
 * 与运行期共享同一份能力索引与路由计划（C-04 / M-04 / R-05）。
 */

import type { CommandFn, CommandResult } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import type { Reporter } from "../output.js";
import { takeValue } from "../args.js";
import { restartForConfig } from "../runtime/stack.js";
import { loadExtensions } from "../../extensions/loader.js";
import { setExternalEngineProviders } from "../../engines/registry.js";
import type { EngineProviderContext } from "../../engines/provider.js";
import {
  buildSourceCatalog,
  lookupSource,
  sourceSupportsCategories,
  withLegacySearxngSources,
  type SourceCatalog,
} from "../../engines/source-catalog.js";
import { normalizeCategory } from "../../search/categories.js";
import { GATEWAY_SOURCES } from "../../settings/gateway-sources.js";
import {
  buildRoutePlan,
  formatRoutingIssues,
  validateCategoryPolicy,
  type CategoryRoutingPolicy,
  type SearchRoutingConfig,
} from "../../search/routing.js";
import {
  asObject,
  isRetiredCommercialSearxngEngine,
  stringArray,
} from "../engines/shared.js";
import { loadEngineContext } from "../engines/context.js";
import {
  documentToText,
  readTextIfExists,
  setYamlPath,
  writeConfigFile,
} from "../config/gateway.js";
import { validateConfigTexts } from "../config/validate.js";
import type { Logger } from "../../logger.js";

type RestartFn = (root: string, reporter: Reporter) => Promise<void>;
const defaultRestart: RestartFn = (root, reporter) => restartForConfig(root, reporter);
let restart: RestartFn = defaultRestart;

export function setCategoriesRestartForTests(fn: RestartFn | null): void {
  restart = fn ?? defaultRestart;
}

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

async function loadCatalog(root: string, reporter: Reporter): Promise<{
  ctx: ReturnType<typeof loadEngineContext>;
  catalog: SourceCatalog;
}> {
  const ctx = loadEngineContext(root);
  try {
    const loaded = await loadExtensions(root, {
      logger: extensionLogger(reporter),
      extensionConfig: asObject(ctx.configPlain.extensions),
      extensionSecrets: asObject(ctx.secrets.extensions),
    });
    setExternalEngineProviders(loaded.engines);
  } catch (error) {
    reporter.event({
      event: "log",
      service: "extensions",
      level: "warn",
      message: `扩展加载失败，继续使用内置源：${error instanceof Error ? error.message : String(error)}`,
    });
  }
  const search = asObject(ctx.configPlain.search);
  const reverse = asObject(search.reverse_image);
  const reverseCategory =
    typeof reverse.category === "string" && reverse.category.trim() ? reverse.category.trim() : "search_by_image";
  const providerCtx: EngineProviderContext = {
    config: ctx.configPlain,
    secrets: ctx.secrets,
  };
  const catalog = buildSourceCatalog(providerCtx, { reverseCategory });
  const routingCategories = asObject(asObject(search.routing).categories);
  const legacyEngineRefs: string[] = [];
  for (const rawPolicy of Object.values(routingCategories)) {
    const policy = asObject(rawPolicy);
    for (const key of ["resident", "rotating", "fallback", "exclude", "order"]) {
      for (const item of stringArray(policy[key])) {
        if (item.startsWith("searxng:")) legacyEngineRefs.push(item);
      }
    }
  }
  withLegacySearxngSources(catalog, legacyEngineRefs);
  return { ctx, catalog };
}

function humanCategoryList(catalog: SourceCatalog): string {
  const lines = ["CATEGORY  KIND  OWNER  SOURCES  REQUIRES_QUERY"];
  for (const category of catalog.categories) {
    lines.push(
      [
        category.name,
        category.kind,
        category.owner ?? "-",
        category.sources.length > 0 ? category.sources.join(",") : "-",
        category.requiresQuery ? "yes" : "no",
      ].join("  "),
    );
  }
  return lines.join("\n");
}

function renderRoutePlan(plan: ReturnType<typeof buildRoutePlan>): string {
  const lines: string[] = [];
  lines.push(`category=${plan.category} mode=${plan.mode} signature=${plan.signature.slice(0, 12)}`);
  if (plan.issues.length > 0) {
    for (const issue of plan.issues) lines.push(`issue ${issue.path}: ${issue.message}`);
  }
  for (const candidate of plan.candidates) {
    lines.push(
      `${candidate.sourceId} role=${candidate.role} batch=${candidate.batch} priority=${candidate.priority} enabled=${candidate.enabled} available=${candidate.available}${candidate.skipReason ? ` skip=${candidate.skipReason}` : ""} (${candidate.reason})`,
    );
  }
  return lines.join("\n");
}

const CATEGORY_ROLES = new Set(["resident", "rotating", "fallback", "exclude"]);

async function runList(root: string, reporter: Reporter, args: string[]): Promise<CommandResult> {
  if (args.length > 0) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "用法: asg categories list");
  }
  const { catalog } = await loadCatalog(root, reporter);
  const data = {
    categories: catalog.categories.map((category) => ({
      name: category.name,
      kind: category.kind,
      description: category.description ?? "",
      requires_query: category.requiresQuery,
      ...(category.owner ? { owner: category.owner } : {}),
      ...(category.aliases ? { aliases: [...category.aliases] } : {}),
      sources: [...category.sources],
    })),
    sources: catalog.sources.map((source) => ({
      id: source.id,
      display_name: source.displayName,
      group: source.group,
      kind: source.kind,
      enabled: source.enabled,
      available: source.available,
      ...(source.skipReason ? { skip_reason: source.skipReason } : {}),
      account: source.account,
      categories: source.capabilities.map((cap) => cap.category),
    })),
    conflicts: catalog.conflicts,
    warnings: catalog.warnings,
  };
  return { data, human: humanCategoryList(catalog) };
}

async function runExplain(root: string, reporter: Reporter, args: string[]): Promise<CommandResult> {
  const raw = args[0];
  if (!raw || args.length > 1) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "用法: asg categories explain <category>");
  }
  const category = normalizeCategory(raw);
  const { ctx, catalog } = await loadCatalog(root, reporter);
  const definition = catalog.categoryByName.get(category);
  const search = asObject(ctx.configPlain.search);
  const routing = asObject(search.routing) as unknown as SearchRoutingConfig;
  const reverse = asObject(search.reverse_image);
  const reverseCategory = normalizeCategory(typeof reverse.category === "string" ? reverse.category : "search_by_image");
  const reverseImageSources = category === reverseCategory && reverse.enabled !== false
    ? (reverse.sources === undefined ? GATEWAY_SOURCES : stringArray(reverse.sources))
        .map((name) => `gateway.reverse_image:${name}`).filter((id) => catalog.byId.has(id))
    : [];
  const plan = buildRoutePlan({
    categories: [category],
    query: "*",
    reverseImageSources,
    catalog,
    routing,
    defaultFanout: typeof search.fanout_default === "number" ? search.fanout_default : 1,
    allowUnknownPassthrough: true,
  });
  const data = {
    category: definition
      ? {
          name: definition.name,
          kind: definition.kind,
          description: definition.description ?? "",
          requires_query: definition.requiresQuery,
          ...(definition.owner ? { owner: definition.owner } : {}),
          sources: [...definition.sources],
        }
      : { name: category, kind: "unknown", description: "", requires_query: true, sources: [] },
    policy: plan.policy
      ? {
          mode: plan.policy.mode,
          default_role: plan.policy.defaultRole,
          searxng_role: plan.policy.searxngRole,
          roles: plan.policy.roles,
          exclude: [...plan.policy.exclude],
          order: plan.policy.order,
          fanout: plan.policy.fanout,
        }
      : undefined,
    plan: {
      mode: plan.mode,
      signature: plan.signature,
      resident: plan.resident,
      rotating_batches: plan.rotatingBatches,
      fallback: plan.fallback,
      candidates: plan.candidates,
      issues: plan.issues,
    },
  };
  return { data, human: renderRoutePlan(plan) };
}

function routingCategories(doc: ReturnType<typeof loadEngineContext>["config"]["doc"]): Record<string, CategoryRoutingPolicy> {
  const plain = doc.toJS() as Record<string, unknown> | null;
  const search = asObject(plain?.search);
  const routing = asObject(search.routing);
  return asObject(routing.categories) as Record<string, CategoryRoutingPolicy>;
}

/** 供 categories 与 engines route 共用的类别路由写入逻辑。 */
export async function applyCategoryRoute(
  root: string,
  reporter: Reporter,
  sourceRaw: string,
  categoryRaw: string,
  role: string | undefined,
  clear: boolean,
  restartFn: RestartFn = restart,
): Promise<CommandResult> {
  const usageText = clear
    ? "用法: asg categories clear <source> --category <category>"
    : "用法: asg categories route <source> --category <category> <resident|rotating|fallback|exclude>";
  if (!clear && (!role || !CATEGORY_ROLES.has(role))) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
  }
  const category = normalizeCategory(categoryRaw ?? "");
  if (!category || category.includes(",")) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "--category 需要一个有效类别名");
  }

  const { ctx, catalog } = await loadCatalog(root, reporter);
  const searxngEngineName = (ref: string): string | undefined => {
    const trimmed = ref.trim();
    if (!trimmed.startsWith("searxng:")) return undefined;
    const name = trimmed.slice("searxng:".length).trim();
    return name.length > 0 ? name : undefined;
  };
  const requestedSearxng = searxngEngineName(sourceRaw);
  if (
    !clear &&
    requestedSearxng !== undefined &&
    isRetiredCommercialSearxngEngine(requestedSearxng)
  ) {
    throw new CliError(
      "CONFIG_INVALID",
      EXIT.INVALID,
      `SearXNG 商业源 searxng:${requestedSearxng} 已退出，不再支持类别路由；请改用网关原生源`,
      { engine: `searxng:${requestedSearxng}` },
    );
  }
  // 首次为本地 SearXNG 已有引擎写策略时，catalog 中尚无其描述；
  // 仅按请求的具体引用补充，避免把 settings.yml 里的旧商业源一并引入。
  if (
    requestedSearxng !== undefined &&
    !catalog.byId.has(`searxng:${requestedSearxng}`) &&
    ctx.searxng.some((engine) => engine.name === requestedSearxng)
  ) {
    withLegacySearxngSources(catalog, [`searxng:${requestedSearxng}`]);
  }
  const found = lookupSource(catalog, sourceRaw);
  if (!found.ok) {
    if (found.reason === "ambiguous") {
      throw new CliError(
        "ENGINE_AMBIGUOUS",
        EXIT.INVALID,
        `源标识有歧义：${sourceRaw}（${found.matches.join(", ")}），请使用完整源标识`,
        { engines: found.matches },
      );
    }
    throw new CliError("ENGINE_NOT_FOUND", EXIT.INVALID, `未知源：${sourceRaw}`, {
      engines: [sourceRaw],
    });
  }
  const source = found.source;
  if (
    !clear &&
    source.id.startsWith("searxng:") &&
    isRetiredCommercialSearxngEngine(source.id.slice("searxng:".length))
  ) {
    throw new CliError(
      "CONFIG_INVALID",
      EXIT.INVALID,
      `SearXNG 商业源 ${source.id} 已退出，不再支持类别路由；请改用网关原生源`,
      { engine: source.id },
    );
  }
  if (!clear && role !== "exclude") {
    const knownCategory = catalog.categoryByName.get(category);
    if (knownCategory?.kind === "owned" && knownCategory.owner && knownCategory.owner !== source.id) {
      throw new CliError(
        "CONFIG_INVALID",
        EXIT.INVALID,
        `类别 ${category} 属于源 ${knownCategory.owner}，不能分配给 ${source.id}`,
      );
    }
    if (
      !sourceSupportsCategories(source, [category]) &&
      !(source.isSearxng && (source.searxngEngine !== undefined || !knownCategory))
    ) {
      throw new CliError(
        "CONFIG_INVALID",
        EXIT.INVALID,
        `源 ${source.id} 不支持类别 ${category}`,
      );
    }
  }

  const categories = routingCategories(ctx.config.doc);
  // 复用已存在的大小写变体类别键，避免写入重复键后被运行期先命中的旧键遮蔽。
  const existingKey = Object.keys(categories).find(
    (key) => normalizeCategory(key) === category,
  );
  const storageCategory = existingKey ?? category;
  const current: CategoryRoutingPolicy = { ...(existingKey ? categories[existingKey]! : {}) };
  const lists: Record<"resident" | "rotating" | "fallback" | "exclude", string[]> = {
    resident: stringArray(current.resident),
    rotating: stringArray(current.rotating),
    fallback: stringArray(current.fallback),
    exclude: stringArray(current.exclude),
  };
  const refMatches = (ref: string): boolean => {
    const foundRef = lookupSource(catalog, ref);
    return foundRef.ok && foundRef.source.id === source.id;
  };
  const changedPaths: string[] = [];
  const before = JSON.stringify(lists);
  for (const key of ["resident", "rotating", "fallback", "exclude"] as const) {
    const next = lists[key].filter((ref) => !refMatches(ref));
    if (next.length !== lists[key].length) {
      lists[key] = next;
      changedPaths.push(`search.routing.categories.${category}.${key}`);
    }
  }
  if (!clear) {
    const target = role as "resident" | "rotating" | "fallback" | "exclude";
    if (!lists[target].some((ref) => ref === source.id)) {
      lists[target] = [...lists[target], source.id];
      if (!changedPaths.includes(`search.routing.categories.${category}.${target}`)) {
        changedPaths.push(`search.routing.categories.${category}.${target}`);
      }
    }
  }
  const after = JSON.stringify(lists);
  if (before === after) {
    return {
      data: {
        source: source.id,
        category,
        routing: clear ? [] : [role!],
        changed: [],
        restart: "none",
        restarted: false,
      },
      human: clear
        ? `路由未变化: ${source.id} 未在类别 ${category} 中`
        : `路由未变化: ${source.id} 在类别 ${category} 中已是 ${role}`,
    };
  }

  const nextPolicy: CategoryRoutingPolicy = {
    ...current,
    resident: lists.resident,
    rotating: lists.rotating,
    fallback: lists.fallback,
    exclude: lists.exclude,
  };
  const issues = validateCategoryPolicy(category, nextPolicy, catalog);
  if (issues.length > 0) {
    throw new CliError("CONFIG_INVALID", EXIT.INVALID, `路由配置冲突：${formatRoutingIssues(issues)}`, {
      issues,
    });
  }
  const base = ["search", "routing", "categories", storageCategory] as const;
  setYamlPath(ctx.config.doc, [...base, "resident"], lists.resident);
  setYamlPath(ctx.config.doc, [...base, "rotating"], lists.rotating);
  setYamlPath(ctx.config.doc, [...base, "fallback"], lists.fallback);
  setYamlPath(ctx.config.doc, [...base, "exclude"], lists.exclude);
  const text = documentToText(ctx.config.doc);
  const { warnings } = validateConfigTexts({
    configText: text,
    secretsText: readTextIfExists(ctx.paths.secrets),
  });
  for (const warning of warnings) reporter.info(`警告: ${warning}`);
  writeConfigFile(ctx.paths.config, text);
  await restartFn(root, reporter);
  const routing = clear ? [] : [role!];
  return {
    data: {
      source: source.id,
      category,
      routing,
      changed: changedPaths,
      restart: "all",
      restarted: true,
    },
    human: [
      clear
        ? `已清除类别路由: ${source.id} @ ${category}`
        : `已设置类别路由: ${source.id} @ ${category} → ${role}`,
      "服务已整栈重启并通过健康检查。",
      "整栈重启会断开所有 MCP 连接。",
    ].join("\n"),
  };
}

async function mutateCategoryRoute(
  root: string,
  reporter: Reporter,
  args: string[],
  clear: boolean,
): Promise<CommandResult> {
  const usageText = clear
    ? "用法: asg categories clear <source> --category <category>"
    : "用法: asg categories route <source> --category <category> <resident|rotating|fallback|exclude>";
  const [sourceRaw, ...rest] = args;
  if (!sourceRaw) throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
  const categoryRaw = takeValue(rest, "--category");
  let role: string | undefined;
  if (!clear) {
    const roleFlag = takeValue(rest, "--role");
    if (roleFlag !== undefined) {
      if (rest.length > 0) throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
      role = roleFlag;
    } else if (rest.length === 1) {
      role = rest[0];
    } else if (rest.length > 1) {
      throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
    }
    if (!role || !CATEGORY_ROLES.has(role)) {
      throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
    }
  }
  if (!categoryRaw || !categoryRaw.trim()) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, `${usageText}（需要 --category）`);
  }
  if (clear && rest.length > 0) throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
  return applyCategoryRoute(root, reporter, sourceRaw, categoryRaw, role, clear, restart);
}

export const run: CommandFn = async ({ root, reporter, rest }) => {
  const [sub, ...args] = rest;
  switch (sub) {
    case "list":
      return runList(root, reporter, args);
    case "explain":
      return runExplain(root, reporter, args);
    case "route":
      return mutateCategoryRoute(root, reporter, args, false);
    case "clear":
      return mutateCategoryRoute(root, reporter, args, true);
    case undefined:
      throw new CliError("UNEXPECTED", EXIT.USAGE, "用法: asg categories list|explain|route|clear ...");
    default:
      throw new CliError(
        "UNEXPECTED",
        EXIT.USAGE,
        `未知 categories 子命令：${sub}（可用: list | explain | route | clear）`,
      );
  }
};
