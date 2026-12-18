/** 只读端口/URL：给 status 与探针用，失败时回退默认值。 */

import fs from "node:fs";
import YAML from "yaml";
import { rootPaths } from "./root.js";

export interface Endpoints {
  gatewayPort: number;
  searxngUrl: string;
  flaresolverrUrl: string;
  warnings: string[];
}

const DEFAULTS = {
  gatewayPort: 3000,
  searxngUrl: "http://127.0.0.1:8888",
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

function section(doc: Record<string, unknown>, key: string): Record<string, unknown> {
  return (doc[key] ?? {}) as Record<string, unknown>;
}

function readPort(value: unknown): number {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  return DEFAULTS.gatewayPort;
}

function readUrl(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim()) return value.replace(/\/+$/, "");
  return fallback;
}

export function readEndpoints(root: string): Endpoints {
  const warnings: string[] = [];
  const doc = parseConfigDoc(rootPaths(root).config, warnings);
  if (!doc) return { ...DEFAULTS, warnings };

  const gatewayPort = readPort(section(doc, "gateway").port);
  const searxngUrl = readUrl(section(doc, "searxng").url, DEFAULTS.searxngUrl);
  const flaresolverrUrl = readUrl(section(doc, "flaresolverr").url, DEFAULTS.flaresolverrUrl);

  return { gatewayPort, searxngUrl, flaresolverrUrl, warnings };
}

export function gatewayHealthUrl(port: number): string {
  return `http://127.0.0.1:${port}/health`;
}
