/**
 * 网关原生「以图搜图」源：schema 与 `asg engines` 共用的唯一清单。
 *
 * 第一版固定为 tracemoe / saucenao / baidu；新增源必须同时修改本文件、
 * 对应的 provider 实现与 `search.reverse_image` 配置段。
 */

export const GATEWAY_SOURCES = ["tracemoe", "saucenao", "baidu"] as const;

export type BuiltinGatewaySource = (typeof GATEWAY_SOURCES)[number];

/**
 * 反向图搜源名：内置源，或已加载的 `gateway.reverse_image` 插件 provider 名。
 * 插件名由 `providersForGroup("gateway.reverse_image")` / CLI 扩展加载发现，不在此硬编码。
 */
export type GatewaySource = BuiltinGatewaySource | (string & {});

export interface GatewaySourceSpec {
  name: BuiltinGatewaySource;
  /**
   * 启用该源所需的 secrets.yaml 路径（点号写法，`secrets.` 前缀保持与 CLI 一致）。
   * 缺失时 `asg engines enable` 直接拒绝（MISSING_SECRET）。
   */
  requires: readonly string[];
}

export const GATEWAY_SOURCE_SPECS: readonly GatewaySourceSpec[] = [
  { name: "tracemoe", requires: [] },
  {
    name: "saucenao",
    requires: ["secrets.search.reverse_image.saucenao.api_key"],
  },
  { name: "baidu", requires: [] },
];

/** 按名字取源定义；未知名字返回 undefined。 */
export function gatewaySourceSpec(name: string): GatewaySourceSpec | undefined {
  return GATEWAY_SOURCE_SPECS.find((spec) => spec.name === name);
}

/** 内置反向图搜源（默认清单/依赖声明使用；插件源需显式配置）。 */
export function isGatewaySource(name: string): name is BuiltinGatewaySource {
  return (GATEWAY_SOURCES as readonly string[]).includes(name);
}
