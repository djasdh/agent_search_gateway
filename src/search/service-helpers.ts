import { ErrorCodes, withCode } from "../utils/errors.js";
import type { GatewaySearchError } from "../engines/provider.js";
import type { CleanedResult } from "./clean.js";
import { mmrSelect, mmrSelectWithTail, registeredDomainOfUrl } from "./embedding/diversity.js";
import type { RoutePlanMetric } from "./metrics.js";
import type { RequestBudget } from "./budget.js";
import type { RoutePlan } from "./routing.js";
import type { SearchFailure, SearchMetrics, SearchOutcome } from "./service-types.js";
import { isMalformedEnvelopeError } from "./candidate.js";
import { publicCodeForCategory } from "./source-error.js";

export function errorRequiresAuth(error: GatewaySearchError | undefined): boolean {
  if (!error) return false;
  if (error.category) {
    return error.category === "authentication" || error.category === "permission_denied";
  }
  return error.kind === "auth" || error.status === 401 || error.status === 403;
}

function categoryFailureCode(
  error: GatewaySearchError,
): NonNullable<SearchOutcome["code"]> | undefined {
  if (!error.category) return undefined;
  const code = publicCodeForCategory(error.category);
  if (code) return code;
  return error.category === "cancelled" ? ErrorCodes.SEARCH_TIMEOUT : undefined;
}

function isLegacyAuthError(error: GatewaySearchError): boolean {
  return error.kind === "auth" || error.status === 401 || error.status === 403;
}

function isLegacyTimeoutError(error: GatewaySearchError): boolean {
  return error.kind === "timeout" || error.status === 408 || error.status === 504;
}

function legacyFailureCode(
  error: GatewaySearchError,
): NonNullable<SearchOutcome["code"]> {
  if (isMalformedEnvelopeError(error)) return ErrorCodes.SEARCH_UPSTREAM;
  if (isLegacyAuthError(error)) return ErrorCodes.SEARCH_AUTH_REQUIRED;
  if (isLegacyTimeoutError(error)) return ErrorCodes.SEARCH_TIMEOUT;
  // 源方返回的 invalid / 4xx 不得冒充调用者级非法输入。
  return ErrorCodes.SEARCH_UPSTREAM;
}

/**
 * 源实际失败类型 → 对外错误码；普通 search 与 single 共用。
 * 已归一化的分类直接映射公开码；显式本地 invalid_request 保留 SEARCH_INVALID。
 * 畸形结果外层按上游协议故障处理。
 */
export function errorCodeForFailure(
  error: GatewaySearchError | undefined,
  skipReason?: string,
): NonNullable<SearchOutcome["code"]> {
  if (skipReason === "missing_credentials") return ErrorCodes.SEARCH_AUTH_REQUIRED;
  if (!error) return ErrorCodes.SEARCH_UPSTREAM;
  return categoryFailureCode(error) ?? legacyFailureCode(error);
}

export function invalidSearchOutcome(message: string): SearchFailure {
  return {
    ok: false,
    code: ErrorCodes.SEARCH_INVALID,
    text: withCode(ErrorCodes.SEARCH_INVALID, message),
  };
}

export function canceledOutcome(
  reason: "cancelled" | "budget",
  totalBudgetMs: number,
  extra: Partial<SearchMetrics>,
): SearchFailure {
  const code = ErrorCodes.SEARCH_TIMEOUT;
  extra.outcome = reason === "cancelled" ? "cancelled" : "timeout";
  extra.errorCode = code;
  extra.incomplete = true;
  const message = reason === "cancelled" ? "请求已取消" : `请求预算耗尽（>${totalBudgetMs}ms）`;
  return {
    ok: false,
    code,
    text: withCode(code, `搜索失败（timeout）：${message}\n\n请稍后重试，或更换关键词。`),
  };
}

export function budgetStopReason(
  budget: RequestBudget,
): "cancelled" | "budget" | undefined {
  if (budget.canceled) return "cancelled";
  if (budget.exhausted) return "budget";
  return undefined;
}

export function isSearchFailure(value: object): value is SearchFailure {
  return "ok" in value && value.ok === false;
}

export function outcomeForCode(code: string | undefined): NonNullable<SearchMetrics["outcome"]> {
  switch (code) {
    case ErrorCodes.SEARCH_INVALID:
      return "invalid";
    case ErrorCodes.SEARCH_AUTH_REQUIRED:
      return "auth_required";
    case ErrorCodes.SEARCH_TIMEOUT:
      return "timeout";
    case ErrorCodes.SEARCH_UPSTREAM:
      return "upstream_error";
    default:
      return "upstream_error";
  }
}

const SKIP_REASON_TEXT = new Map<string, string>([
  ["missing_credentials", "未配置凭据"],
  ["rate_limited", "限流冷却中"],
  ["quota_exhausted", "额度已耗尽"],
  ["disabled", "已禁用"],
  ["excluded", "被路由策略排除"],
  ["not_allowed", "不在显式允许源中"],
  ["no_free_engine", "没有符合本次请求的非商业 SearXNG 引擎"],
  ["no_runtime", "源未提供执行实现"],
  ["config_timeout", "配置探测超时"],
  ["timeout", "请求超时"],
  ["image_not_published", "本地图片未发布到公网图床，tineye 未参与"],
]);

export function skipReasonText(reason: string | undefined): string {
  return SKIP_REASON_TEXT.get(reason ?? "") ?? "不可用";
}

export function toRoutePlanMetric(plan: RoutePlan): RoutePlanMetric {
  return {
    category: plan.category,
    categories: plan.categories,
    mode: plan.mode,
    signature: plan.signature,
    resident: [...plan.resident],
    rotatingBatches: plan.rotatingBatches.map((batch) => ({ index: batch.index, sources: [...batch.sources] })),
    fallback: [...plan.fallback],
    candidates: plan.candidates.map((candidate) => ({
      sourceId: candidate.sourceId,
      role: candidate.role,
      batch: candidate.batch,
      priority: candidate.priority,
      enabled: candidate.enabled,
      available: candidate.available,
      ...(candidate.skipReason ? { skipReason: candidate.skipReason } : {}),
      reason: candidate.reason,
    })),
    issues: plan.issues.map((issue) => ({
      path: issue.path,
      reason: issue.reason,
      message: issue.message,
    })),
  };
}

/** 解析逗号分隔的 engines / categories（保留原始大小写；比较时再逐项小写）。 */
export function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 可用引擎示例（按 /config 顺序取前 5 个，避免提示过长）。 */
export function availableEngineSample(engines: Set<string>): string {
  return [...engines].slice(0, 5).join(", ");
}

/** 请求是否只要图片（显式 `images` 类别；非 general 类别即「只要这一类」）。 */
export function isImageQuery(categories: string | undefined, extra: string[] = []): boolean {
  const want = new Set(["images", ...extra.map((c) => c.trim().toLowerCase()).filter((c) => c.length > 0)]);
  return (categories ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .some((c) => want.has(c));
}

/**
 * 反向图搜触发判定（ADR-0010）：请求类别里出现配置的类别名（大小写不敏感）。
 */
export function isReverseImageQuery(categories: string | undefined, canonical: string): boolean {
  const want = (canonical ?? "").trim().toLowerCase();
  if (!want) return false;
  return (categories ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .some((c) => c === want);
}

/**
 * 把请求类别里的配置类别名（大小写变体）归一成规范名后转发。
 */
export function canonicalizeCategories(categories: string | undefined, canonical: string): string | undefined {
  if (!categories || !canonical) return categories;
  const want = canonical.toLowerCase();
  const parts = categories.split(",").map((c) => c.trim());
  if (!parts.some((c) => c.toLowerCase() === want)) return categories;
  return parts
    .filter((c) => c.length > 0)
    .map((c) => (c.toLowerCase() === want ? canonical : c))
    .join(",");
}

interface ScoredImageCandidate {
  score: number;
  item: CleanedResult;
}

function imageCandidates(
  results: readonly CleanedResult[],
): ScoredImageCandidate[] | undefined {
  const scored: ScoredImageCandidate[] = [];
  for (const item of results) {
    const score = item.rerankScore ?? item.fusionScore ?? item.score;
    // 缺失分不按 0 参与 MMR 比较；没有可比值时保留上游顺序和上限截取。
    if (score === undefined) return undefined;
    scored.push({ score, item });
  }
  return scored;
}

function imageCandidateDomain(candidate: ScoredImageCandidate): string | undefined {
  return candidate.item.url ? registeredDomainOfUrl(candidate.item.url) : undefined;
}

/**
 * 图片查询的排序：不 embedding、不召回语料；沿用 rerank 的 `score × boost` 顺序；
 * 多样性开启时只保留同注册域上限。
 */
export function selectImageResults(
  results: CleanedResult[],
  limit: number,
  diversity: { enabled: boolean; mmrLambda: number; maxPerDomain: number },
): CleanedResult[] {
  if (!diversity.enabled) return results.slice(0, limit);
  const scored = imageCandidates(results);
  if (!scored) return results.slice(0, limit);
  return mmrSelect(
    scored,
    limit,
    { mmrLambda: diversity.mmrLambda, maxPerDomain: diversity.maxPerDomain },
    imageCandidateDomain,
  ).map((c) => c.item);
}

/**
 * 带完整可遍历排序快照的图片选择：第一页严格沿用 selectImageResults；
 * 后续候选按原顺序补齐且继续遵守同域上限，不做全量 MMR。
 */
export function selectImageResultsWithAll(
  results: CleanedResult[],
  limit: number,
  diversity: { enabled: boolean; mmrLambda: number; maxPerDomain: number },
): { ranked: CleanedResult[]; allRanked: CleanedResult[] } {
  if (!diversity.enabled) {
    const allRanked = results.slice();
    return { ranked: allRanked.slice(0, limit), allRanked };
  }
  const scored = imageCandidates(results);
  if (!scored) {
    const allRanked = results.slice();
    return { ranked: allRanked.slice(0, limit), allRanked };
  }
  const { ordered } = mmrSelectWithTail(
    scored,
    limit,
    { mmrLambda: diversity.mmrLambda, maxPerDomain: diversity.maxPerDomain },
    imageCandidateDomain,
  );
  const allRanked = ordered.map((c) => c.item);
  return { ranked: allRanked.slice(0, limit), allRanked };
}

/** query 里给出的图源地址是否可用：`new URL` 能解析且协议是 http/https。 */
export function isHttpUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
