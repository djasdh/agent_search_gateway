import { z } from "zod";
import type { GatewaySearchResult, LineRange, SearchCandidate } from "../engines/provider.js";
import { invalidRefReason, parseRef } from "../engines/ref.js";
import type { SourceDescriptor } from "../engines/source-catalog.js";

const line = z.int("行号必须是整数").nonnegative("行号不能为负");
const lineRange = z.tuple([line, line], "范围必须是 [起始行, 结束行]")
  .refine(([start, end]) => start <= end, "起始行不能大于结束行");
const nonBlank = z.string("必须是字符串").refine((s) => s.trim().length > 0, "不能为空");
export const searchCandidateSchema = z.object({
  ref: nonBlank,
  text: z.string("必须是字符串"),
  key: nonBlank.optional(),
  version: nonBlank.optional(),
  score: z.number("必须是有限数字").optional(),
  range: lineRange.optional(),
  ranges: z.array(lineRange).optional(),
}).superRefine(({ text, range, ranges }, ctx) => {
  if (!ranges) return;
  if (range) {
    ctx.addIssue({ code: "custom", path: ["ranges"], message: "不能同时提供 range 和 ranges" });
    return;
  }
  const lineCount = text.split("\n").length;
  let previousEnd = -1;
  for (const [index, [start, end]] of ranges.entries()) {
    if (start <= previousEnd || end >= lineCount) {
      ctx.addIssue({ code: "custom", path: ["ranges", index], message: "范围乱序、重叠或越界" });
      break;
    }
    previousEnd = end;
  }
}).transform(({ range, ranges, ...item }): SearchCandidate =>
  range ? { ...item, range } : ranges ? { ...item, ranges } : item,
);

// 展示缺项不改变候选是否有效；错误的单项原位丢弃，避免下标漂移。
const optionalText = z.string().optional().catch(undefined);
const labels = z.array(z.string()).optional().catch(undefined);
const displayItem = z.object({
  title: optionalText, content: optionalText, engines: labels, publishedDate: optionalText,
  imgSrc: optionalText, thumbnailSrc: optionalText, resolution: optionalText,
  imgFormat: optionalText, imgSource: optionalText,
});
const display = z.object({
  items: z.array(displayItem.nullable().catch(null)).optional().catch(undefined),
  answers: z.array(z.union([z.string(), z.object({ answer: z.string(), url: optionalText })])).optional().catch(undefined),
  corrections: labels,
  suggestions: labels,
  infoboxes: z.array(z.object({
    infobox: optionalText, content: optionalText,
    urls: z.array(z.object({ title: optionalText, url: optionalText })).optional().catch(undefined),
  })).optional().catch(undefined),
});
const common = {
  latencyMs: z.number("延迟必须是有限数字").nonnegative("延迟不能为负"),
  // 计费原值不在此处丢弃；保留任意输入供归一化纯函数校验并记录诊断。
  billing: z.any().optional(),
};
const resultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), ...common, results: z.array(searchCandidateSchema), display: display.optional().catch(undefined) }),
  z.object({ ok: z.literal(false), ...common, error: z.object({
    kind: z.enum(["timeout", "network", "api", "auth", "invalid"]), message: z.string(),
    category: z.enum([
      "invalid_request", "authentication", "permission_denied", "rate_limited",
      "quota_exhausted", "timeout", "cancelled", "network", "unsupported",
      "unavailable", "protocol_error", "invalid_response", "unknown",
    ]).optional(),
    source: z.string().optional(), status: z.number().optional(), upstreamCode: z.string().optional(),
    retryable: z.boolean().optional(), retryAfterMs: z.number().optional(), quotaExhausted: z.boolean().optional(),
    networkStage: z.string().optional(),
  }) }),
]);

function webRefError(address: string, index: number): string | undefined {
  if (!URL.canParse(address)) return `results.${index}.ref 网页地址无效`;
  const url = new URL(address);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    return `results.${index}.ref 必须是公开的 http/https 地址`;
  }
  return undefined;
}

function fileRefError(address: string, index: number): string | undefined {
  return /^[0-9a-f]{64}$/.test(address) ? undefined : `results.${index}.ref 文件地址无效`;
}

export function candidateRefError(
  ref: string,
  index: number,
  objectPlugins?: ReadonlyMap<string, unknown>,
): string | undefined {
  const parsed = parseRef(ref);
  if (!parsed) {
    return invalidRefReason(ref) === "nul"
      ? `results.${index}.ref 无效的对象地址：address 不能包含 NUL`
      : `results.${index}.ref 缺少插件标识或地址`;
  }
  if (parsed.pluginId === "web") return webRefError(parsed.address, index);
  if (parsed.pluginId === "file") return fileRefError(parsed.address, index);
  if (!objectPlugins?.has(parsed.pluginId)) return `results.${index}.ref 对象插件未注册`;
  return undefined;
}

function firstRefError(
  items: readonly SearchCandidate[],
  objectPlugins?: ReadonlyMap<string, unknown>,
): string | undefined {
  for (const [index, item] of items.entries()) {
    const error = candidateRefError(item.ref, index, objectPlugins);
    if (error) return error;
  }
  return undefined;
}

const malformedEnvelopeErrors = new WeakSet<object>();

function invalidResult(
  source: SourceDescriptor,
  reason: string,
  malformedEnvelope = false,
): GatewaySearchResult {
  const error = {
    kind: "invalid" as const,
    category: malformedEnvelope ? ("protocol_error" as const) : ("invalid_response" as const),
    source: source.id,
    retryable: false,
    message: `源 ${source.displayName} 返回了无效结果：${reason}`,
  };
  if (malformedEnvelope) malformedEnvelopeErrors.add(error);
  return { ok: false, latencyMs: 0, error };
}

/** 宿主内部标记：结果外层协议结构损坏（区别于插件主动报错或合法外层中的非法候选）。 */
export function isMalformedEnvelopeError(error: object): boolean {
  return malformedEnvelopeErrors.has(error);
}

function isMalformedEnvelopeIssue(issue: { path: readonly PropertyKey[] }): boolean {
  return issue.path[0] !== "results" || issue.path.length <= 1;
}

/** 外部 JS 也走相同的白名单；来源身份只认本次计划。 */
export function validateResult(
  value: unknown,
  source: SourceDescriptor,
  objectPlugins?: ReadonlyMap<string, unknown>,
): GatewaySearchResult {
  const parsed = resultSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return invalidResult(
      source,
      `${issue.path.join(".")} ${issue.message}`,
      isMalformedEnvelopeIssue(issue),
    );
  }
  const page = parsed.data;
  if (!page.ok) return { ...page, error: { ...page.error, source: source.id } };
  const refError = firstRefError(page.results, objectPlugins);
  return refError ? invalidResult(source, refError) : page;
}

export interface SearchUnit {
  ref: string;
  text: string;
  key?: string;
  version?: string;
  score?: number;
  range: LineRange;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function rangePassage(text: string, starts: readonly number[], [start, end]: LineRange): string {
  const stop = end + 1 === starts.length ? text.length : starts[end + 1]! - 1;
  const adjusted = stop < text.length && text[stop - 1] === "\r" ? stop - 1 : stop;
  return text.slice(starts[start], adjusted);
}

function rangeAt(ranges: readonly LineRange[] | undefined, index: number): LineRange {
  if (ranges) return ranges[index]!;
  return [index, index];
}

/** range 指向原集合，不是当前片段的局部坐标。按偏移切原文，保留段内 CRLF。 */
export function* splitCandidate(item: SearchCandidate): Generator<SearchUnit> {
  const { ranges, range, ...base } = item;
  if (range) {
    if (base.text.trim()) yield { ...base, range };
    return;
  }
  const starts = lineStarts(base.text);
  const count = ranges ? ranges.length : starts.length;
  for (let index = 0; index < count; index += 1) {
    const selected = rangeAt(ranges, index);
    const passage = rangePassage(base.text, starts, selected);
    if (passage.trim()) yield { ...base, text: passage, range: selected };
  }
}

export function unitIdentity(unit: SearchUnit): string {
  return JSON.stringify([unit.key ?? unit.ref, unit.version, unit.range]);
}
