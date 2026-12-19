/** `search` 的对象范围约束：只允许对象所属 V2 插件的 searchable 对象类型。 */

import { z } from "zod";
import { parseRef } from "../engines/ref.js";
import type { SourceCatalog, SourceDescriptor } from "../engines/source-catalog.js";
import type { ObjectPlugin, ResolvedObject } from "../extensions/objects.js";
import { ErrorCodes } from "../utils/errors.js";
import { raceWithAbort, refreshDeadline } from "../utils/timeout.js";
import type { RequestBudget } from "./budget.js";
import { canceledOutcome, invalidSearchOutcome } from "./service-helpers.js";
import type {
  RequestScope,
  SearchFailure,
  SearchScope,
} from "./service-types.js";

export interface ObjectSearchBinding {
  readonly scope: SearchScope;
  readonly pluginId: string;
  readonly address: string;
  readonly sourceId: string;
  readonly plugin: ObjectPlugin;
}

export const searchScopeSchema = z.strictObject({
  ref: z.string("ref 必须是字符串").refine((value) => value.trim().length > 0, "ref 不能为空"),
  version: z
    .string("version 必须是字符串")
    .refine((value) => value.trim().length > 0, "version 不能为空")
    .optional(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isObjectPlugin(value: unknown): value is ObjectPlugin {
  if (!isRecord(value)) return false;
  return (
    typeof value.pluginId === "string" &&
    Array.isArray(value.objects) &&
    typeof value.resolve === "function"
  );
}

function findOwnerSource(catalog: SourceCatalog, pluginId: string): SourceDescriptor | undefined {
  const matches = catalog.sources.filter(
    (source) =>
      source.group === "gateway.search" &&
      source.pluginId === pluginId &&
      source.parentId === undefined,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function invalidScope(scope: RequestScope, message: string): SearchFailure {
  scope.metrics.extra.outcome = "invalid";
  scope.metrics.extra.errorCode = ErrorCodes.SEARCH_INVALID;
  return invalidSearchOutcome(`搜索范围无效：${message}`);
}

function canceledScope(scope: RequestScope, reason: "cancelled" | "budget"): SearchFailure {
  return canceledOutcome(reason, scope.budget.totalMs, scope.metrics.extra);
}

function stopReason(budget: RequestBudget): "cancelled" | "budget" | undefined {
  refreshDeadline(budget.signal);
  if (budget.canceled) return "cancelled";
  if (budget.exhausted || budget.timedOut) return "budget";
  return undefined;
}

function resolveFailureMessage(error: unknown): string {
  const code = isRecord(error) && typeof error.code === "string" ? error.code.trim() : "";
  if (code === "OBJECT_VERSION_MISMATCH") return "对象版本与请求不一致";
  if (code === "OBJECT_INVALID_REF") return "无效的对象引用";
  if (code === "OBJECT_NOT_FOUND") return "对象不存在";
  return "对象引用解析失败";
}

function validateResolvedScope(
  scope: RequestScope,
  binding: ObjectSearchBinding,
  resolved: ResolvedObject,
): SearchFailure | undefined {
  if (binding.scope.version !== undefined && resolved.version !== binding.scope.version) {
    return invalidScope(scope, "对象版本与请求不一致");
  }
  const definition = binding.plugin.objects.find((item) => item.type === resolved.type);
  if (definition?.searchable !== true) {
    return invalidScope(scope, `对象类型 ${resolved.type} 未声明 searchable: true`);
  }
  return undefined;
}

/** 仅做本地归属与范围绑定，不触发插件解析。 */
export function bindObjectSearchScope(
  scope: RequestScope,
  catalog: SourceCatalog,
  rawScope: unknown,
): ObjectSearchBinding | SearchFailure {
  const parsed = searchScopeSchema.safeParse(rawScope);
  if (!parsed.success) {
    return invalidScope(scope, "scope 必须是仅含非空 ref 与可选非空 version 的对象");
  }
  const ref = parseRef(parsed.data.ref);
  if (!ref) return invalidScope(scope, "引用格式无效");
  const plugin = scope.runtime.searchDeps.objectPlugins?.get(ref.pluginId);
  if (!isObjectPlugin(plugin)) {
    return invalidScope(scope, `未注册对象插件 ${ref.pluginId}`);
  }
  const source = findOwnerSource(catalog, ref.pluginId);
  if (!source) {
    return invalidScope(scope, `对象插件 ${ref.pluginId} 没有可用的 V2 搜索源`);
  }
  return {
    scope: parsed.data,
    pluginId: ref.pluginId,
    address: ref.address,
    sourceId: source.id,
    plugin,
  };
}

/** 计划校验通过后再调用插件 resolve，并校验类型 searchable 与版本。 */
export async function confirmObjectSearchScope(
  scope: RequestScope,
  binding: ObjectSearchBinding,
): Promise<SearchFailure | undefined> {
  const before = stopReason(scope.budget);
  if (before) return canceledScope(scope, before);
  try {
    const pending = binding.plugin.resolve(binding.address, {
      ...(binding.scope.version !== undefined ? { version: binding.scope.version } : {}),
      signal: scope.budget.signal,
    });
    const resolved = await raceWithAbort(
      Promise.resolve(pending),
      scope.budget.signal,
      () => scope.budget.timedOut,
    );
    const after = stopReason(scope.budget);
    if (after) return canceledScope(scope, after);
    return validateResolvedScope(scope, binding, resolved);
  } catch (error) {
    const after = stopReason(scope.budget);
    if (after) return canceledScope(scope, after);
    return invalidScope(scope, resolveFailureMessage(error));
  }
}

/** 显式 engines 与类别源限定都不得指向 scope 所属插件以外的源。 */
export function scopeSelectionError(
  sourceIds: readonly string[],
  sourceFilters: readonly string[],
  binding: ObjectSearchBinding,
): string | undefined {
  const foreignSource = sourceIds.find((id) => id !== binding.sourceId);
  if (foreignSource) {
    return `搜索范围属于 ${binding.sourceId}，不能显式选择其他源 ${foreignSource}`;
  }
  const foreignFilter = sourceFilters.find((id) => id !== binding.sourceId);
  if (foreignFilter) {
    return `搜索范围属于 ${binding.sourceId}，不能限定到其他源 ${foreignFilter}`;
  }
  return undefined;
}
