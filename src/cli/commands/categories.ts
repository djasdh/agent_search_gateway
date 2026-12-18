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
  addNamedSource,
  type SourceCatalog,
  type SourceDescriptor,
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
import { collectSecretStrings, redactString } from "../../utils/redact.js";

type RestartFn = (root: string, reporter: Reporter) => Promise<void>;
const defaultRestart: RestartFn = (root, reporter) => restartForConfig(root, reporter);
let restart: RestartFn = defaultRestart;

export function setCategoriesRestartForTests(fn: RestartFn | null): void {
  restart = fn ?? defaultRestart;
}

function sanitizeExtensionText(
  text: string,
  root: string,
  secretValues: readonly string[],
): string {
  const out = redactString(text, secretValues);
  return root.length > 1 && out.includes(root) ? out.split(root).join(".") : out;
}

function extensionLogger(
  reporter: Reporter,
  root: string,
  secretValues: readonly string[],
): Logger {
  return {
    debug: () => {},
    info: () => {},
    warn: (message: string) =>
      reporter.event({
        event: "log",
        service: "extensions",
        level: "warn",
        message: sanitizeExtensionText(message, root, secretValues),
      }),
    error: () => {},
    close: () => {},
  } as unknown as Logger;
}

function extensionFailure(
  error: unknown,
  root: string,
  secretValues: readonly string[],
): CliError {
  const detail = sanitizeExtensionText(
    error instanceof Error ? error.message : String(error),
    root,
    secretValues,
  );
  const failure = new CliError("PLUGIN_FAILED", EXIT.FAIL, `扩展加载失败：${detail}`);
  if (failure.stack) failure.stack = sanitizeExtensionText(failure.stack, root, secretValues);
  return failure;
}

/** 命令共用：加载扩展并注册外部引擎 overlay；整体失败清理 overlay 后拒绝。 */
export async function loadCliExtensions(
  root: string,
  reporter: Reporter,
): Promise<ReturnType<typeof loadEngineContext>> {
  const ctx = loadEngineContext(root);
  const secretValues = collectSecretStrings(ctx.secrets);
  try {
    const loaded = await loadExtensions(root, {
      logger: extensionLogger(reporter, root, secretValues),
      extensionConfig: asObject(ctx.configPlain.extensions),
      extensionSecrets: asObject(ctx.secrets.extensions),
    });
    setExternalEngineProviders(loaded.engines);
    return ctx;
  } catch (error) {
    setExternalEngineProviders([]);
    throw extensionFailure(error, root, secretValues);
  }
}

function existingNamedRefs(configPlain: Record<string, unknown>): string[] {
  const search = asObject(configPlain.search);
  const routing = asObject(search.routing);
  const categories = asObject(routing.categories);
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const rawPolicy of Object.values(categories)) {
    const policy = asObject(rawPolicy);
    for (const key of ["resident", "rotating", "fallback", "exclude", "order"]) {
      for (const ref of stringArray(policy[key])) {
        const trimmed = ref.trim();
        if (!trimmed.includes(":") || seen.has(trimmed)) continue;
        seen.add(trimmed);
        refs.push(trimmed);
      }
    }
  }
  return refs;
}

/**
 * 兼容已有配置中仍被引用的具名 SearXNG 引擎（例如已退出商业源）：核心适配器不再为其创建
 * 可执行子源，但 CLI 清理/校验既有路由引用时仍需要目录中的只读占位描述。
 */
function placeholderDescriptor(
  parent: SourceDescriptor,
  ref: string,
  engine: string,
): SourceDescriptor {
  return {
    id: ref,
    group: parent.group,
    name: ref,
    displayName: `SearXNG ${engine}`,
    kind: parent.kind,
    account: parent.account,
    aliases: [],
    capabilities: parent.capabilities,
    enabled: parent.enabled,
    available: parent.available,
    parentId: parent.id,
    ...(parent.acceptsUnknownCategory !== undefined
      ? { acceptsUnknownCategory: parent.acceptsUnknownCategory }
      : {}),
    ...(parent.requiresPublicImage !== undefined
      ? { requiresPublicImage: parent.requiresPublicImage }
      : {}),
  };
}

function addExistingNamedRefPlaceholders(
  catalog: SourceCatalog,
  configPlain: Record<string, unknown>,
): void {
  for (const ref of existingNamedRefs(configPlain)) {
    if (catalog.byId.has(ref)) continue;
    const colon = ref.indexOf(":");
    if (colon <= 0) continue;
    const parent = catalog.byId.get(ref.slice(0, colon));
    if (!parent || parent.kind !== "searxng") continue;
    const descriptor = placeholderDescriptor(parent, ref, ref.slice(colon + 1));
    catalog.sources.push(descriptor);
    catalog.byId.set(descriptor.id, descriptor);
  }
}

async function loadCatalog(root: string, reporter: Reporter): Promise<{
  ctx: ReturnType<typeof loadEngineContext>;
  catalog: SourceCatalog;
}> {
  const ctx = await loadCliExtensions(root, reporter);
  const search = asObject(ctx.configPlain.search);
  const reverse = asObject(search.reverse_image);
  const reverseCategory =
    typeof reverse.category === "string" && reverse.category.trim() ? reverse.category.trim() : "search_by_image";
  const providerCtx: EngineProviderContext = {
    config: ctx.configPlain,
    secrets: ctx.secrets,
  };
  const catalog = buildSourceCatalog(providerCtx, { reverseCategory });
  addExistingNamedRefPlaceholders(catalog, ctx.configPlain);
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
      ...(source.parentId ? { parent_id: source.parentId } : {}),
      account: source.account,
      categories: source.capabilities.map((cap) => cap.category),
    })),
    conflicts: catalog.conflicts,
    warnings: catalog.warnings,
  };
  return { data, human: humanCategoryList(catalog) };
}

function explainReverseCategory(search: Record<string, unknown>): string {
  const reverse = asObject(search.reverse_image);
  return normalizeCategory(
    typeof reverse.category === "string" ? reverse.category : "search_by_image",
  );
}

function explainReverseSources(
  category: string,
  reverseCategory: string,
  reverse: Record<string, unknown>,
  catalog: SourceCatalog,
): string[] {
  if (category !== reverseCategory || reverse.enabled === false) return [];
  const names = reverse.sources === undefined ? GATEWAY_SOURCES : stringArray(reverse.sources);
  return names
    .map((name) => `gateway.reverse_image:${name}`)
    .filter((id) => catalog.byId.has(id));
}

function explainCategoryData(
  definition: SourceCatalog["categories"][number] | undefined,
  category: string,
): Record<string, unknown> {
  if (!definition) {
    return { name: category, kind: "unknown", description: "", requires_query: true, sources: [] };
  }
  return {
    name: definition.name,
    kind: definition.kind,
    description: definition.description ?? "",
    requires_query: definition.requiresQuery,
    ...(definition.owner ? { owner: definition.owner } : {}),
    sources: [...definition.sources],
  };
}

function explainPolicy(
  policy: ReturnType<typeof buildRoutePlan>["policy"],
): Record<string, unknown> | undefined {
  if (!policy) return undefined;
  return {
    mode: policy.mode,
    default_role: policy.defaultRole,
    roles: policy.roles,
    exclude: [...policy.exclude],
    order: policy.order,
    fanout: policy.fanout,
  };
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
  const reverseCategory = explainReverseCategory(search);
  const reverseImageSources = explainReverseSources(category, reverseCategory, reverse, catalog);
  const plan = buildRoutePlan({
    categories: [category],
    query: "*",
    reverseImageSources,
    catalog,
    routing,
    defaultFanout: typeof search.fanout_default === "number" ? search.fanout_default : 1,
  });
  const data = {
    category: explainCategoryData(definition, category),
    policy: explainPolicy(plan.policy),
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

type CategoryRole = "resident" | "rotating" | "fallback" | "exclude";
type CategoryRoleLists = Record<CategoryRole, string[]>;

const CATEGORY_ROLE_KEYS: readonly CategoryRole[] = [
  "resident",
  "rotating",
  "fallback",
  "exclude",
];

function routeUsageText(clear: boolean): string {
  return clear
    ? "用法: asg categories clear <source> --category <category>"
    : "用法: asg categories route <source> --category <category> <resident|rotating|fallback|exclude>";
}

function requireValidRouteRole(role: string | undefined, clear: boolean, usageText: string): void {
  if (!clear && (!role || !CATEGORY_ROLES.has(role))) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
  }
}

function requireCategoryName(categoryRaw: string): string {
  const category = normalizeCategory(categoryRaw ?? "");
  if (!category || category.includes(",")) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "--category 需要一个有效类别名");
  }
  return category;
}

/** 具名源引用 `<父源 id>:<引擎名>` 的引擎名；网关组不是 SearXNG 具名源。 */
function namedEngineName(ref: string): string | undefined {
  const trimmed = ref.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return undefined;
  const parent = trimmed.slice(0, colon).trim();
  if (!parent || parent.startsWith("gateway.")) return undefined;
  const name = trimmed.slice(colon + 1).trim();
  return name.length > 0 ? name : undefined;
}

function assertRequestedSearxngRouteActive(
  sourceRaw: string,
  requestedEngine: string | undefined,
  clear: boolean,
): void {
  if (
    clear ||
    requestedEngine === undefined ||
    !isRetiredCommercialSearxngEngine(requestedEngine)
  ) {
    return;
  }
  const ref = sourceRaw.trim();
  throw new CliError(
    "CONFIG_INVALID",
    EXIT.INVALID,
    `SearXNG 商业源 ${ref} 已退出，不再支持类别路由；请改用网关原生源`,
    { engine: ref },
  );
}

function addNamedEngineSource(catalog: SourceCatalog, sourceRaw: string): void {
  // 具名 SearXNG 引擎首次写入策略时目录尚未包含子源；只按请求的具体引用补充，
  // 不把 settings.yml 或远端默认列表中的旧商业源一并引入。
  addNamedSource(catalog, sourceRaw);
}

function resolveCategorySource(catalog: SourceCatalog, sourceRaw: string): SourceDescriptor {
  const found = lookupSource(catalog, sourceRaw);
  if (found.ok) return found.source;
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

function assertCategorySourceActive(source: SourceDescriptor, clear: boolean): void {
  if (clear || !source.parentId || source.kind !== "searxng") return;
  const engine = namedEngineName(source.id);
  if (!engine || !isRetiredCommercialSearxngEngine(engine)) return;
  throw new CliError(
    "CONFIG_INVALID",
    EXIT.INVALID,
    `SearXNG 商业源 ${source.id} 已退出，不再支持类别路由；请改用网关原生源`,
    { engine: source.id },
  );
}

function assertCategoryOwnership(
  catalog: SourceCatalog,
  source: SourceDescriptor,
  category: string,
  role: string | undefined,
  clear: boolean,
): void {
  if (clear || role === "exclude") return;
  const knownCategory = catalog.categoryByName.get(category);
  if (
    knownCategory?.kind !== "owned" ||
    !knownCategory.owner ||
    knownCategory.owner === source.id
  ) {
    return;
  }
  throw new CliError(
    "CONFIG_INVALID",
    EXIT.INVALID,
    `类别 ${category} 属于源 ${knownCategory.owner}，不能分配给 ${source.id}`,
  );
}

function acceptsUnknownCategory(
  catalog: SourceCatalog,
  source: SourceDescriptor,
  knownCategory: SourceCatalog["categories"][number] | undefined,
): boolean {
  const parent = source.parentId ? catalog.byId.get(source.parentId) : undefined;
  const declared =
    source.acceptsUnknownCategory === true || parent?.acceptsUnknownCategory === true;
  if (!declared) return false;
  return !knownCategory || knownCategory.kind === "native";
}

function sourceAcceptsCategory(
  catalog: SourceCatalog,
  source: SourceDescriptor,
  category: string,
  knownCategory: SourceCatalog["categories"][number] | undefined,
): boolean {
  if (sourceSupportsCategories(source, [category])) return true;
  const parent = source.parentId ? catalog.byId.get(source.parentId) : undefined;
  if (parent && sourceSupportsCategories(parent, [category])) return true;
  return acceptsUnknownCategory(catalog, source, knownCategory);
}

function assertCategorySupport(
  catalog: SourceCatalog,
  source: SourceDescriptor,
  category: string,
  role: string | undefined,
  clear: boolean,
): void {
  if (clear || role === "exclude") return;
  const knownCategory = catalog.categoryByName.get(category);
  if (sourceAcceptsCategory(catalog, source, category, knownCategory)) return;
  throw new CliError(
    "CONFIG_INVALID",
    EXIT.INVALID,
    `源 ${source.id} 不支持类别 ${category}`,
  );
}

function findExistingCategoryKey(
  categories: Record<string, CategoryRoutingPolicy>,
  category: string,
): string | undefined {
  return Object.keys(categories).find((key) => normalizeCategory(key) === category);
}

function currentCategoryPolicy(
  categories: Record<string, CategoryRoutingPolicy>,
  existingKey: string | undefined,
): CategoryRoutingPolicy {
  if (!existingKey) return {};
  return { ...categories[existingKey]! };
}

function categoryRoleLists(current: CategoryRoutingPolicy): CategoryRoleLists {
  return {
    resident: stringArray(current.resident),
    rotating: stringArray(current.rotating),
    fallback: stringArray(current.fallback),
    exclude: stringArray(current.exclude),
  };
}

function refMatchesSource(catalog: SourceCatalog, sourceId: string, ref: string): boolean {
  if (ref.trim() === sourceId) return true;
  const foundRef = lookupSource(catalog, ref);
  return foundRef.ok && foundRef.source.id === sourceId;
}

function pruneSourceFromLists(
  lists: CategoryRoleLists,
  changedPaths: string[],
  catalog: SourceCatalog,
  sourceId: string,
  category: string,
): void {
  for (const key of CATEGORY_ROLE_KEYS) {
    const next = lists[key].filter((ref) => !refMatchesSource(catalog, sourceId, ref));
    if (next.length === lists[key].length) continue;
    lists[key] = next;
    changedPaths.push(`search.routing.categories.${category}.${key}`);
  }
}

function addSourceToRole(
  lists: CategoryRoleLists,
  changedPaths: string[],
  category: string,
  role: string,
  sourceId: string,
): void {
  const target = role as CategoryRole;
  const path = `search.routing.categories.${category}.${target}`;
  if (lists[target].some((ref) => ref === sourceId)) return;
  lists[target] = [...lists[target], sourceId];
  if (!changedPaths.includes(path)) changedPaths.push(path);
}

function unchangedCategoryRoute(
  sourceId: string,
  category: string,
  role: string | undefined,
  clear: boolean,
): CommandResult {
  return {
    data: {
      source: sourceId,
      category,
      routing: clear ? [] : [role!],
      changed: [],
      restart: "none",
      restarted: false,
    },
    human: clear
      ? `路由未变化: ${sourceId} 未在类别 ${category} 中`
      : `路由未变化: ${sourceId} 在类别 ${category} 中已是 ${role}`,
  };
}

function nextCategoryPolicy(
  current: CategoryRoutingPolicy,
  lists: CategoryRoleLists,
): CategoryRoutingPolicy {
  return {
    ...current,
    resident: lists.resident,
    rotating: lists.rotating,
    fallback: lists.fallback,
    exclude: lists.exclude,
  };
}

function assertCategoryPolicyValid(
  category: string,
  policy: CategoryRoutingPolicy,
  catalog: SourceCatalog,
): void {
  const issues = validateCategoryPolicy(category, policy, catalog);
  if (issues.length === 0) return;
  throw new CliError("CONFIG_INVALID", EXIT.INVALID, `路由配置冲突：${formatRoutingIssues(issues)}`, {
    issues,
  });
}

function persistCategoryPolicy(
  ctx: ReturnType<typeof loadEngineContext>,
  reporter: Reporter,
  storageCategory: string,
  lists: CategoryRoleLists,
): void {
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
  const usageText = routeUsageText(clear);
  requireValidRouteRole(role, clear, usageText);
  const category = requireCategoryName(categoryRaw);

  const { ctx, catalog } = await loadCatalog(root, reporter);
  const requestedEngine = namedEngineName(sourceRaw);
  assertRequestedSearxngRouteActive(sourceRaw, requestedEngine, clear);
  addNamedEngineSource(catalog, sourceRaw);
  const source = resolveCategorySource(catalog, sourceRaw);
  assertCategorySourceActive(source, clear);
  assertCategoryOwnership(catalog, source, category, role, clear);
  assertCategorySupport(catalog, source, category, role, clear);

  const categories = routingCategories(ctx.config.doc);
  // 复用已存在的大小写变体类别键，避免写入重复键后被运行期先命中的旧键遮蔽。
  const existingKey = findExistingCategoryKey(categories, category);
  const storageCategory = existingKey ?? category;
  const current = currentCategoryPolicy(categories, existingKey);
  const lists = categoryRoleLists(current);
  const changedPaths: string[] = [];
  const before = JSON.stringify(lists);
  pruneSourceFromLists(lists, changedPaths, catalog, source.id, category);
  if (!clear) addSourceToRole(lists, changedPaths, category, role!, source.id);
  if (before === JSON.stringify(lists)) {
    return unchangedCategoryRoute(source.id, category, role, clear);
  }

  const nextPolicy = nextCategoryPolicy(current, lists);
  assertCategoryPolicyValid(category, nextPolicy, catalog);
  persistCategoryPolicy(ctx, reporter, storageCategory, lists);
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

function takeCategoryRole(rest: string[], usageText: string): string | undefined {
  const roleFlag = takeValue(rest, "--role");
  if (roleFlag !== undefined) {
    if (rest.length > 0) throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
    return roleFlag;
  }
  if (rest.length === 1) return rest[0];
  if (rest.length > 1) throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
  return undefined;
}

function requireCategoryRole(role: string | undefined, usageText: string): string {
  if (!role || !CATEGORY_ROLES.has(role)) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
  }
  return role;
}

function requireCategoryRaw(
  categoryRaw: string | undefined,
  usageText: string,
): string {
  if (!categoryRaw || !categoryRaw.trim()) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, `${usageText}（需要 --category）`);
  }
  return categoryRaw;
}

interface ParsedCategoryMutation {
  sourceRaw: string;
  categoryRaw: string;
  role: string | undefined;
}

function parseCategoryMutation(
  args: string[],
  clear: boolean,
): ParsedCategoryMutation {
  const usageText = routeUsageText(clear);
  const [sourceRaw, ...rest] = args;
  if (!sourceRaw) throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
  const categoryRaw = takeValue(rest, "--category");
  const role = clear
    ? undefined
    : requireCategoryRole(takeCategoryRole(rest, usageText), usageText);
  const validCategory = requireCategoryRaw(categoryRaw, usageText);
  if (clear && rest.length > 0) throw new CliError("UNEXPECTED", EXIT.USAGE, usageText);
  return { sourceRaw, categoryRaw: validCategory, role };
}

async function mutateCategoryRoute(
  root: string,
  reporter: Reporter,
  args: string[],
  clear: boolean,
): Promise<CommandResult> {
  const parsed = parseCategoryMutation(args, clear);
  return applyCategoryRoute(
    root,
    reporter,
    parsed.sourceRaw,
    parsed.categoryRaw,
    parsed.role,
    clear,
    restart,
  );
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
