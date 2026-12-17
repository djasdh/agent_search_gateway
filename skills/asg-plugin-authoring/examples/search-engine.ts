/**
 * 最小可复制的 search engine 示例（`gateway.search` 文本源）。
 *
 * 放到插件仓库的 `src/engine.ts`，入口 `src/index.ts` 里：
 *
 *   import { exampleProvider } from "./engine.js";
 *   export const engine = exampleProvider;
 *
 * `asg-extension.json` 需要 `provides: ["search"]`（与 fetch 同时存在时写
 * `["search", "fetch"]`），并用 `config_schema` 声明下面的字段。
 * 约定 manifest id 为 `example`：配置存在 `extensions.example.config`。
 */
import type {
  EngineProvider, EngineProviderContext, GatewaySearchResult,
} from "./sdk/engine.js";
import type { SearxngResult } from "./sdk/searxng.js";
import { asObject, nonEmptyString, numberOr } from "./sdk/values.js";

const DEFAULT_BASE_URL = "https://api.example.com";
const DEFAULT_CATEGORY = "example";
const DEFAULT_HOT_CATEGORY = "example_hot";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RECALL_LIMIT = 10;
const MAX_RECALL_LIMIT = 50;

/**
 * 插件私有配置。
 *
 * `ctx.pluginConfig` 已由宿主按 manifest 的 config_schema 校验并补齐默认值，
 * 这里再做一层防御式读取，方便单测直接构造不完整对象。
 */
function pluginConfig(ctx: EngineProviderContext): Readonly<Record<string, unknown>> {
  return ctx.pluginConfig ?? {};
}

function baseUrlOf(ctx: EngineProviderContext): string {
  return nonEmptyString(pluginConfig(ctx).base_url) ?? DEFAULT_BASE_URL;
}

function categoryOf(ctx: EngineProviderContext): string {
  return nonEmptyString(pluginConfig(ctx).category) ?? DEFAULT_CATEGORY;
}

function hotCategoryOf(ctx: EngineProviderContext): string {
  return nonEmptyString(pluginConfig(ctx).hot_category) ?? DEFAULT_HOT_CATEGORY;
}

function timeoutMsOf(ctx: EngineProviderContext): number {
  return numberOr(pluginConfig(ctx).timeout_ms, DEFAULT_TIMEOUT_MS);
}

interface Row {
  url?: unknown;
  title?: unknown;
  snippet?: unknown;
  rank?: unknown;
}

/** 上游 JSON → 通用搜索结果；字段不全的行直接丢弃。 */
function mapRows(raw: unknown, limit: number): SearxngResult[] {
  if (!Array.isArray(raw)) return [];
  const out: SearxngResult[] = [];
  for (let i = 0; i < raw.length && out.length < limit; i++) {
    const row = raw[i] as Row | null;
    if (!row || typeof row !== "object") continue;
    const url = typeof row.url === "string" ? row.url : "";
    const title = typeof row.title === "string" ? row.title : "";
    if (!url || !title) continue;
    const rank = typeof row.rank === "number" ? row.rank : i + 1;
    out.push({
      url,
      title,
      content: typeof row.snippet === "string" ? row.snippet : "",
      engine: DEFAULT_CATEGORY,
      // 排名越靠前分越高（宿主可用它做重排）。
      score: Math.max(0.5, 1 - (rank - 1) * 0.02),
    });
  }
  return out;
}

/** 调上游；所有失败都收敛成结构化错误，不抛裸异常。 */
async function callUpstream(
  query: string,
  hot: boolean,
  limit: number,
  signal: AbortSignal,
  ctx: EngineProviderContext,
): Promise<GatewaySearchResult> {
  const started = Date.now();
  const timeoutMs = timeoutMsOf(ctx);
  const url = new URL(hot ? "/hot" : "/search", baseUrlOf(ctx));
  if (!hot) url.searchParams.set("q", query);
  url.searchParams.set("limit", String(limit));

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    // 定时器在 finally 清理，同时约束响应头与响应体读取；signal 用于协作取消。
    const res = await globalThis.fetch(url, { signal: controller.signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: { kind: "api", message: `上游 HTTP ${res.status}` },
      };
    }
    const data = await res.json();
    const rows = asObject(data).results ?? data;
    return {
      ok: true,
      results: mapRows(rows, limit),
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    const timeoutName = (err as Error)?.name;
    const timeout =
      timedOut || timeoutName === "TimeoutError" || timeoutName === "AbortError";
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: {
        kind: timeout ? "timeout" : "network",
        message: timeout ? `请求超时（>${timeoutMs}ms）` : (err as Error).message,
      },
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export const exampleProvider: EngineProvider = {
  id: "gateway.search:example",
  group: "gateway.search",
  name: "example",
  kind: "gateway",
  displayName: "Example",
  authHint: "检查 extensions.example.config.base_url 与网络连通性。",

  // 必填：显式声明本引擎负责的类别与召回能力（字段为 camelCase，没有 options）。
  capabilities(ctx) {
    const recall = { mode: "count" as const, defaultLimit: DEFAULT_RECALL_LIMIT, maxLimit: MAX_RECALL_LIMIT };
    return [
      { category: categoryOf(ctx), own: true, requiresQuery: true, recall },
      { category: hotCategoryOf(ctx), own: true, requiresQuery: false, recall },
    ];
  },

  // 私有配置由 manifest 的 config_schema 声明，不需要核心 settings/schema.ts。
  // 外部元数据只写 enabledPathV2 / requiresV2；loader 加载时归一化为内部 enabledPath / requires。
  enabledPathV2: ["extensions", "example", "config", "enabled"],

  // 前置条件：没有额外密钥/上游开关；用户关闭后由 enabled 处理。
  available: () => true,

  // 引擎自身开关：缺省视为启用。
  enabled: (ctx) => pluginConfig(ctx).enabled !== false,

  runtime: {
    kind: "search",

    // 统一签名；options 只有 categories / recallLimit? / signal，没有 limit / hot / timeoutMs。
    search(query, options, ctx) {
      const hot = options.categories.some(
        (item) => item.trim().toLowerCase() === hotCategoryOf(ctx).toLowerCase(),
      );
      const limit = options.recallLimit ?? DEFAULT_RECALL_LIMIT;
      return callUpstream(query, hot, limit, options.signal, ctx);
    },
  },
};
