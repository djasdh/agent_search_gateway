/** `asg search` / `asg fetch` 共用的参数解析与结果构造。 */

import type { CommandResult } from "../context.js";
import type { GatewayToolName, GatewayToolResult } from "../dataplane.js";
import { parseToolFailure } from "../dataplane.js";
import { CliError, EXIT } from "../errors.js";

export interface ParsedOptions {
  values: Record<string, string>;
  positionals: string[];
}

export function usage(message: string): never {
  throw new CliError("UNEXPECTED", EXIT.USAGE, message);
}

function splitLongOption(arg: string): { name: string; inline: string | undefined } {
  const eq = arg.indexOf("=");
  const name = eq === -1 ? arg : arg.slice(0, eq);
  const inline = eq === -1 ? undefined : arg.slice(eq + 1);
  return { name, inline };
}

function validateNewOption(name: string, allowed: Set<string>, values: Record<string, string>): void {
  if (!allowed.has(name)) usage(`未知选项：${name}`);
  // 重复指定同一选项时不要静默“后者覆盖”，直接报用法错误（`--name=a --name=b` 与 `--name a --name b` 一致）。
  if (values[name] !== undefined) usage(`${name} 只能指定一次`);
}

function readOptionValue(rest: string[], index: number, name: string): string {
  const value = rest[index + 1];
  // 下一个 token 是另一个选项时视为缺值，避免把它吞成当前选项的值。
  if (value === undefined || (value.startsWith("--") && value !== "--")) usage(`${name} 需要一个值`);
  return value;
}

/** 解析一个长选项 token，返回额外消耗的 token 数。 */
function parseLongOption(
  rest: string[],
  index: number,
  allowed: Set<string>,
  values: Record<string, string>,
): number {
  const { name, inline } = splitLongOption(rest[index]!);
  validateNewOption(name, allowed, values);
  if (inline !== undefined) {
    values[name] = inline;
    return 0;
  }
  values[name] = readOptionValue(rest, index, name);
  return 1;
}

function isUnknownShortOption(arg: string): boolean {
  return arg.startsWith("-") && arg.length > 1;
}

/** 顺序解析 `--name value` / `--name=value`，支持 `--` 结束选项，未知选项直接报错。 */
export function parseOptions(rest: string[], valueFlags: readonly string[]): ParsedOptions {
  const allowed = new Set(valueFlags);
  const values: Record<string, string> = {};
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (!endOfOptions) {
      if (arg === "--") {
        endOfOptions = true;
        continue;
      }
      if (arg.startsWith("--")) {
        i += parseLongOption(rest, i, allowed, values);
        continue;
      }
      // 单横线短选项（如 -x）没有定义，一律当拼错报错；纯 `-` 是 stdin 约定，保留为位置参数。
      if (isUnknownShortOption(arg)) {
        usage(`未知选项：${arg}`);
      }
    }

    positionals.push(arg);
  }

  return { values, positionals };
}

export function optionString(values: Record<string, string>, name: string): string | undefined {
  const raw = values[name];
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) usage(`${name} 需要一个非空值`);
  return value;
}

export function optionInteger(
  values: Record<string, string>,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = values[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    usage(`${name} 需要 ${min}-${max} 之间的整数（当前：${raw}）`);
  }
  return value;
}

export function optionNumber(
  values: Record<string, string>,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const raw = values[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    usage(`${name} 需要 ${min}-${max} 之间的数字（当前：${raw}）`);
  }
  return value;
}

export const DEFAULT_TIMEOUT_SECONDS = 120;

export function optionTimeoutSeconds(values: Record<string, string>): number {
  return optionNumber(values, "--timeout", 1, 3600) ?? DEFAULT_TIMEOUT_SECONDS;
}

/** MCP 工具成功结果：人类模式打印 markdown，JSON 带文本与耗时。 */
export function toolSuccess(result: GatewayToolResult): CommandResult {
  return {
    data: {
      tool: result.tool,
      endpoint: result.endpoint,
      elapsed_ms: result.elapsedMs,
      ok: true,
      code: null,
      text: result.text,
    },
    human: result.text,
  };
}

/** MCP 工具失败：保留完整错误文本，把 `[CODE]` 拆成 error.code。 */
export function toolFailure(result: GatewayToolResult, fallbackCode: string): CommandResult {
  const failure = parseToolFailure(result.text, fallbackCode);
  return {
    data: {
      tool: result.tool,
      endpoint: result.endpoint,
      elapsed_ms: result.elapsedMs,
      ok: false,
      code: failure.code,
      text: result.text,
    },
    ok: false,
    error: {
      code: failure.code,
      message: failure.message,
      details: { endpoint: result.endpoint, tool: result.tool as GatewayToolName },
    },
    exitCode: EXIT.FAIL,
  };
}
