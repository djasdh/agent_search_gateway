/**
 * 网关原生引擎的 provider 协议：CLI（元数据）与运行期（调用）共用同一份定义。
 *
 * 新增一个网关原生引擎 = 新建 `providers/<name>.ts` + 在 `registry.ts` 加一行，
 * CLI 的 `asg engines` 与运行期搜索分发都会自动看到它。
 */

import type { Readable } from "node:stream";
import type { PluginBackends } from "../extensions/paths.js";
import type { Logger } from "../logger.js";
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
  /** 本次请求授权的文件，按引用读取，不暴露宿主路径。 */
  files?: {
    get(ref: string): { ref: string; name: string; contentType: string; size: number } | undefined;
    openReadStream(ref: string): Readable | undefined;
  };
  logger?: Logger;
}

/** 搜索源的召回量声明。 */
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

/** 搜索源显式声明的类别、输入要求与召回能力。 */
export interface SourceCapability {
  /** 类别名（不带 `category:` 前缀；大小写不敏感）。 */
  category: string;
  /** true = 源自有类别；false/缺省 = 认领原生类别（非原生类别会自动按自有处理）。 */
  own?: boolean;
  /** 是否必须提供关键词；热榜等自有类别可为 false。 */
  requiresQuery?: boolean;
  /** 源能在一次调用里同时满足多个互斥模式时为 true；缺省 false。 */
  multiCategory?: boolean;
  description?: string;
  examples?: readonly string[];
  /** 召回量声明；缺省按 count、可调处理。 */
  recall?: RecallCapability;
}

/** 各类搜索源共用的请求选项，不含最终返回条数。 */
export interface SourceSearchOptions {
  /** 按当前源能力解析的召回目标；自主召回时省略。 */
  recallLimit?: number;
  categories: readonly string[];
  signal: AbortSignal;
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

/** 原始检索文本中的行号，从零开始，首尾都包含。 */
export type LineRange = readonly [number, number];

/** 已定位的单元与待切分的原文只能提供一种。 */
export type SearchCandidate = {
  ref: string;
  text: string;
  key?: string;
  version?: string;
  score?: number;
} & (
  | { ranges?: readonly LineRange[]; range?: never }
  | { range: LineRange; ranges?: never }
);

/** 仅用于本次展示，不作为身份、排序输入或来源证明。 */
export interface SearchDisplayItem {
  title?: string;
  content?: string;
  engines?: string[];
  publishedDate?: string;
  imgSrc?: string;
  thumbnailSrc?: string;
  resolution?: string;
  imgFormat?: string;
  imgSource?: string;
}

export interface SearchDisplay {
  /** 原始 results 下标，与 ref 无关：同一引用可以有多个版本或分段。 */
  items?: (SearchDisplayItem | null)[];
  answers?: (string | { answer: string; url?: string })[];
  corrections?: string[];
  suggestions?: string[];
  infoboxes?: { infobox?: string; content?: string; urls?: { title?: string; url?: string }[] }[];
}

export type GatewaySearchResult =
  | { ok: true; results: SearchCandidate[]; latencyMs: number; billing?: GatewayBillingInfo; display?: SearchDisplay }
  | { ok: false; error: GatewaySearchError; latencyMs: number; billing?: GatewayBillingInfo };

export type SearchPage = Extract<GatewaySearchResult, { ok: true }>;

export interface EngineRuntime {
  kind: "search" | "upstream" | "reverse_image";
  search(
    query: string,
    options: SourceSearchOptions,
    ctx: EngineProviderContext,
  ): Promise<GatewaySearchResult>;
}

export interface EngineProvider {
  /** `${group}:${name}` */
  id: string;
  /** 第三方 search 插件对应的 manifest id（安装目录名）；内置 provider 不设置。 */
  pluginId?: string;
  group: EngineGroup;
  name: string;
  kind: EngineKind;
  displayName: string;
  capabilities(ctx: EngineProviderContext): readonly SourceCapability[];
  /** 共享计费/额度账户标识（例如知乎站内与全网共用 `zhihu`）。 */
  account?: string;
  /** 同一源的可选别名。 */
  aliases?: readonly string[];
  /** 源默认超时（ms）；服务层再与全局预算取最小值。 */
  timeoutMs?: (ctx: EngineProviderContext) => number | undefined;
  requires?: readonly string[];
  /** 前置条件是否满足（密钥 / 上游能力开关）；不包含引擎自身的 enabled。 */
  available(ctx: EngineProviderContext): boolean;
  /** 引擎自身的启用状态；缺省视为 true（如以图搜图源由 sources 数组决定）。 */
  enabled?(ctx: EngineProviderContext): boolean;
  /** gateway.search / gateway.upstream 源的启用布尔值在 gateway.yaml 中的路径；由 GatewayStore 写回。 */
  enabledPath?: readonly string[];
  runtime?: EngineRuntime;
  /** auth 错误时追加的提示，如微博需要登录。 */
  authHint?: string;
}
