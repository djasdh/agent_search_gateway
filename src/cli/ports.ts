/** 只读端口/URL：给 status 与探针用，失败时只回退网关/FlareSolverr 默认值。 */

import fs from "node:fs";
import YAML from "yaml";
import { rootPaths } from "./root.js";

export interface SearxngEndpoint {
  /** `search.sources.<id>` 的实例 ID。 */
  id: string;
  url: string;
  /** 本地托管实例固定使用 ID `searxng`；其余配置视为远端/外部实例。 */
  local: boolean;
}

export interface Endpoints {
  gatewayPort: number;
  /** 第一个显式配置的 SearXNG 实例；未配置时不提供默认地址，也不隐式探测。 */
  searxngUrl?: string;
  /** 显式配置的全部 SearXNG 实例（含本地 id `searxng` 与远端实例）。 */
  searxng: SearxngEndpoint[];
  flaresolverrUrl: string;
  warnings: string[];
}

const DEFAULTS = {
  gatewayPort: 3000,
  flaresolverrUrl: "http://127.0.0.1:8192",
};

function parseConfigDoc(file: string, warnings: string[]): Record<string, unknown> | null {
  try {
    const raw: unknown = YAML.parse(fs.readFileSync(file, "utf8"));
    return (raw ?? {}) as Record<string, unknown>;
  } catch (error) {
    warnings.push(`读取 gateway.yaml 失败，使用默认值：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readPort(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  return DEFAULTS.gatewayPort;
}

function readUrl(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim()) return value.replace(/\/+$/, "");
  return fallback;
}

function readSearxngEndpoints(doc: Record<string, unknown>): SearxngEndpoint[] {
  const search = asRecord(doc.search);
  const sources = asRecord(search.sources);
  const endpoints: SearxngEndpoint[] = [];
  for (const [id, raw] of Object.entries(sources)) {
    const source = asRecord(raw);
    if (source.type !== "searxng") continue;
    if (typeof source.url !== "string" || !source.url.trim()) continue;
    endpoints.push({
      id,
      url: source.url.replace(/\/+$/, ""),
      local: id === "searxng",
    });
  }
  return endpoints;
}

export function readEndpoints(root: string): Endpoints {
  const warnings: string[] = [];
  const doc = parseConfigDoc(rootPaths(root).config, warnings);
  if (!doc) {
    return {
      gatewayPort: DEFAULTS.gatewayPort,
      searxng: [],
      flaresolverrUrl: DEFAULTS.flaresolverrUrl,
      warnings,
    };
  }

  const gatewayPort = readPort(asRecord(doc.gateway).port);
  const searxng = readSearxngEndpoints(doc);
  const flaresolverrUrl = readUrl(asRecord(doc.flaresolverr).url, DEFAULTS.flaresolverrUrl);

  return {
    gatewayPort,
    ...(searxng[0] ? { searxngUrl: searxng[0].url } : {}),
    searxng,
    flaresolverrUrl,
    warnings,
  };
}

export function gatewayHealthUrl(port: number): string {
  return `http://127.0.0.1:${port}/health`;
}
