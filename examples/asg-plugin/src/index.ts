/**
 * 示例抓取插件（V2 FetchProvider）。
 *
 * 约定：不 import 网关内部模块，只导出运行期约定的命名导出 `fetch`。
 * 私有配置由 `asg-extension.json` 的 `config_schema` 声明；运行期从
 * `ctx.pluginConfig` 读取（宿主已补默认值并冻结），密钥从 `ctx.pluginSecrets` 读取。
 * 实际 HTTP 请求只通过 manifest 声明的 `"http"` 服务（`ctx.http.request`）发起：
 * 元数据钩子与 `match` 不注入服务，凭据只进入请求头，不写入失败结果。
 */

export interface ExampleHttpOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExampleHttp {
  request(url: string, options?: ExampleHttpOptions): Promise<Response>;
}

export interface ExampleFetchContext {
  /** `gateway.yaml → extensions.example-fetch.config`，已按 config_schema 补默认值。 */
  pluginConfig?: Readonly<Record<string, unknown>>;
  /** `secrets.yaml → extensions.example-fetch.<name>`，已解析 env:。 */
  pluginSecrets?: Record<string, string>;
  /** 仅实际 fetch 调用注入；缺少时返回稳定错误，不回退其它请求方式。 */
  http?: ExampleHttp;
  /** 仅实际 fetch 调用注入的只读取消信号（含宿主总期限）。 */
  readonly signal?: AbortSignal;
}

export interface ExampleFetchResult {
  ok: boolean;
  status?: number;
  contentType?: string;
  html?: string;
  finalUrl?: string;
  errorCode?: string;
  errorMessage?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_USER_AGENT = "asg-example-fetch/0.1";

interface ExampleConfig {
  enabled: boolean;
  timeoutMs: number;
  userAgent: string;
}

/** 配置读取集中在这里；字段缺失时回落到示例默认值。 */
function exampleConfig(ctx?: ExampleFetchContext): ExampleConfig {
  const conf = ctx?.pluginConfig ?? {};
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
  const headers: Record<string, string> = { "user-agent": userAgent };
  if (cookie) headers.cookie = cookie;
  return headers;
}

/** 去掉 URL 中的用户名与密码，避免凭据出现在结果里。 */
function sanitizeUrl(value: string | URL): string {
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return "";
  }
}

function resolvedUrl(res: Response, url: URL): string {
  return sanitizeUrl(res.url) || sanitizeUrl(url);
}

function failureResult(
  url: URL,
  code: string,
  message: string,
  status?: number,
  finalUrl?: string,
): ExampleFetchResult {
  return {
    ok: false,
    status,
    finalUrl: finalUrl ?? sanitizeUrl(url),
    errorCode: code,
    errorMessage: message,
  };
}

function errorName(err: unknown): string | undefined {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" ? name : undefined;
}

function failedResult(
  url: URL,
  hostSignal: AbortSignal | undefined,
  err: unknown,
  timeoutMs: number,
): ExampleFetchResult {
  const name = errorName(err);
  if (hostSignal?.aborted || name === "AbortError") {
    return failureResult(url, "EXAMPLE_ABORTED", "请求已取消");
  }
  if (name === "TimeoutError") {
    return failureResult(url, "EXAMPLE_TIMEOUT", `请求超时（>${timeoutMs}ms）`);
  }
  return failureResult(url, "EXAMPLE_NETWORK", "请求失败（网络或服务异常）");
}

async function httpFailure(url: URL, res: Response): Promise<ExampleFetchResult> {
  if (res.body) await res.body.cancel().catch(() => undefined);
  return failureResult(
    url,
    "EXAMPLE_HTTP",
    `example.com 返回 HTTP ${res.status}`,
    res.status,
    resolvedUrl(res, url),
  );
}

function successResult(url: URL, res: Response, html: string): ExampleFetchResult {
  return {
    ok: true,
    status: res.status,
    contentType: res.headers.get("content-type") ?? "text/html",
    finalUrl: resolvedUrl(res, url),
    html,
  };
}

async function requestExample(
  url: URL,
  http: ExampleHttp,
  ctx: ExampleFetchContext,
  config: ExampleConfig,
): Promise<ExampleFetchResult> {
  try {
    const res = await http.request(url.href, {
      headers: requestHeaders(config.userAgent, ctx.pluginSecrets?.cookie),
      timeoutMs: config.timeoutMs,
      signal: ctx.signal,
    });
    if (!res.ok) return await httpFailure(url, res);
    return successResult(url, res, await res.text());
  } catch (err) {
    return failedResult(url, ctx.signal, err, config.timeoutMs);
  }
}

export const fetch = {
  // provider 身份由 manifest.id 提供（旧 name 日志字段已移除）；能力名仍在 capabilities[].name。
  id: "example-fetch",
  platform: "example",
  displayName: "Example Fetch Extension",
  description: "示例抓取扩展：接管 example.com 页面抓取",
  aliases: ["示例抓取"],
  // 可选能力目录说明（供 search_capabilities 发现）；省略时为 []。
  capabilities: [
    {
      name: "html",
      description: "抓取 example.com 页面并返回 HTML",
      aliases: ["示例页面", "example page"],
      examples: ["https://example.com/a"],
    },
  ],

  /**
   * 可选运行时通道元数据；id 集合必须与 manifest 的 fetch_channels 一致。
   * 通道 capabilities 仍为字符串数组（与入口 capabilities 的对象数组不同）。
   * 不导出时 manifest 的 fetch_channels 只用于展示与 platform 派生。
   */
  channels: [
    {
      id: "example:http",
      platform: "example",
      channel: "http",
      displayName: "Example HTTP",
      kind: "http",
      capabilities: ["html"],
    },
  ],

  /** 只做纯 URL 判断，不读配置；正常不应抛错（抛错会中止本次请求）。 */
  match(url: URL): boolean {
    return url.hostname === "example.com" || url.hostname.endsWith(".example.com");
  },

  /** 总开关；false 时宿主跳过本 provider 并回退后续/通用抓取（抛错会中止本次请求）。 */
  enabled(ctx?: ExampleFetchContext): boolean {
    return exampleConfig(ctx).enabled;
  },

  /** 维护面可用性：本示例没有额外依赖。 */
  available(): boolean {
    return true;
  },

  async fetch(url: URL, ctx?: ExampleFetchContext): Promise<ExampleFetchResult> {
    const config = exampleConfig(ctx);
    if (!config.enabled) {
      return failureResult(
        url,
        "EXAMPLE_DISABLED",
        "example 插件未启用（extensions.example-fetch.config.enabled=false）",
      );
    }
    if (!ctx?.http) {
      return failureResult(
        url,
        "EXAMPLE_HTTP_UNAVAILABLE",
        "example 插件缺少 http 服务：请在 asg-extension.json 声明 services: [\"http\"]，并确保实际 fetch 调用注入 ctx.http",
      );
    }
    if (ctx.signal?.aborted) {
      return failureResult(url, "EXAMPLE_ABORTED", "请求已取消");
    }

    // 密钥示例：`asg extensions secret example-fetch --name cookie --stdin`。
    return requestExample(url, ctx.http, ctx, config);
  },
};
