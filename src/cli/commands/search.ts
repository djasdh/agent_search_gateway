/**
 * `asg search [query] [选项]`：对运行中的网关做一次搜索冒烟测试。
 *
 * 只调用 MCP 的 search 工具，不写配置、不重启服务。人类模式直接输出
 * 网关返回的 markdown；`--json` 额外给出 endpoint、耗时和错误码。
 */

import { resolve } from "node:path";
import type { CommandFn } from "../context.js";
import { callGatewayTool } from "../dataplane.js";
import {
  optionInteger,
  optionNumber,
  optionString,
  optionTimeoutSeconds,
  parseOptions,
  toolFailure,
  toolSuccess,
  usage,
} from "./dataplane-common.js";

const USAGE =
  "用法: asg search [query] [--categories <a,b>] [--engines <a,b>] [--language <code>] " +
  "[--safesearch 0|1|2] [--num-results <n>] [--recall-limit <n>] [--fanout 1-4] [--min-score 0-1] " +
  "[--match fuzzy] [--variants <a,b,c>] [--image-path <文件>] [--timeout <秒>]\n" +
  "翻页: asg search <搜索ID> --page <页码>";

const VALUE_FLAGS = [
  "--page",
  "--categories",
  "--engines",
  "--language",
  "--safesearch",
  "--num-results",
  "--recall-limit",
  "--fanout",
  "--min-score",
  "--match",
  "--variants",
  "--image-path",
  "--timeout",
] as const;

function validateSafesearch(safesearch: string | undefined): void {
  if (safesearch !== undefined && !["0", "1", "2"].includes(safesearch)) {
    usage(`--safesearch 只支持 0 / 1 / 2（当前：${safesearch}）`);
  }
}

function validateMatch(match: string | undefined): void {
  if (match !== undefined && match !== "fuzzy") {
    usage(`--match 只支持 fuzzy（当前：${match}）`);
  }
}

function parseVariants(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const variants = raw.split(",").map((item) => item.trim());
  if (variants.some((item) => item === "")) {
    usage("--variants 不能包含空项");
  }
  if (variants.length > 3) {
    usage(`--variants 最多 3 个变体（当前：${variants.length}）`);
  }
  return variants;
}

function parseListOption(raw: string | undefined, flag: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const items = raw.split(",").map((item) => item.trim());
  if (items.some((item) => item === "")) usage(`${flag} 不能包含空项`);
  return items;
}

function compactArgs(entries: Array<[string, unknown]>): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (value !== undefined) args[key] = value;
  }
  return args;
}

function parseSearchRequest(rest: string[]): { args: Record<string, unknown>; timeoutSeconds: number } {
  const { values, positionals } = parseOptions(rest, VALUE_FLAGS);
  if (positionals.length > 1) usage(`search 只接受一个 query（含空格请加引号）\n${USAGE}`);

  const query = positionals[0] ?? "";
  const page = optionInteger(values, "--page", 1, Number.MAX_SAFE_INTEGER);
  const categories = parseListOption(optionString(values, "--categories"), "--categories");
  const engines = parseListOption(optionString(values, "--engines"), "--engines");
  const language = optionString(values, "--language");
  const safesearch = optionString(values, "--safesearch");
  const numResults = optionInteger(values, "--num-results", 1, 1000);
  const recallLimit = optionInteger(values, "--recall-limit", 1, 1000);
  const fanout = optionInteger(values, "--fanout", 1, 4);
  const minScore = optionNumber(values, "--min-score", 0, 1);
  const match = optionString(values, "--match");
  const variants = parseVariants(optionString(values, "--variants"));
  const timeoutSeconds = optionTimeoutSeconds(values);
  const imagePathRaw = optionString(values, "--image-path");
  const imagePath = imagePathRaw === undefined ? undefined : resolve(imagePathRaw);

  validateSafesearch(safesearch);
  validateMatch(match);
  if (!query && imagePath === undefined && categories === undefined) {
    usage(`search 需要 query，或 --image-path / --categories\n${USAGE}`);
  }

  const args = compactArgs([
    ["query", query],
    ["page", page],
    ["categories", categories],
    ["engines", engines],
    ["language", language],
    ["safesearch", safesearch],
    ["limit", numResults],
    ["recall_limit", recallLimit],
    ["fanout", fanout],
    ["min_score", minScore],
    ["match", match],
    ["variants", variants],
    ["image_path", imagePath],
  ]);
  return { args, timeoutSeconds };
}

export const run: CommandFn = async ({ root, rest }) => {
  const { args, timeoutSeconds } = parseSearchRequest(rest);
  const result = await callGatewayTool(root, "search", args, timeoutSeconds * 1000);
  return result.isError ? toolFailure(result, "SEARCH_FAILED") : toolSuccess(result);
};
