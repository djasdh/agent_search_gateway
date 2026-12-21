/** 来源额度策略：规范 ID 映射声明；默认值与官方依据见 docs/source-quota-providers.md。 */
import type { GatewayBillingInfo } from "../engines/provider.js";
import { asObject, dig } from "../engines/values.js";
import type { SourceFeedback, SourcePolicy } from "./state.js";
import { accountFor, DEFAULT_RETRY_MS, effectiveRecall, pickOverride, quotaAt, secretAt, type Override } from "./policies/config.js";
import { nativeApiKey } from "./credentials.js";
import { deepseekRule } from "./policies/deepseek.js";
import { defaultRule } from "./policies/default.js";
import { exaRule } from "./policies/exa.js";
import { retryFields, usedFromBilling } from "./policies/feedback.js";
import { firecrawlRule } from "./policies/firecrawl.js";
import { REVERSE_RULES } from "./policies/reverse-image.js";
import { tavilyRule } from "./policies/tavily.js";
import { zhihuRule } from "./policies/zhihu.js";
import type { PolicyKind, SourceRule } from "./policies/types.js";

const SEARCH_RULES = new Map<string, SourceRule>([
  ["gateway.search:exa", exaRule],
  ["gateway.search:tavily", tavilyRule],
  ["gateway.search:firecrawl", firecrawlRule],
  ["gateway.search:zhihu", zhihuRule],
  ["gateway.search:zhihu_web", zhihuRule],
  ["gateway.upstream:deepseek", deepseekRule],
]);
const FETCH_RULES = new Map<string, SourceRule>([
  ["native:tavily", tavilyRule],
  ["native:firecrawl", firecrawlRule],
]);

interface Target {
  rule: SourceRule;
  account: string;
  overrides: readonly Override[];
  retryMs?: number;
  recall: number;
}

function sourceKey(config: unknown, kind: PolicyKind, id: string): string {
  if (kind !== "search" || !id.includes(":")) return id || "unknown";
  const parent = id.slice(0, id.indexOf(":"));
  return asObject(dig(config, ["search", "sources", parent])).type === "searxng" ? parent : id;
}

function reverseTarget(config: unknown, secrets: unknown, id: string): Target | undefined {
  const entry = REVERSE_RULES.get(id);
  if (!entry) return undefined;
  const quota = quotaAt(config, entry.path);
  const account = entry.secretPath
    ? accountFor("saucenao", secretAt(secrets, entry.secretPath))
    : `source:search:${id}`;
  return { rule: defaultRule, account, overrides: [quota], retryMs: quota.retryMs, recall: 0 };
}

function configuredTarget(
  config: unknown, secrets: unknown, kind: PolicyKind, id: string, recallLimit?: number,
): Target | undefined {
  const rule = (kind === "fetch" ? FETCH_RULES : SEARCH_RULES).get(id);
  if (!rule) return undefined;
  const search = quotaAt(config, ["search", rule.vendor, "quota"]);
  const fetch = quotaAt(config, ["fetch", rule.vendor, "quota"]);
  const hasExplicitLimit = search.limit !== undefined || fetch.limit !== undefined;
  return {
    rule,
    account: accountForRule(rule, id, hasExplicitLimit, secrets),
    overrides: [search, fetch],
    retryMs: (kind === "fetch" ? fetch : search).retryMs,
    recall: effectiveRecall(config, rule.vendor, recallLimit),
  };
}

/** 仅当来源声明了 dynamicAccountKey 且未显式限额时追加动态账户键。 */
function accountForRule(
  rule: SourceRule,
  id: string,
  hasExplicitLimit: boolean,
  secrets: unknown,
): string {
  const base = accountFor(rule.vendor, nativeApiKey(secrets, rule.vendor));
  const dynamicKey = rule.dynamicAccountKey?.(id, hasExplicitLimit);
  return dynamicKey === undefined ? base : `${base}:${dynamicKey}`;
}

function unknownTarget(config: unknown, kind: PolicyKind, id: string): Target {
  const key = sourceKey(config, kind, id);
  const quota = kind === "search"
    ? pickOverride([
        quotaAt(config, ["extensions", id, "quota"]),
        quotaAt(config, ["search", "sources", key, "quota"]),
      ])
    : {};
  return { rule: defaultRule, account: `source:${kind}:${key}`, overrides: [quota], retryMs: quota.retryMs, recall: 0 };
}

function resolveTarget(config: unknown, secrets: unknown, kind: PolicyKind, id: string, recallLimit?: number): Target {
  if (kind === "search") {
    const reverse = reverseTarget(config, secrets, id);
    if (reverse) return reverse;
  }
  return configuredTarget(config, secrets, kind, id, recallLimit) ?? unknownTarget(config, kind, id);
}

export function sourcePolicy(
  config: unknown,
  secrets: unknown,
  kind: "search" | "fetch",
  id: string,
  recallLimit?: number,
): SourcePolicy {
  const target = resolveTarget(config, secrets, kind, id, recallLimit);
  const quota = pickOverride(target.overrides);
  const defaultLimit = target.rule.defaultLimit?.(config) ?? target.rule.limit;
  const retryMs = target.retryMs ?? target.rule.retryMs ?? DEFAULT_RETRY_MS;
  return {
    account: target.account,
    limit: quota.limit ?? defaultLimit,
    period: quota.period ?? target.rule.period,
    retryMs,
    units: target.rule.units(kind, target.recall),
    unit: target.rule.unit,
  };
}

/** 来源是否显式配置了 quota 字段（值恰好等于默认也算覆盖）；判定规则与 quota 读取一致。 */
export function sourcePolicyOverridden(
  config: unknown,
  kind: "search" | "fetch",
  id: string,
): boolean {
  const target = resolveTarget(config, {}, kind, id);
  const quota = pickOverride(target.overrides);
  return (
    quota.limit !== undefined ||
    quota.period !== undefined ||
    target.retryMs !== undefined
  );
}

export function sourceFeedback(
  p: SourcePolicy,
  billing?: GatewayBillingInfo,
  error?: { quotaExhausted?: boolean; category?: string; retryAfterMs?: number },
): SourceFeedback {
  const used = usedFromBilling(p.unit, billing);
  return { ...(used !== undefined ? { used } : {}), ...retryFields(p, error) };
}
