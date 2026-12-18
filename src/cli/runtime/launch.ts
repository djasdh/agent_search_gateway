/** data/runtime/launch.json 的读取与校验（语义对齐原 scripts/start-all.mjs）。 */

import fs from "node:fs";
import path from "node:path";
import { CliError, EXIT } from "../errors.js";
import { rootPaths } from "../root.js";

export interface LaunchService {
  name: string;
  command: string[];
  cwd: string;
  env: Record<string, string>;
  health: string | null;
  /** 为 false 时，启动或健康检查失败只降级该服务，不停止整栈。 */
  required: boolean;
}

export interface LaunchConfig {
  services: LaunchService[];
  warnings: string[];
}

export function launchConfigPath(root: string): string {
  return rootPaths(root).launch;
}

function schemaError(message: string): CliError {
  return new CliError("SCHEMA_MISMATCH", EXIT.INVALID, message);
}

function parseServiceName(record: Record<string, unknown>, label: string): string {
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!name) {
    throw schemaError(`${label}.name 必须是非空字符串`);
  }
  return name;
}

function parseServiceCommand(record: Record<string, unknown>, name: string): string[] {
  if (!Array.isArray(record.command) || record.command.length === 0) {
    throw schemaError(`${name}.command 必须是非空字符串数组`);
  }
  return record.command.map((part, partIndex) => {
    if (typeof part !== "string" || part === "") {
      throw schemaError(`${name}.command[${partIndex}] 必须是非空字符串`);
    }
    return part;
  });
}

function resolveServiceCwd(record: Record<string, unknown>, name: string, root: string): string {
  const value = record.cwd;
  if (value === undefined || value === null) return root;
  if (typeof value !== "string" || value.trim() === "") {
    throw schemaError(`${name}.cwd 必须是非空字符串`);
  }
  return path.resolve(root, value);
}

function assertDirectory(cwd: string, name: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw schemaError(`${name}.cwd 不存在：${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw schemaError(`${name}.cwd 不是目录：${cwd}`);
  }
}

function stringifyEnvEntries(raw: Record<string, unknown>, name: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || typeof value === "object") {
      throw schemaError(`${name}.env.${key} 必须是字符串、数字或布尔值`);
    }
    env[key] = String(value);
  }
  return env;
}

function parseServiceEnv(record: Record<string, unknown>, name: string): Record<string, string> {
  const value = record.env;
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw schemaError(`${name}.env 必须是对象`);
  }
  return stringifyEnvEntries(value as Record<string, unknown>, name);
}

function hasHealthValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function parseHttpHealthUrl(health: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(health);
  } catch {
    throw schemaError(`${name}.health 不是合法 URL：${health}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw schemaError(`${name}.health 只支持 http/https：${health}`);
  }
  return url;
}

function parseServiceHealth(record: Record<string, unknown>, name: string): string | null {
  const health = record.health;
  if (!hasHealthValue(health)) return null;
  if (typeof health !== "string") {
    throw schemaError(`${name}.health 必须是 http(s) URL 字符串`);
  }
  parseHttpHealthUrl(health, name);
  return health;
}

function parseServiceRequired(record: Record<string, unknown>, name: string): boolean {
  if (record.required !== undefined && typeof record.required !== "boolean") {
    throw schemaError(`${name}.required 必须是布尔值`);
  }
  // FlareSolverr 是网页渲染的兜底服务，搜索本身只依赖 SearXNG。旧版
  // launch.json 没有 required 字段时也要允许搜索主链路启动。
  return typeof record.required === "boolean" ? record.required : name !== "flaresolverr";
}

function validateService(item: unknown, index: number, root: string): LaunchService {
  const label = `services[${index}]`;
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw schemaError(`${label} 必须是对象`);
  }
  const record = item as Record<string, unknown>;
  const name = parseServiceName(record, label);
  const command = parseServiceCommand(record, name);
  const cwd = resolveServiceCwd(record, name, root);
  assertDirectory(cwd, name);
  const env = parseServiceEnv(record, name);
  const health = parseServiceHealth(record, name);
  const required = parseServiceRequired(record, name);
  return { name, command, cwd, env, health, required };
}

function parseLaunchJson(text: string): unknown {
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return JSON.parse(normalized);
  } catch (error) {
    throw schemaError(
      `启动配置不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parseLaunchServices(items: unknown[], root: string): LaunchService[] {
  const names = new Set<string>();
  return items.map((item, index) => {
    const service = validateService(item, index, root);
    if (names.has(service.name)) {
      throw schemaError(`launch.json 中存在重复的服务名：${service.name}`);
    }
    names.add(service.name);
    return service;
  });
}

/** 解析 launch.json 文本；root 用于解析相对 cwd。 */
export function parseLaunchConfig(text: string, root: string): LaunchConfig {
  const data = parseLaunchJson(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw schemaError("启动配置必须是 JSON 对象");
  }

  const record = data as Record<string, unknown>;
  if (record.services === undefined) {
    return { services: [], warnings: ["launch.json 未包含 services，按空列表处理"] };
  }
  if (!Array.isArray(record.services)) {
    throw schemaError("launch.json 的 services 必须是数组");
  }
  return { services: parseLaunchServices(record.services, root), warnings: [] };
}

export function loadLaunchConfig(root: string, file = launchConfigPath(root)): LaunchConfig {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw schemaError(
      `无法读取启动配置 ${file}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return parseLaunchConfig(text, root);
  } catch (error) {
    if (error instanceof CliError) {
      throw new CliError(error.code, error.exitCode, `${error.message}（${file}）`, error.details);
    }
    throw error;
  }
}
