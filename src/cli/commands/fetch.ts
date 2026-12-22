/**
 * `asg fetch <url|ref> [选项]`：对运行中的网关做一次抓取/对象读取冒烟测试。
 *
 * 只调用 MCP 的 fetch 工具，不写配置、不重启服务。人类模式直接输出
 * 网关返回的 markdown/正文；`--json` 额外给出 endpoint、耗时和错误码。
 */

import type { CommandFn } from "../context.js";
import { classifyFetchTarget } from "../../fetch/target.js";
import { callGatewayTool } from "../dataplane.js";
import {
  optionInteger,
  optionString,
  optionTimeoutSeconds,
  parseOptions,
  toolFailure,
  toolSuccess,
  usage,
} from "./dataplane-common.js";

const USAGE =
  "用法: asg fetch <url|ref> [--max-chars <n>] [--render auto|always|never] [--source <id>] [--timeout <秒>]";

const VALUE_FLAGS = ["--max-chars", "--render", "--source", "--timeout"] as const;

const RENDER_MODES = ["auto", "always", "never"] as const;
type RenderMode = (typeof RENDER_MODES)[number];

function parseRender(value: string | undefined): RenderMode | undefined {
  if (value === undefined) return undefined;
  if (!(RENDER_MODES as readonly string[]).includes(value)) {
    usage(`--render 只支持 auto | always | never（当前：${value}）`);
  }
  return value as RenderMode;
}

function validateFetchTarget(target: string): void {
  const classified = classifyFetchTarget(target);
  if (classified.ok) return;
  if (classified.reason === "unsupported-protocol") {
    usage(`fetch 只支持 http/https URL 或对象引用（当前：${classified.protocol ?? "未知协议"}）`);
  }
  usage(`fetch 需要一个合法的 http/https URL 或对象引用：${target}`);
}

function attachRender(
  outcome: ReturnType<typeof toolSuccess>,
  render: RenderMode | undefined,
): ReturnType<typeof toolSuccess> {
  if (outcome.data && typeof outcome.data === "object" && !Array.isArray(outcome.data)) {
    (outcome.data as Record<string, unknown>).render = render ?? "auto";
  }
  return outcome;
}

export const run: CommandFn = async ({ root, rest }) => {
  const { values, positionals } = parseOptions(rest, VALUE_FLAGS);
  if (positionals.length !== 1) usage(`fetch 需要一个 URL 或对象引用\n${USAGE}`);

  const target = positionals[0]!;
  validateFetchTarget(target);

  const maxChars = optionInteger(values, "--max-chars", 1, 200000);
  const render = parseRender(optionString(values, "--render"));
  const source = optionString(values, "--source");
  const timeoutSeconds = optionTimeoutSeconds(values);

  const args: Record<string, unknown> = { target };
  if (maxChars !== undefined) args.max_chars = maxChars;
  if (render !== undefined) args.render = render;
  if (source !== undefined) args.source = source;

  const result = await callGatewayTool(root, "fetch", args, timeoutSeconds * 1000);
  const outcome = result.isError
    ? toolFailure(result, "FETCH_FAILED")
    : toolSuccess(result);
  return attachRender(outcome, render);
};
