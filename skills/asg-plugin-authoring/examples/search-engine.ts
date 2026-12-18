/**
 * 最小可复制的 search engine 模板（V2，`gateway.search` 文本源）。
 * manifest 需声明 `provides: ["search"]` 与 `services: ["http"]`；入口在 `index.ts` 导出 `engine`。
 */
interface ExampleHttp {
  request(url: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Response>;
}
interface ExampleContext {
  pluginConfig?: Readonly<Record<string, unknown>>;
  http?: ExampleHttp;
}
interface SearchOptions {
  recallLimit?: number;
  categories: readonly string[];
  signal: AbortSignal;
}
interface SearchCandidate { ref: string; text: string; score: number; }
interface DisplayItem { title: string; content: string; engines: string[]; }
type SearchErrorKind = "timeout" | "network" | "api" | "invalid";
interface SearchError { kind: SearchErrorKind; message: string; status?: number; }
type SearchResult =
  | { ok: true; results: SearchCandidate[]; latencyMs: number; display: { items: DisplayItem[] } }
  | { ok: false; latencyMs: number; error: SearchError };
interface Row { url: string; title: string; snippet: string; rank: number; }

const DEFAULT_BASE_URL = "https://api.example.com";
const DEFAULT_CATEGORY = "example";
const DEFAULT_HOT_CATEGORY = "example_hot";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RECALL_LIMIT = 10;
const MAX_RECALL_LIMIT = 50;

function config(ctx: ExampleContext): Readonly<Record<string, unknown>> {
  return ctx.pluginConfig ?? {};
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

function rowOf(raw: unknown, index: number): Row | undefined {
  if (!isRecord(raw)) return undefined;
  const url = stringField(raw.url);
  const title = stringField(raw.title);
  if (!url || !title) return undefined;
  if (!isHttpUrl(url)) return undefined;
  return {
    url,
    title,
    snippet: stringField(raw.snippet),
    rank: typeof raw.rank === "number" ? raw.rank : index + 1,
  };
}

/** 上游 JSON → 通用候选 + 展示项；字段不全的行直接丢弃。 */
function mapRows(raw: unknown, limit: number): { results: SearchCandidate[]; items: DisplayItem[] } {
  const results: SearchCandidate[] = [];
  const items: DisplayItem[] = [];
  if (!Array.isArray(raw)) return { results, items };
  for (let i = 0; i < raw.length; i++) {
    if (results.length >= limit) break;
    const row = rowOf(raw[i], i);
    if (!row) continue;
    const score = Math.max(0.5, 1 - (row.rank - 1) * 0.02);
    results.push({ ref: `web@${row.url}`, text: [row.title, row.snippet].filter(Boolean).join(" "), score });
    items.push({ title: row.title, content: row.snippet, engines: [DEFAULT_CATEGORY] });
  }
  return { results, items };
}

function upstreamUrl(query: string, hot: boolean, limit: number, conf: Readonly<Record<string, unknown>>): URL | undefined {
  try {
    const url = new URL(hot ? "/hot" : "/search", textOr(conf.base_url, DEFAULT_BASE_URL));
    if (!hot) url.searchParams.set("q", query);
    url.searchParams.set("limit", String(limit));
    return url;
  } catch {
    return undefined;
  }
}

function errorName(err: unknown): string | undefined {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" ? name : undefined;
}

function failure(error: SearchError, started: number): SearchResult {
  return { ok: false, error, latencyMs: Date.now() - started };
}

function failedSearch(signal: AbortSignal, err: unknown, timeoutMs: number, started: number): SearchResult {
  const name = errorName(err);
  if (signal.aborted || name === "AbortError") {
    return failure({ kind: "timeout", message: "请求已取消" }, started);
  }
  if (name === "TimeoutError") {
    return failure({ kind: "timeout", message: `请求超时（>${timeoutMs}ms）` }, started);
  }
  return failure({ kind: "network", message: "请求失败（网络或服务异常）" }, started);
}

async function parseSearchResponse(res: Response, limit: number, started: number): Promise<SearchResult> {
  if (!res.ok) {
    if (res.body) await res.body.cancel().catch(() => undefined);
    return failure({ kind: "api", status: res.status, message: `上游 HTTP ${res.status}` }, started);
  }
  const data: unknown = await res.json();
  const rows = isRecord(data) ? (data.results ?? data) : data;
  const { results, items } = mapRows(rows, limit);
  return { ok: true, results, latencyMs: Date.now() - started, display: { items } };
}

/** 调上游；失败收敛成结构化结果，不回显异常文本、URL 或凭据。 */
async function callUpstream(
  query: string, hot: boolean, limit: number, signal: AbortSignal, ctx: ExampleContext,
): Promise<SearchResult> {
  const started = Date.now();
  const conf = config(ctx);
  const timeoutMs = numberOr(conf.timeout_ms, DEFAULT_TIMEOUT_MS);
  const http = ctx.http;
  if (!http) {
    return failure(
      {
        kind: "api",
        message: "缺少 http 服务：请在 asg-extension.json 声明 services: [\"http\"]，并确保实际 search 调用注入 ctx.http",
      },
      started,
    );
  }
  if (signal.aborted) return failure({ kind: "timeout", message: "请求已取消" }, started);
  const url = upstreamUrl(query, hot, limit, conf);
  if (!url) return failure({ kind: "invalid", message: "base_url 配置不合法" }, started);
  try {
    const res = await http.request(url.href, { timeoutMs, signal });
    return await parseSearchResponse(res, limit, started);
  } catch (err) {
    return failedSearch(signal, err, timeoutMs, started);
  }
}

export const exampleProvider = {
  id: "gateway.search:example",
  group: "gateway.search" as const,
  name: "example",
  kind: "gateway" as const,
  displayName: "Example",
  authHint: "检查 extensions.example.config.base_url 与网络连通性。",

  /** 元数据钩子不注入服务或 signal。 */
  capabilities(ctx: ExampleContext) {
    const conf = config(ctx);
    const recall = { mode: "count" as const, defaultLimit: DEFAULT_RECALL_LIMIT, maxLimit: MAX_RECALL_LIMIT };
    return [
      {
        category: textOr(conf.category, DEFAULT_CATEGORY),
        own: true,
        requiresQuery: true,
        description: "示例关键词搜索",
        aliases: ["关键词搜索", "example search"],
        examples: ["数据库事务"],
        recall,
      },
      {
        category: textOr(conf.hot_category, DEFAULT_HOT_CATEGORY),
        own: true,
        requiresQuery: false,
        description: "获取当前热榜",
        aliases: ["热榜"],
        examples: ["今日热榜"],
        recall,
      },
    ];
  },

  enabledPathV2: ["extensions", "example", "config", "enabled"],
  available: (): boolean => true,
  enabled: (ctx: ExampleContext): boolean => config(ctx).enabled !== false,

  runtime: {
    kind: "search" as const,
    search(query: string, options: SearchOptions, ctx: ExampleContext) {
      const hotCategory = textOr(config(ctx).hot_category, DEFAULT_HOT_CATEGORY).toLowerCase();
      const hot = options.categories.some((item) => item.trim().toLowerCase() === hotCategory);
      const limit = options.recallLimit ?? DEFAULT_RECALL_LIMIT;
      return callUpstream(query, hot, limit, options.signal, ctx);
    },
  },
};
