/**
 * 路由模型与请求执行计划（M-04 / M-06 / R-01..R-05）。
 *
 * 只引用源标识与通用能力/角色；不保存组件实例、凭据、健康状态或候选结果。
 * 运行期、CLI 与诊断共用同一套冲突检测与计划生成。
 */

import {
  addNamedSource,
  lookupSource,
  sourceSupportsCategories,
  type CategoryDefinitionEntry,
  type SourceCatalog,
  type SourceDescriptor,
  type SourceLookupResult,
} from "../engines/source-catalog.js";
import { isNativeCategory, normalizeCategory } from "./categories.js";

export type RoutingRole = "resident" | "rotating" | "fallback";
export type CategoryRole = RoutingRole | "exclude";

export interface CategoryRoutingPolicy {
  mode?: "auto" | "explicit";
  default_role?: RoutingRole;
  resident?: string[];
  rotating?: string[];
  fallback?: string[];
  exclude?: string[];
  order?: string[];
  fanout?: number;
}

export interface SearchRoutingConfig {
  default_role?: RoutingRole;
  categories?: Record<string, CategoryRoutingPolicy>;
}

export interface RoutingIssue {
  path: string;
  category?: string;
  source?: string;
  reason:
    | "multiple_roles"
    | "include_and_exclude"
    | "unsupported_category"
    | "unknown_source"
    | "ambiguous_source"
    | "duplicate_order"
    | "multiple_sources";
  message: string;
}

export interface ResolvedPolicy {
  category: string;
  mode: "auto" | "explicit";
  defaultRole: RoutingRole;
  roles: Record<string, RoutingRole>;
  exclude: Set<string>;
  order: string[];
  fanout?: number;
}

export interface PlanCandidate {
  sourceId: string;
  displayName: string;
  role: RoutingRole | "explicit";
  /** 轮换批次号（1-based）；resident/fallback 为 0。 */
  batch: number;
  /** 角色内优先级（越小越靠前）。 */
  priority: number;
  enabled: boolean;
  available: boolean;
  skipReason?: string;
  account: string;
  /** 为什么入选（用于 R-05 可解释性）。 */
  reason: string;
}

export interface RoutePlanBatch {
  index: number;
  sources: string[];
}

export interface RoutePlan {
  category: string;
  categories: string[];
  mode: "auto" | "explicit";
  policy?: ResolvedPolicy;
  issues: RoutingIssue[];
  /** 全部入选候选（含因未启用/不可用被跳过者）。 */
  candidates: PlanCandidate[];
  resident: string[];
  rotatingBatches: RoutePlanBatch[];
  fallback: string[];
  /** 本次路由的稳定签名，用于诊断与复现。 */
  signature: string;
}

export interface PlanRouteInput {
  categories: string[];
  query: string;
  catalog: SourceCatalog;
  routing?: SearchRoutingConfig;
  /** 显式 engines 解析出的已注册源 id。 */
  explicit?: { sourceIds: string[] };
  /** 反向图搜附加源 id（来自生效目录中已配置的 gateway.reverse_image 源）。 */
  reverseImageSources?: string[];
  /** `${sourceId}:${category}` 限定的源（仅允许一个）。 */
  sourceFilters?: string[];
  fanout?: number;
  defaultFanout?: number;
  /** 只在自动 rotating 真正分批前调用的排序回调；显式引擎路由不调用。 */
  orderRotating?: RotatingOrder;
}

export interface RotatingOrderInput {
  category: string;
  /** 已过滤禁用/skipReason/不可用的候选，按优先级与目录顺序排好。 */
  sources: readonly SourceDescriptor[];
}

export interface RotatingOrderResult {
  ordered: readonly SourceDescriptor[];
  skipped?: ReadonlyArray<{ source: SourceDescriptor; reason: string }>;
}

export type RotatingOrder = (input: RotatingOrderInput) => RotatingOrderResult;

interface ResolvedRef {
  ref: string;
  id: string;
  index: number;
}

type RoleRefEntries = Record<RoutingRole, ResolvedRef[]>;

interface RoleAssignment {
  role: CategoryRole;
  path: string;
}

interface PlanScope {
  input: PlanRouteInput;
  categories: string[];
  primaryCategory: string;
  policy: ResolvedPolicy;
  issues: RoutingIssue[];
  ownedInvolved: CategoryDefinitionEntry[];
}

function asArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function categoryIssuePath(category: string, field: string, index: number): string {
  return `search.routing.categories.${category}.${field}[${index}]`;
}

function categoryIssue(
  category: string,
  field: string,
  index: number,
  source: string,
  reason: RoutingIssue["reason"],
  message: string,
): RoutingIssue {
  return {
    path: categoryIssuePath(category, field, index),
    category,
    source,
    reason,
    message,
  };
}

function registerNamedRef(catalog: SourceCatalog, ref: string): void {
  if (!catalog.byId.has(ref)) addNamedSource(catalog, ref);
}

function lookupRef(catalog: SourceCatalog, ref: string): SourceLookupResult {
  registerNamedRef(catalog, ref);
  return lookupSource(catalog, ref);
}

function resolveRefs(
  refs: readonly string[],
  catalog: SourceCatalog,
  category: string,
  field: string,
  issues: RoutingIssue[],
): ResolvedRef[] {
  const out: ResolvedRef[] = [];
  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i]!;
    const found = lookupRef(catalog, ref);
    if (!found.ok) {
      const ambiguous = found.reason === "ambiguous";
      issues.push(
        categoryIssue(
          category,
          field,
          i,
          ref,
          ambiguous ? "ambiguous_source" : "unknown_source",
          ambiguous
            ? `路由配置 ${category}.${field}[${i}] 源标识 ${ref} 有歧义：${found.matches.join(", ")}`
            : `路由配置 ${category}.${field}[${i}] 引用了未知源 ${ref}`,
        ),
      );
      continue;
    }
    out.push({ ref, id: found.source.id, index: i });
  }
  return out;
}

function parentOf(source: SourceDescriptor, catalog: SourceCatalog): SourceDescriptor | undefined {
  if (!source.parentId) return undefined;
  return catalog.byId.get(source.parentId);
}

function familyAcceptsUnknownCategory(source: SourceDescriptor, catalog: SourceCatalog): boolean {
  if (source.acceptsUnknownCategory === true) return true;
  return parentOf(source, catalog)?.acceptsUnknownCategory === true;
}

function normalizedCategories(categories: readonly string[]): string[] {
  return categories.map(normalizeCategory).filter((category) => category.length > 0);
}

function ownedCategoriesAllowed(
  source: SourceDescriptor,
  categories: readonly string[],
  catalog: SourceCatalog,
): boolean {
  for (const category of categories) {
    const definition = catalog.categoryByName.get(category);
    if (definition?.kind === "owned" && definition.owner !== source.id) return false;
  }
  return true;
}

function isPassthroughCategory(category: string, catalog: SourceCatalog): boolean {
  const entry = catalog.categoryByName.get(category);
  return !entry || entry.kind === "native";
}

function familySupportsCategories(
  source: SourceDescriptor,
  categories: readonly string[],
  catalog: SourceCatalog,
): boolean {
  if (sourceSupportsCategories(source, categories)) return true;
  const parent = parentOf(source, catalog);
  if (parent && sourceSupportsCategories(parent, categories)) return true;
  if (!familyAcceptsUnknownCategory(source, catalog)) return false;
  return categories.every((category) => isPassthroughCategory(category, catalog));
}

function sourceSupportsCategoryList(
  source: SourceDescriptor,
  categories: readonly string[],
  catalog: SourceCatalog,
): boolean {
  const normalized = normalizedCategories(categories);
  if (normalized.length === 0) return false;
  if (!ownedCategoriesAllowed(source, normalized, catalog)) return false;
  return familySupportsCategories(source, normalized, catalog);
}

function pushOwnedCategoryIssue(
  category: string,
  field: string,
  entry: ResolvedRef,
  source: SourceDescriptor,
  definition: CategoryDefinitionEntry | undefined,
  issues: RoutingIssue[],
): boolean {
  if (definition?.kind !== "owned" || definition.owner === source.id) return false;
  const owner = definition.owner;
  const ownerPart = owner ? `属于源 ${owner}` : "没有生效所有者";
  const targetPart = owner ? "非所有者源" : "源";
  issues.push(
    categoryIssue(
      category,
      field,
      entry.index,
      source.id,
      "unsupported_category",
      `类别 ${category} ${ownerPart}，路由配置 ${category}.${field} 不能将其分配给${targetPart} ${source.id}`,
    ),
  );
  return true;
}

function pushUnsupportedCategoryIssue(
  category: string,
  field: string,
  entry: ResolvedRef,
  source: SourceDescriptor,
  issues: RoutingIssue[],
): void {
  issues.push(
    categoryIssue(
      category,
      field,
      entry.index,
      source.id,
      "unsupported_category",
      `路由配置 ${category}.${field} 要求源 ${source.id} 执行其不支持的类别 ${category}`,
    ),
  );
}

function checkPolicySource(
  category: string,
  field: string,
  entry: ResolvedRef,
  catalog: SourceCatalog,
  issues: RoutingIssue[],
): void {
  const source = catalog.byId.get(entry.id)!;
  const definition = catalog.categoryByName.get(category);
  if (pushOwnedCategoryIssue(category, field, entry, source, definition, issues)) return;
  if (sourceSupportsCategoryList(source, [category], catalog)) return;
  pushUnsupportedCategoryIssue(category, field, entry, source, issues);
}

function pushSourceAssignmentIssues(
  category: string,
  sourceId: string,
  list: readonly RoleAssignment[],
  issues: RoutingIssue[],
): void {
  const roleAssignments = list.filter((item) => item.role !== "exclude");
  const distinctRoles = new Set(roleAssignments.map((item) => item.role));
  const refsText = list.map((item) => `${item.role}@${item.path}`).join("; ");
  if (distinctRoles.size > 1) {
    issues.push({
      path: roleAssignments.map((item) => item.path).join(","),
      category,
      source: sourceId,
      reason: "multiple_roles",
      message: `路由配置 ${category} 将源 ${sourceId} 同时分配给多个角色：${refsText}`,
    });
  }
  const excluded = list.some((item) => item.role === "exclude");
  if (excluded && roleAssignments.length > 0) {
    issues.push({
      path: list.map((item) => item.path).join(","),
      category,
      source: sourceId,
      reason: "include_and_exclude",
      message: `路由配置 ${category} 同时纳入并排除源 ${sourceId}：${refsText}`,
    });
  }
}

function collectAssignments(
  category: string,
  roleEntries: RoleRefEntries,
  excludeEntries: readonly ResolvedRef[],
): Map<string, RoleAssignment[]> {
  const assignments = new Map<string, RoleAssignment[]>();
  const groups: Array<[CategoryRole, readonly ResolvedRef[]]> = [
    ["resident", roleEntries.resident],
    ["rotating", roleEntries.rotating],
    ["fallback", roleEntries.fallback],
    ["exclude", excludeEntries],
  ];
  for (const [role, entries] of groups) {
    for (const entry of entries) {
      const list = assignments.get(entry.id) ?? [];
      list.push({ role, path: categoryIssuePath(category, role, entry.index) });
      assignments.set(entry.id, list);
    }
  }
  return assignments;
}

function validateRoleAssignments(
  category: string,
  roleEntries: RoleRefEntries,
  excludeEntries: readonly ResolvedRef[],
  issues: RoutingIssue[],
): void {
  for (const [sourceId, list] of collectAssignments(category, roleEntries, excludeEntries)) {
    pushSourceAssignmentIssues(category, sourceId, list, issues);
  }
}

/** 校验某个类别的路由策略，返回带配置路径的冲突/错误列表。 */
export function validateCategoryPolicy(
  categoryRaw: string,
  policy: CategoryRoutingPolicy | undefined,
  catalog: SourceCatalog,
): RoutingIssue[] {
  const category = normalizeCategory(categoryRaw);
  const issues: RoutingIssue[] = [];
  if (!category) return issues;
  const p = policy ?? {};
  const roleEntries: RoleRefEntries = {
    resident: resolveRefs(asArray(p.resident), catalog, category, "resident", issues),
    rotating: resolveRefs(asArray(p.rotating), catalog, category, "rotating", issues),
    fallback: resolveRefs(asArray(p.fallback), catalog, category, "fallback", issues),
  };
  const excludeEntries = resolveRefs(asArray(p.exclude), catalog, category, "exclude", issues);
  const orderEntries = resolveRefs(asArray(p.order), catalog, category, "order", issues);
  checkPolicyEntries(category, roleEntries, excludeEntries, orderEntries, catalog, issues);
  return issues;
}

function checkPolicyEntries(
  category: string,
  roleEntries: RoleRefEntries,
  excludeEntries: readonly ResolvedRef[],
  orderEntries: readonly ResolvedRef[],
  catalog: SourceCatalog,
  issues: RoutingIssue[],
): void {
  const sourceFields: Array<[string, readonly ResolvedRef[]]> = [
    ["resident", roleEntries.resident],
    ["rotating", roleEntries.rotating],
    ["fallback", roleEntries.fallback],
    ["order", orderEntries],
  ];
  for (const [field, entries] of sourceFields) {
    for (const entry of entries) checkPolicySource(category, field, entry, catalog, issues);
  }
  checkDuplicateOrder(category, orderEntries, issues);
  validateRoleAssignments(category, roleEntries, excludeEntries, issues);
}

function checkDuplicateOrder(
  category: string,
  orderEntries: readonly ResolvedRef[],
  issues: RoutingIssue[],
): void {
  const seenOrder = new Set<string>();
  for (const entry of orderEntries) {
    if (seenOrder.has(entry.id)) {
      issues.push(
        categoryIssue(
          category,
          "order",
          entry.index,
          entry.id,
          "duplicate_order",
          `路由配置 ${category}.order 重复列出源 ${entry.id}`,
        ),
      );
    }
    seenOrder.add(entry.id);
  }
}

function validateRoutingRoleKeys(routing: SearchRoutingConfig | undefined): RoutingIssue[] {
  const raw = routing as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== "object") return [];
  const valid = new Set(["resident", "rotating", "fallback", "exclude"]);
  const value = raw.default_role;
  if (value === undefined || valid.has(String(value))) return [];
  return [
    {
      path: "search.routing.default_role",
      reason: "multiple_roles",
      message: `路由配置 search.routing.default_role 使用了非法角色：${String(value)}`,
    },
  ];
}

/** 校验全部 routing 配置（按 category 顺序稳定输出）。 */
export function validateRoutingConfig(
  routing: SearchRoutingConfig | undefined,
  catalog: SourceCatalog,
): RoutingIssue[] {
  const issues: RoutingIssue[] = [];
  const categories = routing?.categories ?? {};
  for (const category of Object.keys(categories).sort()) {
    issues.push(...validateCategoryPolicy(category, categories[category], catalog));
  }
  issues.push(...validateRoutingRoleKeys(routing));
  return issues;
}

function rawPolicyForCategory(
  routing: SearchRoutingConfig | undefined,
  category: string,
): CategoryRoutingPolicy | undefined {
  const rawPolicies = routing?.categories ?? {};
  const rawKey = Object.keys(rawPolicies).find((key) => normalizeCategory(key) === category);
  if (!rawKey) return undefined;
  return rawPolicies[rawKey];
}

function resolvePolicyRoles(
  policy: CategoryRoutingPolicy,
  catalog: SourceCatalog,
): Record<string, RoutingRole> {
  const roles: Record<string, RoutingRole> = {};
  for (const role of ["resident", "rotating", "fallback"] as const) {
    for (const ref of asArray(policy[role])) {
      const found = lookupRef(catalog, ref);
      if (found.ok) roles[found.source.id] = role;
    }
  }
  return roles;
}

function resolveUniqueRefs(
  policy: CategoryRoutingPolicy,
  field: "exclude" | "order",
  catalog: SourceCatalog,
): string[] {
  const out: string[] = [];
  for (const ref of asArray(policy[field])) {
    const found = lookupRef(catalog, ref);
    if (found.ok && !out.includes(found.source.id)) out.push(found.source.id);
  }
  return out;
}

function resolvePolicyDefaults(
  policy: CategoryRoutingPolicy,
  routing: SearchRoutingConfig | undefined,
): Pick<ResolvedPolicy, "mode" | "defaultRole" | "fanout"> {
  const route = routing ?? {};
  const defaults: Pick<ResolvedPolicy, "mode" | "defaultRole" | "fanout"> = {
    mode: "auto",
    defaultRole: "rotating",
  };
  if (policy.mode === "explicit") defaults.mode = "explicit";
  if (policy.default_role !== undefined) defaults.defaultRole = policy.default_role;
  else if (route.default_role !== undefined) defaults.defaultRole = route.default_role;
  if (typeof policy.fanout === "number") defaults.fanout = policy.fanout;
  return defaults;
}

export function resolvePolicy(
  categoryRaw: string,
  routing: SearchRoutingConfig | undefined,
  catalog: SourceCatalog,
): ResolvedPolicy {
  const category = normalizeCategory(categoryRaw);
  const p = rawPolicyForCategory(routing, category) ?? {};
  return {
    category,
    ...resolvePolicyDefaults(p, routing),
    roles: resolvePolicyRoles(p, catalog),
    exclude: new Set(resolveUniqueRefs(p, "exclude", catalog)),
    order: resolveUniqueRefs(p, "order", catalog),
  };
}

function createPlanScope(input: PlanRouteInput): PlanScope {
  const { catalog, routing } = input;
  const categories = normalizedCategories(input.categories);
  const primaryCategory = categories[0] ?? "general";
  const policy = resolvePolicy(primaryCategory, routing, catalog);
  const issues: RoutingIssue[] = [];
  for (const category of categories) {
    issues.push(
      ...validateCategoryPolicy(category, rawPolicyForCategory(routing, category), catalog),
    );
  }
  const ownedInvolved = categories
    .map((category) => catalog.categoryByName.get(category))
    .filter((entry): entry is CategoryDefinitionEntry => entry?.kind === "owned");
  if (categories.length > 1 && ownedInvolved.length > 0) {
    issues.push({
      path: "search.categories",
      category: primaryCategory,
      reason: "multiple_sources",
      message: `自有类别 ${ownedInvolved.map((entry) => entry.name).join(", ")} 不能与其它类别组合请求`,
    });
  }
  return { input, categories, primaryCategory, policy, issues, ownedInvolved };
}

function sourceSupportsPlanCategories(
  source: SourceDescriptor,
  categoryList: readonly string[],
  scope: PlanScope,
): boolean {
  if (scope.ownedInvolved.some((entry) => entry.owner !== source.id)) return false;
  return sourceSupportsCategoryList(source, categoryList, scope.input.catalog);
}

function makePlanCandidate(
  source: SourceDescriptor,
  role: RoutingRole | "explicit",
  batch: number,
  priority: number,
  reason: string,
  explicitSourceIds: readonly string[] | undefined,
): PlanCandidate {
  const skipReason =
    explicitSourceIds?.includes(source.id) === true && !source.enabled
      ? "disabled"
      : source.skipReason;
  return {
    sourceId: source.id,
    displayName: source.displayName,
    role,
    batch,
    priority,
    enabled: source.enabled,
    available: source.available,
    ...(skipReason ? { skipReason } : {}),
    account: source.account,
    reason,
  };
}

function sourceMatchesFilter(
  catalog: SourceCatalog,
  sourceId: string,
  filterRef: string,
): boolean {
  let current = catalog.byId.get(sourceId);
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    if (current.id === filterRef) return true;
    seen.add(current.id);
    current = current.parentId ? catalog.byId.get(current.parentId) : undefined;
  }
  return false;
}

function pushFilterMismatchIssue(
  scope: PlanScope,
  explicitSourceIds: readonly string[],
  filterRef: string,
): void {
  const included = explicitSourceIds.some((id) =>
    sourceMatchesFilter(scope.input.catalog, id, filterRef),
  );
  if (included) return;
  scope.issues.push({
    path: "engines",
    category: scope.primaryCategory,
    reason: "multiple_sources",
    message: `限定类别的源 ${filterRef} 不在显式选源集合中`,
  });
}

function pushExplicitFilterIssues(scope: PlanScope): void {
  const { explicit, sourceFilters = [] } = scope.input;
  if (explicit && sourceFilters.length === 1) {
    pushFilterMismatchIssue(scope, explicit.sourceIds, sourceFilters[0]!);
  }
  if (sourceFilters.length > 1) {
    scope.issues.push({
      path: "categories",
      category: scope.primaryCategory,
      reason: "multiple_sources",
      message: `限定类别同时指向多个源：${sourceFilters.join(", ")}`,
    });
  }
}

function dedupe(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (value.length > 0 && !out.includes(value)) out.push(value);
  }
  return out;
}

function collapseNamedParents(refs: readonly string[], catalog: SourceCatalog): string[] {
  const parentsWithChild = new Set<string>();
  for (const id of refs) {
    const parentId = catalog.byId.get(id)?.parentId;
    if (parentId) parentsWithChild.add(parentId);
  }
  return dedupe(
    refs.filter((id) => {
      const source = catalog.byId.get(id);
      if (!source || source.parentId) return true;
      return !parentsWithChild.has(source.id);
    }),
  );
}

function explicitBaseRefs(scope: PlanScope): string[] {
  const catalog = scope.input.catalog;
  const sourceFilters = scope.input.sourceFilters ?? [];
  const explicitSourceIds = scope.input.explicit?.sourceIds ?? [];
  if (sourceFilters.length > 1) return [];
  if (sourceFilters.length === 1) {
    const filterRef = sourceFilters[0]!;
    registerNamedRef(catalog, filterRef);
    if (scope.input.explicit === undefined) return [filterRef];
    return explicitSourceIds.filter((id) => sourceMatchesFilter(catalog, id, filterRef));
  }
  return [...explicitSourceIds];
}

function resolveExplicitRefs(scope: PlanScope): string[] {
  return collapseNamedParents(explicitBaseRefs(scope), scope.input.catalog);
}

function explicitLookupIssue(
  category: string,
  ref: string,
  found: Extract<SourceLookupResult, { ok: false }>,
): RoutingIssue {
  const ambiguous = found.reason === "ambiguous";
  return {
    path: "engines",
    category,
    source: ref,
    reason: ambiguous ? "ambiguous_source" : "unknown_source",
    message: ambiguous
      ? `显式指定的源 ${ref} 有歧义：${found.matches.join(", ")}`
      : `显式指定了未知源 ${ref}`,
  };
}

function namedChildUnknownCategoryAllowed(
  source: SourceDescriptor,
  category: string,
  scope: PlanScope,
): boolean {
  const definition = scope.input.catalog.categoryByName.get(category);
  if (definition !== undefined) return true;
  if (source.acceptsUnknownCategory === true) return true;
  return resolvePolicy(category, scope.input.routing, scope.input.catalog).roles[source.id] !== undefined;
}

function explicitPlanSourceAllowed(source: SourceDescriptor, scope: PlanScope): boolean {
  if (!sourceSupportsPlanCategories(source, scope.categories, scope)) return false;
  if (!source.parentId) return true;
  return scope.categories.every((category) =>
    namedChildUnknownCategoryAllowed(source, category, scope),
  );
}

function pushExplicitPlanIssue(
  scope: PlanScope,
  source: SourceDescriptor,
): void {
  scope.issues.push({
    path: "engines",
    category: scope.primaryCategory,
    source: source.id,
    reason: "unsupported_category",
    message: `源 ${source.id} 不支持请求类别 ${scope.categories.join(",")}`,
  });
}

function collectExplicitCandidates(scope: PlanScope, refs: readonly string[]): PlanCandidate[] {
  const candidates: PlanCandidate[] = [];
  const requestedIds = new Set<string>();
  for (const ref of refs) {
    const found = lookupRef(scope.input.catalog, ref);
    if (!found.ok) {
      scope.issues.push(explicitLookupIssue(scope.primaryCategory, ref, found));
      continue;
    }
    if (requestedIds.has(found.source.id)) continue;
    requestedIds.add(found.source.id);
    const source = found.source;
    if (!explicitPlanSourceAllowed(source, scope)) {
      pushExplicitPlanIssue(scope, source);
      continue;
    }
    candidates.push(
      makePlanCandidate(
        source,
        "explicit",
        1,
        candidates.length,
        "显式指定",
        scope.input.explicit?.sourceIds,
      ),
    );
  }
  return candidates;
}

function buildExplicitRoutePlan(scope: PlanScope): RoutePlan {
  const resolved = resolveExplicitRefs(scope);
  const plan: RoutePlan = {
    category: scope.primaryCategory,
    categories: scope.categories,
    mode: "explicit",
    policy: scope.policy,
    issues: scope.issues,
    candidates: collectExplicitCandidates(scope, resolved),
    resident: [],
    rotatingBatches: [],
    fallback: [],
    signature: "",
  };
  plan.signature = routeSignature(plan, scope.input.catalog);
  return plan;
}

function parentSuppressedByNamedChild(source: SourceDescriptor, scope: PlanScope): boolean {
  if (source.parentId || scope.policy.roles[source.id]) return false;
  return scope.input.catalog.sources.some(
    (child) => child.parentId === source.id && scope.policy.roles[child.id] !== undefined,
  );
}

function autoSourceSupportsCategories(source: SourceDescriptor, scope: PlanScope): boolean {
  if (source.parentId && scope.policy.roles[source.id] === undefined) return false;
  return sourceSupportsPlanCategories(source, scope.categories, scope);
}

function isAutoSourceEligible(source: SourceDescriptor, scope: PlanScope): boolean {
  if (
    source.group === "gateway.reverse_image" &&
    !scope.input.reverseImageSources?.includes(source.id)
  ) {
    return false;
  }
  if (parentSuppressedByNamedChild(source, scope)) return false;
  return autoSourceSupportsCategories(source, scope);
}

function usesReverseDefaults(scope: PlanScope): boolean {
  if (!scope.input.reverseImageSources?.length) return false;
  const rawCategories = scope.input.routing?.categories ?? {};
  return !Object.keys(rawCategories).some(
    (key) => normalizeCategory(key) === scope.primaryCategory,
  );
}

function indexMap(ids: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const [index, id] of ids.entries()) map.set(id, index);
  return map;
}

function comparePlanSources(
  a: SourceDescriptor,
  b: SourceDescriptor,
  orderIndex: Map<string, number>,
  catalogIndex: Map<string, number>,
): number {
  const oa = orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER;
  const ob = orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER;
  if (oa !== ob) return oa - ob;
  return (catalogIndex.get(a.id) ?? 0) - (catalogIndex.get(b.id) ?? 0);
}

function sortRoleBucket(
  list: readonly SourceDescriptor[],
  orderIndex: Map<string, number>,
  catalogIndex: Map<string, number>,
): SourceDescriptor[] {
  return [...list].sort((a, b) => comparePlanSources(a, b, orderIndex, catalogIndex));
}

function defaultAutoRole(
  source: SourceDescriptor,
  scope: PlanScope,
  reverseDefaults: boolean,
): RoutingRole {
  if (reverseDefaults) {
    const reverseSource =
      source.group === "gateway.reverse_image" || source.requiresPublicImage === true;
    if (reverseSource) return "resident";
  }
  return scope.policy.defaultRole;
}

function resolveAutoSource(
  source: SourceDescriptor,
  scope: PlanScope,
  reverseDefaults: boolean,
): { skipped?: { role: RoutingRole; reason: string; skipReason: string }; role: RoutingRole } {
  const assigned = scope.policy.roles[source.id];
  if (scope.policy.exclude.has(source.id)) {
    return {
      skipped: {
        role: assigned ?? scope.policy.defaultRole,
        reason: "被路由策略排除",
        skipReason: "excluded",
      },
      role: assigned ?? scope.policy.defaultRole,
    };
  }
  if (scope.policy.mode === "explicit" && !assigned) {
    return {
      skipped: {
        role: scope.policy.defaultRole,
        reason: "显式模式下未列入允许源",
        skipReason: "not_allowed",
      },
      role: scope.policy.defaultRole,
    };
  }
  if (assigned) return { role: assigned };
  return { role: defaultAutoRole(source, scope, reverseDefaults) };
}

function effectiveFanoutValue(scope: PlanScope): number {
  const raw = scope.input.fanout ?? scope.policy.fanout ?? scope.input.defaultFanout ?? 1;
  return Math.max(1, Math.min(8, Math.floor(raw)));
}

function buildRotatingBatches(
  sources: readonly SourceDescriptor[],
  fanout: number,
): RoutePlanBatch[] {
  const batches: RoutePlanBatch[] = [];
  for (let i = 0; i < sources.length; i += fanout) {
    batches.push({
      index: batches.length + 1,
      sources: sources.slice(i, i + fanout).map((source) => source.id),
    });
  }
  return batches;
}

/** 静态不可用判定：禁用、凭据/运行时缺失或目录已标记不可用都不进入分布与分批。 */
function staticRotatingSkipReason(source: SourceDescriptor): string | undefined {
  if (source.skipReason !== undefined) return source.skipReason;
  if (!source.enabled) return "disabled";
  if (!source.available) return "unavailable";
  return undefined;
}

interface RotatingSelection {
  ordered: SourceDescriptor[];
  skipped: Array<{ source: SourceDescriptor; reason: string }>;
}

function splitStaticRotating(
  sources: readonly SourceDescriptor[],
): RotatingSelection {
  const ordered: SourceDescriptor[] = [];
  const skipped: Array<{ source: SourceDescriptor; reason: string }> = [];
  for (const source of sources) {
    const reason = staticRotatingSkipReason(source);
    if (reason === undefined) ordered.push(source);
    else skipped.push({ source, reason });
  }
  return { ordered, skipped };
}

function selectRotatingSources(
  scope: PlanScope,
  prioritized: readonly SourceDescriptor[],
): RotatingSelection {
  const eligible = splitStaticRotating(prioritized);
  if (!scope.input.orderRotating) return eligible;
  const result = scope.input.orderRotating({
    category: scope.primaryCategory,
    sources: eligible.ordered,
  });
  return {
    ordered: [...result.ordered],
    skipped: [...eligible.skipped, ...(result.skipped ?? [])],
  };
}

function collectSkippedRotatingCandidates(
  skipped: ReadonlyArray<{ source: SourceDescriptor; reason: string }>,
  scope: PlanScope,
): PlanCandidate[] {
  return skipped.map((item, index) => ({
    ...makePlanCandidate(
      item.source,
      "rotating",
      0,
      index,
      roleCandidateReason(item.source, "rotating", scope),
      scope.input.explicit?.sourceIds,
    ),
    skipReason: item.reason,
  }));
}

function roleCandidateReason(
  source: SourceDescriptor,
  role: RoutingRole,
  scope: PlanScope,
): string {
  if (scope.policy.roles[source.id]) {
    return `类别策略 ${scope.primaryCategory} 显式指定角色 ${role}`;
  }
  if (scope.policy.mode === "explicit") return `显式模式允许源，角色 ${role}`;
  return `自动发现，默认角色 ${role}（${scope.primaryCategory}）`;
}

function collectRoleCandidates(
  sources: readonly SourceDescriptor[],
  role: RoutingRole,
  batches: readonly RoutePlanBatch[] | undefined,
  scope: PlanScope,
): PlanCandidate[] {
  return sources.map((source, index) =>
    makePlanCandidate(
      source,
      role,
      batches?.find((item) => item.sources.includes(source.id))?.index ?? 0,
      index,
      roleCandidateReason(source, role, scope),
      scope.input.explicit?.sourceIds,
    ),
  );
}

function categoryOrder(scope: PlanScope, reverseDefaults: boolean): string[] {
  if (!reverseDefaults) return scope.policy.order;
  return scope.input.catalog.sources
    .filter(
      (source) =>
        !source.parentId &&
        (source.requiresPublicImage === true ||
          scope.input.reverseImageSources?.includes(source.id) === true),
    )
    .map((source) => source.id);
}

function pushSkippedCandidate(
  skippedCandidates: PlanCandidate[],
  source: SourceDescriptor,
  resolution: { skipped?: { role: RoutingRole; reason: string; skipReason: string } },
  scope: PlanScope,
): void {
  if (!resolution.skipped) return;
  skippedCandidates.push({
    ...makePlanCandidate(
      source,
      resolution.skipped.role,
      0,
      0,
      resolution.skipped.reason,
      scope.input.explicit?.sourceIds,
    ),
    skipReason: resolution.skipped.skipReason,
  });
}

function buildAutoRoutePlan(scope: PlanScope): RoutePlan {
  const eligibleSources = scope.input.catalog.sources.filter((source) =>
    isAutoSourceEligible(source, scope),
  );
  const reverseDefaults = usesReverseDefaults(scope);
  const order = categoryOrder(scope, reverseDefaults);
  const orderIndex = indexMap(order);
  const catalogIndex = indexMap(scope.input.catalog.sources.map((source) => source.id));
  const roleBuckets: Record<RoutingRole, SourceDescriptor[]> = {
    resident: [],
    rotating: [],
    fallback: [],
  };
  const skippedCandidates: PlanCandidate[] = [];
  for (const source of eligibleSources) {
    const resolution = resolveAutoSource(source, scope, reverseDefaults);
    pushSkippedCandidate(skippedCandidates, source, resolution, scope);
    if (!resolution.skipped) roleBuckets[resolution.role].push(source);
  }
  const residentOrdered = sortRoleBucket(roleBuckets.resident, orderIndex, catalogIndex);
  const rotatingPrioritized = sortRoleBucket(roleBuckets.rotating, orderIndex, catalogIndex);
  const fallbackOrdered = sortRoleBucket(roleBuckets.fallback, orderIndex, catalogIndex);
  const rotatingSelection = selectRotatingSources(scope, rotatingPrioritized);
  const rotatingBatches = buildRotatingBatches(rotatingSelection.ordered, effectiveFanoutValue(scope));
  const plan: RoutePlan = {
    category: scope.primaryCategory,
    categories: scope.categories,
    mode: scope.policy.mode,
    policy: scope.policy,
    issues: scope.issues,
    candidates: [
      ...skippedCandidates,
      ...collectRoleCandidates(residentOrdered, "resident", undefined, scope),
      ...collectSkippedRotatingCandidates(rotatingSelection.skipped, scope),
      ...collectRoleCandidates(rotatingSelection.ordered, "rotating", rotatingBatches, scope),
      ...collectRoleCandidates(fallbackOrdered, "fallback", undefined, scope),
    ],
    resident: residentOrdered.map((source) => source.id),
    rotatingBatches,
    fallback: fallbackOrdered.map((source) => source.id),
    signature: "",
  };
  plan.signature = routeSignature(plan, scope.input.catalog);
  return plan;
}

function hasExplicitRoute(input: PlanRouteInput): boolean {
  if ((input.sourceFilters ?? []).length > 0) return true;
  return (input.explicit?.sourceIds.length ?? 0) > 0;
}

export function buildRoutePlan(input: PlanRouteInput): RoutePlan {
  const scope = createPlanScope(input);
  pushExplicitFilterIssues(scope);
  return hasExplicitRoute(input)
    ? buildExplicitRoutePlan(scope)
    : buildAutoRoutePlan(scope);
}

function routeSignature(plan: RoutePlan, catalog: SourceCatalog): string {
  const candidateSig = plan.candidates.map((candidate) => {
    const source = catalog.byId.get(candidate.sourceId);
    return [
      candidate.sourceId,
      candidate.role,
      candidate.batch,
      candidate.priority,
      candidate.enabled,
      candidate.available,
      candidate.skipReason ?? "",
      source?.capabilities.map((cap) => [cap.category, cap.own, cap.requiresQuery, cap.recall]),
    ];
  });
  const policy = plan.policy
    ? {
        category: plan.policy.category,
        mode: plan.policy.mode,
        defaultRole: plan.policy.defaultRole,
        roles: Object.entries(plan.policy.roles).sort(([a], [b]) => a.localeCompare(b)),
        exclude: [...plan.policy.exclude].sort(),
        order: plan.policy.order,
        fanout: plan.policy.fanout,
      }
    : undefined;
  return JSON.stringify({
    category: plan.category,
    categories: plan.categories,
    mode: plan.mode,
    policy,
    candidates: candidateSig,
    resident: plan.resident,
    rotatingBatches: plan.rotatingBatches,
    fallback: plan.fallback,
  });
}

/** 把一个类别策略/路由配置的 issue 列表压成对外参数错误文本。 */
export function formatRoutingIssues(issues: readonly RoutingIssue[]): string {
  return issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
}

/** 是否为原生类别（供 QA/测试辅助）。 */
export function isNativeRoutingCategory(category: string): boolean {
  return isNativeCategory(category);
}
