/**
 * DeepSeek 通用上游 provider：仅在 general 查询中与 searxng 并发。
 *
 * - `raw`：调用 DeepSeek Search API，官方 rerank_score 用于源内排序 / min_score；
 * - `harness`：模拟 DeepSeek Harness 的 Messages + `deepseek_web_search`，无原始分。
 *
 * 运行期 secrets 已解析；CLI 的 available() 可能拿到 `env:NAME` 原文，需再解析一次。
 */

import type {
  EngineProvider,
  EngineProviderContext,
  GatewayUpstreamOptions,
  RecallCapability,
} from "../provider.js";
import { asObject, dig, nonEmptyString, numberOr } from "../values.js";
import { searchDeepSeekHarness, searchDeepSeekRaw } from "../../search/deepseek.js";
import { resolveSourceRecall } from "../../search/recall.js";
import { resolveSecretValue } from "../../settings/secret-ref.js";
import { secretEnvNameForPath } from "../../settings/secrets.js";

const DEFAULT_RAW_BASE_URL = "https://api.deepseek.com/v1/tools";
const DEFAULT_HARNESS_BASE_URL = "https://api.deepseek.com/anthropic/v1";
const DEFAULT_LIMIT = 10;

function configuredLimit(ctx: EngineProviderContext): number {
  const raw = numberOr(deepseekConfig(ctx).limit, DEFAULT_LIMIT);
  if (!Number.isFinite(raw)) return DEFAULT_LIMIT;
  return Math.max(1, Math.floor(raw));
}

function countRecall(ctx: EngineProviderContext): RecallCapability {
  const limit = configuredLimit(ctx);
  return { mode: "count", defaultLimit: limit, maxLimit: limit };
}

function deepseekConfig(ctx: EngineProviderContext): Record<string, unknown> {
  return asObject(asObject(ctx.config.search).deepseek);
}

/** CLI 传入的密钥可能是 `env:NAME`，解析后再判断；只放在环境变量里时也可见。 */
function secret(ctx: EngineProviderContext): string {
  const value = dig(ctx.secrets, ["search", "deepseek", "api_key"]);
  const resolved = resolveSecretValue(nonEmptyString(value) ?? "").trim();
  if (resolved.length > 0) return resolved;
  const envName = secretEnvNameForPath(["search", "deepseek", "api_key"]);
  return envName === undefined ? "" : (process.env[envName] ?? "").trim();
}

export const deepseekProvider: EngineProvider = {
  id: "gateway.upstream:deepseek",
  group: "gateway.upstream",
  name: "deepseek",
  kind: "gateway",
  displayName: "DeepSeek",
  account: "deepseek",
  aliases: ["deepseek"],
  routing: () => ["general"],
  capabilities: (ctx) => [
    {
      category: "general",
      requiresQuery: true,
      options: ["language", "safeSearch", "limit", "minScore"],
      recall: countRecall(ctx),
    },
  ],
  requires: ["secrets.search.deepseek.api_key"],
  available: (ctx) => secret(ctx).length > 0,
  enabled: (ctx) => deepseekConfig(ctx).enabled === true,
  enabledPath: ["search", "deepseek", "enabled"],
  timeoutMs: (ctx) => {
    const config = deepseekConfig(ctx);
    const api = asObject(config.api);
    const harness = asObject(config.harness);
    return config.mode === "harness"
      ? numberOr(harness.timeout_ms, 60_000)
      : numberOr(api.timeout_ms, 20_000);
  },
  authHint: "在 secrets.yaml 配置 search.deepseek.api_key，或设置 DEEPSEEK_API_KEY 环境变量。",
  runtime: {
    kind: "upstream",
    search(query: string, options: GatewayUpstreamOptions, ctx) {
      const config = deepseekConfig(ctx);
      const apiKey = secret(ctx);
      if (!apiKey) {
        return Promise.resolve({
          ok: false as const,
          error: { kind: "auth" as const, message: "DeepSeek 未配置 API key" },
          latencyMs: 0,
        });
      }

      // 配置里的 limit 是单源默认量与保护上限；调度器传入的召回目标可显式调低。
      const recall = countRecall(ctx);
      const limit =
        resolveSourceRecall(
          recall,
          options.recallLimit ?? options.limit,
          configuredLimit(ctx),
        ) ?? configuredLimit(ctx);

      if (config.mode === "harness") {
        const harness = asObject(config.harness);
        const configuredTimeout = numberOr(harness.timeout_ms, 60_000);
        return searchDeepSeekHarness(query, {
          baseUrl: nonEmptyString(harness.base_url) ?? DEFAULT_HARNESS_BASE_URL,
          apiKey,
          timeoutMs:
            options.timeoutMs !== undefined
              ? Math.max(1, Math.min(configuredTimeout, options.timeoutMs))
              : configuredTimeout,
          limit,
          model: nonEmptyString(harness.model) ?? "deepseek-flash",
          maxTokens: numberOr(harness.max_tokens, 4096),
          apiVersion: nonEmptyString(harness.api_version) ?? "2023-06-01",
          ...(options.signal ? { signal: options.signal } : {}),
        });
      }

      const api = asObject(config.api);
      const configuredTimeout = numberOr(api.timeout_ms, 20_000);
      return searchDeepSeekRaw(query, {
        baseUrl: nonEmptyString(api.base_url) ?? DEFAULT_RAW_BASE_URL,
        apiKey,
        timeoutMs:
          options.timeoutMs !== undefined
            ? Math.max(1, Math.min(configuredTimeout, options.timeoutMs))
            : configuredTimeout,
        limit,
        needContent: api.need_content === true,
        localization: nonEmptyString(api.localization) ?? "",
        minScore: options.minScore,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },
  },
};
