/** 最小可复制的 fetch 插件模板（V2）；manifest 需声明 `services: ["http"]`。 */
interface ExampleHttp {
  request(url: string, options?: { headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }): Promise<Response>;
}
interface ExampleContext {
  pluginConfig?: Readonly<Record<string, unknown>>;
  pluginSecrets?: Record<string, string>;
  http?: ExampleHttp;
  readonly signal?: AbortSignal;
}
interface ExampleResult {
  ok: boolean; status?: number; contentType?: string; html?: string;
  finalUrl?: string; errorCode?: string; errorMessage?: string;
}
interface ExampleConfig { enabled: boolean; timeoutMs: number; userAgent: string; }

const ARTICLE_PATH = /^\/article\/(\d+)(?:\/|$)/;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function exampleConfig(ctx: ExampleContext): ExampleConfig {
  const conf = ctx.pluginConfig ?? {};
  return {
    enabled: conf.enabled !== false,
    timeoutMs:
      typeof conf.timeout_ms === "number" && Number.isFinite(conf.timeout_ms)
        ? conf.timeout_ms
        : DEFAULT_TIMEOUT_MS,
    userAgent:
      typeof conf.user_agent === "string" && conf.user_agent.trim().length > 0
        ? conf.user_agent
        : DEFAULT_USER_AGENT,
  };
}

function requestHeaders(userAgent: string, cookie: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": userAgent,
    accept: "text/html,application/xhtml+xml",
  };
  if (cookie) headers.cookie = cookie;
  return headers;
}

/** 去掉 URL 凭据，避免错误或失败结果回显。 */
function safeUrl(value: string | URL): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return "";
  }
}

function resolvedUrl(res: Response, url: URL): string {
  return safeUrl(res.url) || safeUrl(url);
}

function failResult(
  url: URL, code: string, message: string, status?: number, finalUrl?: string,
): ExampleResult {
  return { ok: false, status, finalUrl: finalUrl ?? safeUrl(url), errorCode: code, errorMessage: message };
}

function errorName(err: unknown): string | undefined {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" ? name : undefined;
}

function failedResult(
  url: URL, signal: AbortSignal | undefined, err: unknown, timeoutMs: number,
): ExampleResult {
  if (signal?.aborted) return failResult(url, "EXAMPLE_ABORTED", "请求已取消");
  const name = errorName(err);
  if (name === "TimeoutError" || name === "AbortError") {
    return failResult(url, "EXAMPLE_TIMEOUT", `请求超时（>${timeoutMs}ms）`);
  }
  return failResult(url, "EXAMPLE_NETWORK", "请求失败（网络或服务异常）");
}

async function httpFailure(url: URL, res: Response): Promise<ExampleResult> {
  if (res.body) await res.body.cancel().catch(() => undefined);
  return failResult(url, "EXAMPLE_HTTP", `example.com 返回 HTTP ${res.status}`, res.status, resolvedUrl(res, url));
}

async function requestArticle(
  url: URL, http: ExampleHttp, ctx: ExampleContext, config: ExampleConfig,
): Promise<ExampleResult> {
  try {
    const res = await http.request(url.href, {
      headers: requestHeaders(config.userAgent, ctx.pluginSecrets?.cookie),
      timeoutMs: config.timeoutMs,
      signal: ctx.signal,
    });
    if (!res.ok) return await httpFailure(url, res);
    return {
      ok: true,
      status: res.status,
      contentType: res.headers.get("content-type") ?? "text/html",
      finalUrl: resolvedUrl(res, url),
      html: await res.text(),
    };
  } catch (err) {
    return failedResult(url, ctx.signal, err, config.timeoutMs);
  }
}

async function fetchArticle(url: URL, ctx: ExampleContext): Promise<ExampleResult> {
  const config = exampleConfig(ctx);
  if (!config.enabled) {
    return failResult(url, "EXAMPLE_DISABLED", "example 插件未启用（extensions.example.config.enabled=false）");
  }
  const http = ctx.http;
  if (!http) {
    return failResult(
      url,
      "EXAMPLE_HTTP_UNAVAILABLE",
      "example 插件缺少 http 服务：请在 asg-extension.json 声明 services: [\"http\"]，并确保实际 fetch 调用注入 ctx.http",
    );
  }
  if (ctx.signal?.aborted) return failResult(url, "EXAMPLE_ABORTED", "请求已取消");
  return requestArticle(url, http, ctx, config);
}

export const examplePlugin = {
  id: "example",
  platform: "example",
  name: "example",
  displayName: "Example",
  aliases: ["示例"],
  // 可选能力目录说明（供 search_capabilities 发现）；可省略，description / aliases / examples 可选。
  capabilities: [
    {
      name: "article",
      description: "抓取 example.com 文章正文",
      aliases: ["示例文章", "article page"],
      examples: ["https://example.com/article/123"],
    },
  ],

  /** 纯 URL 判断：不读配置、不发请求、不抛错。 */
  match(url: URL): boolean {
    const host = url.hostname.toLowerCase();
    const onHost = host === "example.com" || host.endsWith(".example.com");
    return onHost && ARTICLE_PATH.test(url.pathname);
  },

  /** 元数据钩子不注入服务或 signal。 */
  enabled: (ctx: ExampleContext): boolean => exampleConfig(ctx).enabled,
  available: (): boolean => true,
  fetch: fetchArticle,
};
