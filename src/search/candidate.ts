import { z } from "zod";
import type { GatewaySearchResult, LineRange, SearchCandidate } from "../engines/provider.js";
import { parseRef } from "../engines/ref.js";
import type { SourceDescriptor } from "../engines/source-catalog.js";

const line = z.int("行号必须是整数").nonnegative("行号不能为负");
const lineRange = z.tuple([line, line], "范围必须是 [起始行, 结束行]")
  .refine(([start, end]) => start <= end, "起始行不能大于结束行");
const nonBlank = z.string("必须是字符串").refine((s) => s.trim().length > 0, "不能为空");
const candidate = z.object({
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
  billing: z.object({
    calls: z.int().nonnegative().optional(), billedCalls: z.int().nonnegative().optional(),
    estimatedCostUsd: z.number().nonnegative().optional(), currency: z.string().optional(),
    billingKnown: z.boolean().optional(),
  }).optional(),
};
const resultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), ...common, results: z.array(candidate), display: display.optional().catch(undefined) }),
  z.object({ ok: z.literal(false), ...common, error: z.object({
    kind: z.enum(["timeout", "network", "api", "auth", "invalid"]), message: z.string(),
    source: z.string().optional(), status: z.number().optional(), upstreamCode: z.string().optional(),
    retryable: z.boolean().optional(), retryAfterMs: z.number().optional(), quotaExhausted: z.boolean().optional(),
  }) }),
]);

/** 外部 JS 也走相同的白名单；来源身份只认本次计划。 */
export function validateResult(
  value: unknown,
  source: SourceDescriptor,
  objectPlugins?: ReadonlyMap<string, unknown>,
): GatewaySearchResult {
  const invalid = (reason: string): GatewaySearchResult => ({
    ok: false, latencyMs: 0,
    error: { kind: "invalid", source: source.id, retryable: false, message: `源 ${source.displayName} 返回了无效结果：${reason}` },
  });
  const parsed = resultSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return invalid(`${issue.path.join(".")} ${issue.message}`);
  }
  const page = parsed.data;
  if (!page.ok) return { ...page, error: { ...page.error, source: source.id } };
  for (const [index, item] of page.results.entries()) {
    const ref = parseRef(item.ref);
    if (!ref) return invalid(`results.${index}.ref 缺少插件标识或地址`);
    if (ref.pluginId === "web") {
      if (!URL.canParse(ref.address)) return invalid(`results.${index}.ref 网页地址无效`);
      const url = new URL(ref.address);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
        return invalid(`results.${index}.ref 必须是公开的 http/https 地址`);
      }
    } else if (ref.pluginId === "file") {
      if (!/^[0-9a-f]{64}$/.test(ref.address)) return invalid(`results.${index}.ref 文件地址无效`);
    } else if (!objectPlugins?.has(ref.pluginId)) {
      return invalid(`results.${index}.ref 对象插件未注册`);
    }
  }
  return page;
}

export interface SearchUnit {
  ref: string;
  text: string;
  key?: string;
  version?: string;
  score?: number;
  range: LineRange;
}

/** range 指向原集合，不是当前片段的局部坐标。按偏移切原文，保留段内 CRLF。 */
export function* splitCandidate(item: SearchCandidate): Generator<SearchUnit> {
  const { ranges, range, ...base } = item;
  if (range) {
    if (base.text.trim()) yield { ...base, range };
    return;
  }
  const { text } = base;
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  const count = ranges?.length ?? starts.length;
  for (let i = 0; i < count; i++) {
    const [start, end] = ranges?.[i] ?? [i, i];
    let stop = end + 1 === starts.length ? text.length : starts[end + 1] - 1;
    if (stop < text.length && text[stop - 1] === "\r") stop--;
    const passage = text.slice(starts[start], stop);
    if (passage.trim()) yield { ...base, text: passage, range: [start, end] };
  }
}

export function unitIdentity(unit: SearchUnit): string {
  return JSON.stringify([unit.key ?? unit.ref, unit.version, unit.range]);
}
