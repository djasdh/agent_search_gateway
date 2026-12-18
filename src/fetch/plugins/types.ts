/**
 * 取件 provider 契约（ADR-0007 / ADR-0009）。
 *
 * Provider 负责站点参数和会话，可使用自有客户端或声明公共网络服务。
 * 使用宿主网络服务时，协议、重定向、私网、期限与响应体上限由宿主检查。
 * 产物为 HTML 或 bytes + contentType，由 service 层决定落盘还是转文本。
 *
 * 契约要点：
 * - `match(url)` 只看 URL，不读配置、不抛错（注册表仍会兜底 catch）；
 * - `enabled(ctx)` 是统一的开关，禁用后注册表直接跳过，回退通用抓取；
 * - `available(ctx)` 只用于维护面（健康检查 / 列表），**不参与** `find`；
 * - 实际 `fetch` 调用获得只读请求级 `ctx.signal`，元数据钩子不注入信号或基础设施服务。
 */
import type { PluginContext, PluginPrivateContext } from "../../extensions/services.js";
import type { FetchChannel } from "../channels/types.js";

/**
 * 取件插件 fetch 调用上下文（V2）。
 *
 * 只向插件暴露其自身的私有配置、密钥、后端与公共插件服务，以及本次请求的
 * 只读取消信号；宿主完整 settings / secrets / getSecret / logger 不进入该上下文。
 * 配置注入与请求级字段由扩展加载器的包装层完成。
 */
export interface FetchProviderContext extends PluginContext {
  /** 本次 fetch 调用的只读请求级取消信号；仅实际 fetch 调用注入，元数据钩子不提供。 */
  readonly signal?: AbortSignal;
}

export interface FetchProviderResult {
  ok: boolean;
  status?: number;
  contentType?: string;
  finalUrl?: string;
  /** 二进制/文本产物；与 html 二选一。 */
  bytes?: Buffer;
  /** Provider 自行产出的 HTML（会被 html2md 渲染）。 */
  html?: string;
  errorMessage?: string;
  /** Provider 自定义错误码（如 NOT_SUBSCRIBED），透传到错误文本前缀。 */
  errorCode?: string;
}

/** Provider 的能力声明（用于维护面 / 后续通道层；不影响 find）。 */
export type FetchProviderRequirement =
  | { type: "config"; path: string; optional?: boolean }
  | { type: "secret"; path: string; optional?: boolean }
  | { type: "backend"; anyOf: readonly string[]; optional?: boolean }
  | { type: "command"; path: string; default?: string; optional?: boolean };

/** 抓取能力声明（仅用于本地能力发现与维护面，不影响 URL 路由）。 */
export interface FetchCapability {
  name: string;
  description?: string;
  aliases?: readonly string[];
  examples?: readonly string[];
}

export interface FetchProvider {
  /** 扩展 ID；由 manifest.id 覆盖。 */
  id: string;
  /** 平台 ID；从 fetch_channels 前缀派生，缺省回落到 manifest.id。 */
  platform: string;
  /** Provider 名，兼容旧日志/结果标注。 */
  name: string;
  displayName: string;
  description?: string;
  aliases?: readonly string[];
  capabilities: readonly FetchCapability[];
  requires?: readonly FetchProviderRequirement[];
  /** 该平台可用的通道（静态元数据；运行时执行仍由 provider 内部实现）。 */
  channels?: readonly FetchChannel[];

  /** 是否接管该 URL：纯 URL 判断，不读配置、不抛错。 */
  match(url: URL): boolean;
  /** 统一开关；返回 false 时注册表跳过该 provider，回退通用抓取。只拿私有上下文。 */
  enabled?(ctx: PluginPrivateContext): boolean;
  /** 维护面可用性（健康检查 / 列表），不参与 find。只拿私有上下文。 */
  available?(ctx: PluginPrivateContext): boolean;
  fetch(url: URL, ctx: FetchProviderContext): Promise<FetchProviderResult>;
}

/** 文本成功结果。 */
export function textResult(body: string, contentType: string, finalUrl?: string): FetchProviderResult {
  return {
    ok: true,
    status: 200,
    contentType,
    finalUrl,
    bytes: Buffer.from(body, "utf8"),
  };
}

/** HTML 成功结果（由 service 层做 html2md）。 */
export function htmlResult(html: string, finalUrl?: string): FetchProviderResult {
  return { ok: true, status: 200, contentType: "text/html", finalUrl, html };
}

/** 二进制成功结果。 */
export function bytesResult(bytes: Buffer, contentType: string, finalUrl?: string): FetchProviderResult {
  return { ok: true, status: 200, contentType, finalUrl, bytes };
}

/**
 * 失败结果。
 *
 * 有 `hint` 时按现有微博风格追加 `\n处理：<hint>`，agent 可直接照做。
 */
export function errorResult(
  code: string | undefined,
  message: string,
  extra?: { status?: number; finalUrl?: string; hint?: string },
): FetchProviderResult {
  const hint = extra?.hint ? `\n处理：${extra.hint}` : "";
  return {
    ok: false,
    status: extra?.status,
    finalUrl: extra?.finalUrl,
    errorCode: code,
    errorMessage: message + hint,
  };
}
