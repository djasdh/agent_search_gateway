/**
 * 路由模型与请求执行计划（M-04 / M-06 / R-01..R-05）。
 *
 * 只引用源标识；不保存组件实例、凭据、健康状态或候选结果。
 * 运行期、CLI 与诊断共用同一套冲突检测与计划生成。
 */

import {
  lookupSource,
  sourceSupportsCategories,
  type SourceCatalog,
  type SourceDescriptor,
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
  searxng_role?: RoutingRole | "exclude";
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
  searxngRole: RoutingRole | "exclude";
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
  isSearxng: boolean;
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
  /** 显式指定的 SearXNG 引擎名（仅显式 engines 路径）。 */
  searxngEngines?: string[];
  /** 本次路由的稳定签名，用于诊断与复现。 */
  signature: string;
}

function asArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function resolveRefs(
  refs: readonly string[],
  catalog: SourceCatalog,
  category: string,
  field: string,
  issues: RoutingIssue[],
): Array<{ ref: string; id: string; index: number }> {
  const out: Array<{ ref: string; id: string; index: number }> = [];
  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i]!;
    const found = lookupSource(catalog, ref);
    if (!found.ok) {
      issues.push({
        path: `search.routing.categories.${category}.${field}[${i}]`,
        category,
        source: ref,
        reason: found.reason === "ambiguous" ? "ambiguous_source" : "unknown_source",
        message:
          found.reason === "ambiguous"
            ? `路由配置 ${category}.${field}[${i}] 源标识 ${ref} 有歧义：${found.matches.join(", ")}`
            : `路由配置 ${category}.${field}[${i}] 引用了未知源 ${ref}`,
      });
      continue;
    }
    out.push({ ref, id: found.source.id, index: i });
  }
  return out;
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
  const roleEntries: Record<RoutingRole, Array<{ ref: string; id: string; index: number }>> = {
    resident: resolveRefs(asArray(p.resident), catalog, category, "resident", issues),
    rotating: resolveRefs(asArray(p.rotating), catalog, category, "rotating", issues),
    fallback: resolveRefs(asArray(p.fallback), catalog, category, "fallback", issues),
  };
  const excludeEntries = resolveRefs(asArray(p.exclude), catalog, category, "exclude", issues);
  const orderEntries = resolveRefs(asArray(p.order), catalog, category, "order", issues);

  const searxngCategoryAllowed = (source: SourceDescriptor): boolean =>
    Boolean(source.isSearxng) &&
    (source.searxngEngine !== undefined || !catalog.categoryByName.has(category));

  // 已知源不支持的类别：报告位置和原因。
  for (const role of ["resident", "rotating", "fallback"] as const) {
    roleEntries[role].forEach((entry) => {
      const source = catalog.byId.get(entry.id)!;
      if (!sourceSupportsCategories(source, [category]) && !searxngCategoryAllowed(source)) {
        issues.push({
          path: `search.routing.categories.${category}.${role}[${entry.index}]`,
          category,
          source: entry.id,
          reason: "unsupported_category",
          message: `路由配置 ${category}.${role} 要求源 ${entry.id} 执行其不支持的类别 ${category}`,
        });
      }
    });
  }
  for (const entry of orderEntries) {
    const source = catalog.byId.get(entry.id)!;
    if (!sourceSupportsCategories(source, [category]) && !searxngCategoryAllowed(source)) {
      issues.push({
        path: `search.routing.categories.${category}.order[${entry.index}]`,
        category,
        source: entry.id,
        reason: "unsupported_category",
        message: `路由配置 ${category}.order 要求源 ${entry.id} 执行其不支持的类别 ${category}`,
      });
    }
  }

  const seenOrder = new Set<string>();
  orderEntries.forEach((entry) => {
    if (seenOrder.has(entry.id)) {
      issues.push({
        path: `search.routing.categories.${category}.order[${entry.index}]`,
        category,
        source: entry.id,
        reason: "duplicate_order",
        message: `路由配置 ${category}.order 重复列出源 ${entry.id}`,
      });
    }
    seenOrder.add(entry.id);
  });

  // 同一源同时被分配多个角色 / 纳入与排除冲突。
  const assignments = new Map<string, Array<{ role: CategoryRole; path: string }>>();
  const addAssignment = (id: string, role: CategoryRole, path: string): void => {
    const list = assignments.get(id) ?? [];
    list.push({ role, path });
    assignments.set(id, list);
  };
  for (const role of ["resident", "rotating", "fallback", "exclude"] as const) {
    const entries = role === "exclude" ? excludeEntries : roleEntries[role];
    entries.forEach((entry) => {
      addAssignment(entry.id, role, `search.routing.categories.${category}.${role}[${entry.index}]`);
    });
  }
  for (const [sourceId, list] of assignments) {
    const roleAssignments = list.filter((item) => item.role !== "exclude");
    const distinctRoles = [...new Set(roleAssignments.map((item) => item.role))];
    if (distinctRoles.length > 1) {
      issues.push({
        path: roleAssignments.map((item) => item.path).join(","),
        category,
        source: sourceId,
        reason: "multiple_roles",
        message: `路由配置 ${category} 将源 ${sourceId} 同时分配给多个角色：${list
          .map((item) => `${item.role}@${item.path}`)
          .join("; ")}`,
      });
    }
    const excluded = list.some((item) => item.role === "exclude");
    if (excluded && roleAssignments.length > 0) {
      issues.push({
        path: list.map((item) => item.path).join(","),
        category,
        source: sourceId,
        reason: "include_and_exclude",
        message: `路由配置 ${category} 同时纳入并排除源 ${sourceId}：${list
          .map((item) => `${item.role}@${item.path}`)
          .join("; ")}`,
      });
    }
  }

  return issues;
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
  // 未配置 categories 时也校验 searxng_role 合法性（schema 已约束，防御原始配置）。
  const raw = routing as Record<string, unknown> | undefined;
  if (raw && typeof raw === "object") {
    for (const key of ["default_role", "searxng_role"]) {
      const value = (raw as Record<string, unknown>)[key];
      if (
        value !== undefined &&
        !["resident", "rotating", "fallback", "exclude"].includes(String(value))
      ) {
        issues.push({
          path: `search.routing.${key}`,
          reason: "multiple_roles",
          message: `路由配置 search.routing.${key} 使用了非法角色：${String(value)}`,
        });
      }
    }
  }
  return issues;
}

export function resolvePolicy(
  categoryRaw: string,
  routing: SearchRoutingConfig | undefined,
  catalog: SourceCatalog,
): ResolvedPolicy {
  const category = normalizeCategory(categoryRaw);
  const rawPolicies = routing?.categories ?? {};
  const rawKey = Object.keys(rawPolicies).find((key) => normalizeCategory(key) === category);
  const p = rawKey ? rawPolicies[rawKey]! : {};
  const roles: Record<string, RoutingRole> = {};
  for (const role of ["resident", "rotating", "fallback"] as const) {
    for (const ref of asArray(p[role])) {
      const found = lookupSource(catalog, ref);
      if (found.ok) roles[found.source.id] = role;
    }
  }
  const exclude = new Set<string>();
  for (const ref of asArray(p.exclude)) {
    const found = lookupSource(catalog, ref);
    if (found.ok) exclude.add(found.source.id);
  }
  const order: string[] = [];
  for (const ref of asArray(p.order)) {
    const found = lookupSource(catalog, ref);
    if (found.ok && !order.includes(found.source.id)) order.push(found.source.id);
  }
  const mode: "auto" | "explicit" = p.mode === "explicit" ? "explicit" : "auto";
  const defaultRole: RoutingRole =
    p.default_role ?? routing?.default_role ?? "rotating";
  const searxngRole: RoutingRole | "exclude" =
    routing?.searxng_role ?? "fallback";
  return {
    category,
    mode,
    defaultRole,
    searxngRole,
    roles,
    exclude,
    order,
    ...(typeof p.fanout === "number" ? { fanout: p.fanout } : {}),
  };
}

export interface PlanRouteInput {
  categories: string[];
  query: string;
  catalog: SourceCatalog;
  routing?: SearchRoutingConfig;
  /** 显式 engines 解析结果（已解析的网关源 id + 透传 SearXNG 的引擎名）。 */
  explicit?: { sourceIds: string[]; searxngEngines?: string[] };
  /** 反向图搜附加源 id（来自生效目录中已配置的 gateway.reverse_image 源）。 */
  reverseImageSources?: string[];
  /** `${sourceId}:${category}` 限定的源（仅允许一个）。 */
  sourceFilters?: string[];
  fanout?: number;
  defaultFanout?: number;
  /** 是否允许透传 SearXNG 自身的长尾类别。 */
  allowUnknownPassthrough?: boolean;
}

export function buildRoutePlan(input: PlanRouteInput): RoutePlan {
  const catalog = input.catalog;
  const categories = input.categories.map(normalizeCategory).filter(Boolean);
  const primaryCategory = categories[0] ?? "general";
  const routing = input.routing;
  const policy = resolvePolicy(primaryCategory, routing, catalog);
  const issues: RoutingIssue[] = [];
  for (const category of categories) {
    const rawPolicies = routing?.categories ?? {};
    const rawKey = Object.keys(rawPolicies).find((key) => normalizeCategory(key) === category);
    issues.push(...validateCategoryPolicy(category, rawKey ? rawPolicies[rawKey] : undefined, catalog));
  }
  // 多类别请求仅选择能一次满足全部类别的源（D-03）；自有类别不可与其它类别混用。
  const ownedInvolved = categories
    .map((category) => catalog.categoryByName.get(category))
    .filter((entry): entry is NonNullable<typeof entry> => entry?.kind === "owned");
  if (categories.length > 1 && ownedInvolved.length > 0) {
    issues.push({
      path: "search.categories",
      category: primaryCategory,
      reason: "multiple_sources",
      message: `自有类别 ${ownedInvolved.map((entry) => entry.name).join(", ")} 不能与其它类别组合请求`,
    });
  }

  const supports = (source: SourceDescriptor, categoryList: readonly string[]): boolean => {
    if (categoryList.length === 0) return false;
    if (ownedInvolved.some((entry) => entry.owner !== source.id)) return false;
    if (sourceSupportsCategories(source, categoryList)) return true;
    if (!source.isSearxng || source.searxngEngine) return false;
    if (!input.allowUnknownPassthrough) return false;
    // 未知类别/未被源认领的类别可透传给 SearXNG；不得抢占已注册自有类别。
    return categoryList.every((category) => {
      const entry = catalog.categoryByName.get(category);
      if (!entry) return true;
      if (entry.kind === "native") return true;
      return false;
    });
  };

  const makeCandidate = (
    source: SourceDescriptor,
    role: RoutingRole | "explicit",
    batch: number,
    priority: number,
    reason: string,
  ): PlanCandidate => {
    const sourceMissing = input.explicit?.sourceIds.includes(source.id) && !source.enabled;
    const skipReason = sourceMissing ? "disabled" : source.skipReason;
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
      isSearxng: Boolean(source.isSearxng),
      reason,
    };
  };

  // ---- 显式路由：engines 或限定类别 ----
  const explicitSourceIds = input.explicit?.sourceIds ?? [];
  const sourceFilters = input.sourceFilters ?? [];
  const explicitEngines = input.explicit?.searxngEngines ?? [];
  const filterRef = sourceFilters.length === 1 ? sourceFilters[0]! : undefined;
  const explicitHasSearxng =
    explicitEngines.length > 0 ||
    explicitSourceIds.some((id) => catalog.byId.get(id)?.isSearxng === true);
  if (input.explicit && filterRef !== undefined &&
      (filterRef === "searxng" ? !explicitHasSearxng : !explicitSourceIds.includes(filterRef))) {
    issues.push({
      path: "engines",
      category: primaryCategory,
      reason: "multiple_sources",
      message: `限定类别的源 ${filterRef} 不在显式选源集合中`,
    });
  }
  if (sourceFilters.length > 1) {
    issues.push({
      path: "categories",
      category: primaryCategory,
      reason: "multiple_sources",
      message: `限定类别同时指向多个源：${sourceFilters.join(", ")}`,
    });
  }
  const explicitMode =
    explicitSourceIds.length > 0 ||
    explicitEngines.length > 0 ||
    sourceFilters.length > 0;

  if (explicitMode) {
    const candidates: PlanCandidate[] = [];
    const requestedIds = new Set<string>();
    const searxngEngines = sourceFilters.length && !sourceFilters.includes("searxng") ? [] : explicitEngines;
    const namedSearxngIds = (ids: readonly string[]): string[] =>
      ids.filter((id) => catalog.byId.get(id)?.searxngEngine !== undefined);
    let refs: string[];
    if (filterRef === "searxng") {
      if (!input.explicit) {
        refs = ["searxng"];
      } else {
        const named = namedSearxngIds(explicitSourceIds);
        refs = [...named];
        if (
          searxngEngines.length > 0 ||
          (named.length === 0 && explicitSourceIds.includes("searxng"))
        ) {
          refs.push("searxng");
        }
      }
    } else if (sourceFilters.length > 0) {
      refs = [...sourceFilters];
    } else {
      refs = explicitSourceIds.filter((id) => id !== "searxng");
      if (
        searxngEngines.length > 0 ||
        (namedSearxngIds(explicitSourceIds).length === 0 && explicitSourceIds.includes("searxng"))
      ) {
        refs.push("searxng");
      }
    }
    for (const ref of refs) {
      const found = lookupSource(catalog, ref);
      if (!found.ok) {
        issues.push({
          path: "engines",
          category: primaryCategory,
          source: ref,
          reason: found.reason === "ambiguous" ? "ambiguous_source" : "unknown_source",
          message:
            found.reason === "ambiguous"
              ? `显式指定的源 ${ref} 有歧义：${found.matches.join(", ")}`
              : `显式指定了未知源 ${ref}`,
        });
        continue;
      }
      if (requestedIds.has(found.source.id)) continue;
      requestedIds.add(found.source.id);
      const source = found.source;
      // SearXNG（虚拟或具名）不得抢占已注册的插件自有类别；具名源只放行原生类别或当前类别策略明确分配给它的类别。
      const explicitCategoryAllowed = ((): boolean => {
        if (!source.isSearxng) return supports(source, categories);
        const entries = categories.map((category) => catalog.categoryByName.get(category));
        if (entries.some((entry) => entry?.kind === "owned")) return false;
        if (supports(source, categories)) return true;
        if (!source.searxngEngine) return false;
        return categories.every((category, index) => {
          const entry = entries[index];
          if (entry?.kind === "native") return true;
          if (entry) return false;
          return resolvePolicy(category, routing, catalog).roles[source.id] !== undefined;
        });
      })();
      if (!explicitCategoryAllowed) {
        issues.push({
          path: "engines",
          category: primaryCategory,
          source: source.id,
          reason: "unsupported_category",
          message: `源 ${source.id} 不支持请求类别 ${categories.join(",")}`,
        });
        continue;
      }
      candidates.push(makeCandidate(source, "explicit", 1, candidates.length, "显式指定"));
    }
    const plan: RoutePlan = {
      category: primaryCategory,
      categories,
      mode: "explicit",
      policy,
      issues,
      candidates,
      resident: [],
      rotatingBatches: [],
      fallback: [],
      ...(searxngEngines.length > 0 ? { searxngEngines } : {}),
      signature: "",
    };
    plan.signature = routeSignature(plan, catalog);
    return plan;
  }

  // ---- 自动/显式策略路由 ----
  const ownedEntry = catalog.categoryByName.get(primaryCategory);
  const restrictToOwner = ownedEntry?.kind === "owned" && ownedEntry.owner;
  const eligibleSources: SourceDescriptor[] = [];
  for (const source of catalog.sources) {
    if (source.group === "gateway.reverse_image" && !input.reverseImageSources?.includes(source.id)) continue;
    if (restrictToOwner && source.id !== restrictToOwner) continue;
    if (ownedEntry?.kind === "owned" && !restrictToOwner) continue;
    if (source.searxngEngine ? !policy.roles[source.id] : !supports(source, categories)) continue;
    eligibleSources.push(source);
  }

  // 未指定反图策略时沿用 SearXNG 与配置源并发的默认行为，显式角色仍由统一调度器执行。
  const reverseDefaults = input.reverseImageSources?.length &&
    !Object.keys(routing?.categories ?? {}).some((key) => normalizeCategory(key) === primaryCategory);
  const order = reverseDefaults ? ["searxng", ...input.reverseImageSources!] : policy.order;
  const orderIndex = new Map(order.map((id, index) => [id, index]));
  const catalogIndex = new Map(catalog.sources.map((source, index) => [source.id, index]));
  const rolesById = policy.roles;

  const roleBuckets: Record<RoutingRole, SourceDescriptor[]> = {
    resident: [],
    rotating: [],
    fallback: [],
  };
  const candidates: PlanCandidate[] = [];

  for (const source of eligibleSources) {
    const assigned: RoutingRole | undefined = rolesById[source.id];
    let role: RoutingRole;
    if (policy.exclude.has(source.id)) {
      candidates.push({
        ...makeCandidate(source, assigned ?? policy.defaultRole, 0, 0, "被路由策略排除"),
        skipReason: "excluded",
      });
      continue;
    }
    if (policy.mode === "explicit") {
      if (!assigned) {
        candidates.push({
          ...makeCandidate(source, policy.defaultRole, 0, 0, "显式模式下未列入允许源"),
          skipReason: "not_allowed",
        });
        continue;
      }
      role = assigned;
    } else {
      const searxngAutoRole: RoutingRole | "exclude" = policy.searxngRole;
      const isVirtualSearxng = Boolean(source.isSearxng && !source.searxngEngine);
      if (!assigned && isVirtualSearxng && searxngAutoRole === "exclude") {
        candidates.push({
          ...makeCandidate(source, "fallback", 0, 0, "SearXNG 角色配置为排除"),
          skipReason: "excluded",
        });
        continue;
      }
      const defaultResident = reverseDefaults && (isVirtualSearxng || source.group === "gateway.reverse_image");
      role = assigned ?? (defaultResident ? "resident" : isVirtualSearxng ? (searxngAutoRole as RoutingRole) : policy.defaultRole);
    }
    roleBuckets[role].push(source);
  }

  const sortBucket = (list: SourceDescriptor[]): SourceDescriptor[] =>
    [...list].sort((a, b) => {
      const oa = orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const ob = orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return (catalogIndex.get(a.id) ?? 0) - (catalogIndex.get(b.id) ?? 0);
    });

  const residentOrdered = sortBucket(roleBuckets.resident);
  const rotatingOrdered = sortBucket(roleBuckets.rotating);
  const fallbackOrdered = sortBucket(roleBuckets.fallback);

  const effectiveFanout = Math.max(
    1,
    Math.min(8, Math.floor(input.fanout ?? policy.fanout ?? input.defaultFanout ?? 1)),
  );
  const rotatingBatches: RoutePlanBatch[] = [];
  for (let i = 0; i < rotatingOrdered.length; i += effectiveFanout) {
    rotatingBatches.push({
      index: rotatingBatches.length + 1,
      sources: rotatingOrdered.slice(i, i + effectiveFanout).map((s) => s.id),
    });
  }

  const addRoleCandidates = (
    list: SourceDescriptor[],
    role: RoutingRole,
    batches?: RoutePlanBatch[],
  ): void => {
    list.forEach((source, index) => {
      const batch = batches?.find((b) => b.sources.includes(source.id))?.index ?? 0;
      const explicitReason = rolesById[source.id]
        ? `类别策略 ${primaryCategory} 显式指定角色 ${role}`
        : policy.mode === "explicit"
          ? `显式模式允许源，角色 ${role}`
          : source.isSearxng
            ? `SearXNG 默认兜底（routing.searxng_role=${policy.searxngRole}）`
            : `自动发现，默认角色 ${role}（${primaryCategory}）`;
      candidates.push(makeCandidate(source, role, batch, index, explicitReason));
    });
  };
  addRoleCandidates(residentOrdered, "resident");
  addRoleCandidates(rotatingOrdered, "rotating", rotatingBatches);
  addRoleCandidates(fallbackOrdered, "fallback");

  const plan: RoutePlan = {
    category: primaryCategory,
    categories,
    mode: policy.mode,
    policy,
    issues,
    candidates,
    resident: residentOrdered.map((s) => s.id),
    rotatingBatches,
    fallback: fallbackOrdered.map((s) => s.id),
    signature: "",
  };
  plan.signature = routeSignature(plan, catalog);
  return plan;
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
        searxngRole: plan.policy.searxngRole,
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
    searxngEngines: plan.searxngEngines ?? [],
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
