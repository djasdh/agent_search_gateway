/** 静态适配器仓库消费层的公开数据类型。 */

import type { CapabilitySearchResult } from "../../capabilities/catalog.js";

/** 仓库来源：GitHub、HTTPS 静态站点或本地目录。 */
export type Origin =
  | { type: "github"; repo: string }
  | { type: "https"; url: string }
  | { type: "local"; path: string };

/** 消费端仓库定义；enabled 缺省为 true。 */
export type Repository = {
  name: string;
  origin: Origin;
  enabled: boolean;
  ref?: string;
};

type CatalogResult = CapabilitySearchResult["results"][number];
export type CatalogSearchCapability = Extract<CatalogResult, { tool: "search" }>["capability"];
export type CatalogFetchCapability = Extract<CatalogResult, { tool: "fetch" }>["capability"];
export type CatalogObjectCapability = Extract<CatalogResult, { tool: "object" }>["capability"];

/** 与本地能力目录结果 discriminated union 兼容的仓库能力记录。 */
export type CatalogCapability =
  | { tool: "search"; sourceId: string; capability: CatalogSearchCapability }
  | { tool: "fetch"; sourceId: string; capability: CatalogFetchCapability }
  | { tool: "object"; sourceId: string; capability: CatalogObjectCapability };

export type CatalogStatus = "passed" | "partial" | "failed" | "untested";

/** 仓库 `catalog/index.json` 条目；全部字段按 V1 协议强类型声明。 */
export interface CatalogEntry {
  adapterId: string;
  platforms: string[];
  domain?: string;
  repo?: string;
  url?: string;
  objects: string[];
  status: CatalogStatus;
  version: string;
  name: string;
  description?: string;
  aliases?: string[];
  gatewayMin: string;
  packageSha256: string;
  requires: {
    commands: string[];
    credentials: string[];
  };
  capabilities: CatalogCapability[];
}

/** 一次仓库读取得到的索引快照；GitHub 来源带锁定提交 revision。 */
export type RepositorySnapshot = {
  repository: Repository;
  entries: CatalogEntry[];
  revision?: string;
  /** 显式刷新失败、回退上一份有效缓存时为 true。 */
  fallback?: true;
};
