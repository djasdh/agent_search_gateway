/**
 * 网关原生引擎的 provider 协议：CLI（元数据）与运行期（调用）共用同一份定义。
 *
 * 新增一个网关原生引擎 = 新建 `providers/<name>.ts` + 在 `registry.ts` 加一行，
 * CLI 的 `asg engines` 与运行期搜索分发都会自动看到它。
 */

import type { PluginBackends } from "../extensions/paths.js";
import type { Logger } from "../logger.js";
import type { ImageInput, SourceCall } from "../search/sources.js";
import type { SearxngResult } from "../search/searxng.js";
import type { EngineGroup, EngineKind } from "./types.js";

export interface EngineProviderContext {
  /** 与 gateway.yaml 同形的配置切片。CLI 传原始 configPlain；运行期只传内置引擎需要的切片。 */
  config: Record<string, unknown>;
  /** 与 secrets.yaml 同形的密钥切片。 */
  secrets: Record<string, unknown>;
  /** 第三方 search 插件的私有配置（extensions.<manifest id>.config，已补默认值）。 */
  pluginConfig?: Readonly<Record<string, unknown>>;
  /** 第三方 search 插件密钥（extensions.<id>.<name>，已解析，空值不注入）。 */
  pluginSecrets?: Record<string, string>;
  /** 第三方 search 插件自己安装的后端；V2 manifest 声明 backends 时注入。 */
  pluginBackends?: PluginBackends;
  logger?: Logger;
}

export interface GatewaySearchPlan {
  /** true = 热搜/热榜类查询，不需要关键词。 */
  hot: boolean;
}

/** 搜索源的召回量声明（P1 公共契约）。 */
export type RecallCapability =
  | {
      /** count = 按数量召回，网关可解析出显式召回数量。 */
      mode: "count";
      /** 源默认召回数量；缺省时使用网关独立默认值。 */
      defaultLimit?: number;
      /** 源可接受的最大召回数量。 */
      maxLimit?: number;
      /** false = 不使用调用方显式值覆盖源默认值；缺省按 true（可调）处理。 */
      adjustable?: boolean;
    }
  | {
      /** page = 仅透传显式目标，不补默认值、不触发翻页；source = 由源自行决定，不传召回数。 */
      mode: "page" | "source";
    };

/** 搜索源的能力声明（M-03）：类别、输入要求与可处理的请求选项。 */
export interface SourceCapability {
  /** 类别名（不带 `category:` 前缀；大小写不敏感）。 */
  category: string;
  /** true = 源自有类别；false/缺省 = 认领原生类别（非原生类别会自动按自有处理）。 */
  own?: boolean;
  /** 是否必须提供关键词；热榜等自有类别可为 false。 */
  requiresQuery?: boolean;
  /** 可处理的请求选项（例如 ["language", "safeSearch", "limit"]）。 */
  options?: readonly string[];
  /** 源能在一次调用里同时满足多个互斥模式时为 true；缺省 false。 */
  multiCategory?: boolean;
  /** 召回量声明；缺省按 count、可调处理。 */
  recall?: RecallCapability;
}

/** 普通搜索与通用上游共用的请求选项（P1 公共契约）。 */
export interface SourceSearchOptions {
  /** 调用方显式请求的召回数量；与最终展示条数 `limit` 独立。 */
  recallLimit?: number;
  /** 本次命中的规范类别（原生检索等需要按类别转换原生参数）。 */
  category?: string;
  categories?: readonly string[];
  language?: string;
  safeSearch?: string;
  /** 源内最低分（由 provider 按自身能力处理）。 */
  minScore?: number;
  /** 请求预算/取消信号；源应在支持的情况下传给上游 fetch。 */
  signal?: AbortSignal;
}

export interface GatewaySearchOptions extends SourceSearchOptions {
  hot: boolean;
  /** 独立的结果条数约束；不是召回量（召回量见 recallLimit）。 */
  limit: number;
  /** 本次源级超时上限（ms，含队列后的剩余预算）。 */
  timeoutMs?: number;
}

export interface GatewaySearchError {
  kind: "timeout" | "network" | "api" | "auth" | "invalid";
  message: string;
  /** 可选诊断字段（E-01）：源标识、HTTP 状态、上游错误码、可重试、等待时间、额度耗尽。 */
  source?: string;
  status?: number;
  upstreamCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  quotaExhausted?: boolean;
}

/** 计费信息（P-06）：区分实际调用、供应商确认计费量与估算成本；未知时不要伪造 0。 */
export interface GatewayBillingInfo {
  calls?: number;
  billedCalls?: number;
  estimatedCostUsd?: number;
  currency?: string;
  /** 供应商是否返回了计费信息；缺省按 false（未知）处理。 */
  billingKnown?: boolean;
}

export type GatewaySearchResult =
  | { ok: true; results: SearxngResult[]; latencyMs: number; billing?: GatewayBillingInfo }
  | { ok: false; error: GatewaySearchError; latencyMs: number; billing?: GatewayBillingInfo };

export interface ReverseImageRuntime {
  kind: "reverse_image";
  search(
    input: ImageInput,
    ctx: EngineProviderContext,
    options?: SourceSearchOptions,
  ): Promise<SourceCall>;
}

export interface GatewayUpstreamOptions extends SourceSearchOptions {
  /** 独立的结果条数约束；不是召回量（召回量见 recallLimit）。 */
  limit: number;
  timeoutMs?: number;
}

/**
 * 通用上游：与 searxng 并发的「通用搜索」源。
 *
 * `minScore` 由 provider 在源内处理：raw 按官方分过滤，harness 无原始分时忽略；
 * 服务层不对上游结果做全局 minScore 过滤。
 */
export interface GatewayUpstreamRuntime {
  kind: "upstream";
  search(
    query: string,
    options: GatewayUpstreamOptions,
    ctx: EngineProviderContext,
  ): Promise<GatewaySearchResult>;
}

export interface GatewaySearchRuntime {
  kind: "search";
  /** 类别命中时返回计划；不命中返回 undefined。 */
  plan(categories: string | undefined, ctx: EngineProviderContext): GatewaySearchPlan | undefined;
  search(
    query: string,
    options: GatewaySearchOptions,
    ctx: EngineProviderContext,
  ): Promise<GatewaySearchResult>;
}

export type EngineRuntime = ReverseImageRuntime | GatewaySearchRuntime | GatewayUpstreamRuntime;

export interface EngineProvider {
  /** `${group}:${name}` */
  id: string;
  /** 第三方 search 插件对应的 manifest id（安装目录名）；内置 provider 不设置。 */
  pluginId?: string;
  group: EngineGroup;
  name: string;
  kind: EngineKind;
  displayName: string;
  routing(ctx: EngineProviderContext): string[];
  /** 能力声明（M-03）；缺省由 routing() + runtime.plan() 兼容推导。 */
  capabilities?(ctx: EngineProviderContext): readonly SourceCapability[];
  /** 共享计费/额度账户标识（例如知乎站内与全网共用 `zhihu`）。 */
  account?: string;
  /** 旧 SearXNG 引擎名别名（迁移与防重复计费使用）。 */
  aliases?: readonly string[];
  /** 源默认超时（ms）；服务层再与全局预算取最小值。 */
  timeoutMs?: (ctx: EngineProviderContext) => number | undefined;
  requires?: string[];
  /**
   * 0.4.0+ 优先使用的依赖声明；0.3.x 仍读 `requires`。
   * 与 `requires` 并存是官方 weibo 0.2.2 的过渡形态。
   */
  requiresV2?: readonly string[];
  /** 前置条件是否满足（密钥 / 上游能力开关）；不包含引擎自身的 enabled。 */
  available(ctx: EngineProviderContext): boolean;
  /** 引擎自身的启用状态；缺省视为 true（如以图搜图源由 sources 数组决定）。 */
  enabled?(ctx: EngineProviderContext): boolean;
  /** gateway.search / gateway.upstream 源的启用布尔值在 gateway.yaml 中的路径；由 GatewayStore 写回。 */
  enabledPath?: readonly string[];
  /**
   * 0.4.0+ 优先使用的启用路径；0.3.x 仍读 `enabledPath`。
   * 与 `enabledPath` 并存是官方 weibo 0.2.2 的过渡形态。
   */
  enabledPathV2?: readonly string[];
  runtime?: EngineRuntime;
  /** auth 错误时追加的提示，如微博需要登录。 */
  authHint?: string;
}
